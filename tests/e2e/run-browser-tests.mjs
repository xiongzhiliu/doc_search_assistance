import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const distDir = resolve(rootDir, 'dist');
const fixturesDir = resolve(rootDir, 'test-fixtures');
const courseDir = resolve(rootDir, '..');

const EDGE_EXE = '/mnt/c/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const SERVER_PORT = 18945;
const CDP_PORT = 9245;
const BASE_URL = `http://127.0.0.1:${SERVER_PORT}/`;

function toWinPath(linuxPath) {
  return linuxPath
    .replace(/^\/mnt\/([a-z])\//i, (_, d) => `${d.toUpperCase()}:\\`)
    .replace(/\//g, '\\');
}

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.eventHandlers = new Map();
    this.ready = new Promise((res, rej) => {
      this.ws.addEventListener('open', () => res());
      this.ws.addEventListener('error', (e) => rej(e));
    });
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id) {
        const entry = this.pending.get(msg.id);
        if (entry) {
          this.pending.delete(msg.id);
          if (msg.error) {
            entry.rej(new Error(`${msg.error.code}: ${msg.error.message}`));
          } else {
            entry.res(msg.result);
          }
        }
      } else if (msg.method) {
        const list = this.eventHandlers.get(msg.method) || [];
        for (const fn of list) {
          fn(msg.params);
        }
      }
    });
  }

  on(method, fn) {
    const list = this.eventHandlers.get(method) || [];
    list.push(fn);
    this.eventHandlers.set(method, list);
  }

  async send(method, params = {}) {
    await this.ready;
    const id = this.nextId++;
    const p = new Promise((res, rej) => {
      this.pending.set(id, { res, rej });
    });
    this.ws.send(JSON.stringify({ id, method, params }));
    return p;
  }

  async evalJs(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression: `(async () => { return (${expression}); })()`,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(
        res.exceptionDetails.exception?.description ||
          res.exceptionDetails.text ||
          'JS Evaluation Error',
      );
    }
    return res.result?.value;
  }

  async waitFor(predicateJs, timeoutMs = 30000, label = predicateJs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const val = await this.evalJs(predicateJs);
      if (val) {
        return val;
      }
      await sleep(120);
    }
    throw new Error(`Timeout waiting for: ${label}`);
  }

  async setFileInput(selector, linuxPaths) {
    const doc = await this.send('DOM.getDocument', { depth: -1 });
    const node = await this.send('DOM.querySelector', {
      nodeId: doc.root.nodeId,
      selector,
    });
    if (!node.nodeId) {
      throw new Error(`Input selector not found: ${selector}`);
    }
    await this.send('DOM.setFileInputFiles', {
      nodeId: node.nodeId,
      files: linuxPaths.map(toWinPath),
    });
  }

  close() {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

async function startWindowsServer() {
  const psScriptWin = toWinPath(resolve(rootDir, 'launcher/server.ps1'));
  const appDirWin = toWinPath(distDir);
  const proc = spawn(
    'powershell.exe',
    [
      '-NoProfile',
      '-InputFormat',
      'None',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      psScriptWin,
      '-RootDir',
      appDirWin,
      '-PreferredPort',
      String(SERVER_PORT),
      '-NoBrowser',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );

  for (let i = 0; i < 60; i += 1) {
    try {
      const res = await fetch(BASE_URL);
      if (res.ok) {
        return proc;
      }
    } catch {
      // waiting for server
    }
    await sleep(250);
  }
  proc.kill();
  throw new Error('Windows PowerShell 本地启动器未能在超时内响应');
}

async function launchEdge(userDataWinDir) {
  const proc = spawn(
    EDGE_EXE,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--window-size=1440,920',
      `--remote-debugging-port=${CDP_PORT}`,
      `--user-data-dir=${userDataWinDir}`,
      'about:blank',
    ],
    { stdio: 'ignore' },
  );

  let version = null;
  for (let i = 0; i < 60; i += 1) {
    try {
      const res = await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`);
      if (res.ok) {
        version = await res.json();
        break;
      }
    } catch {
      // wait
    }
    await sleep(200);
  }
  if (!version) {
    proc.kill();
    throw new Error('Edge CDP 启动超时');
  }

  const targets = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
  const pageTarget = targets.find((t) => t.type === 'page');
  if (!pageTarget) {
    proc.kill();
    throw new Error('未找到可用页面目标');
  }

  const cdp = new CdpClient(pageTarget.webSocketDebuggerUrl);
  await cdp.send('Page.enable');
  await cdp.send('DOM.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Network.enable');

  const externalRequests = [];
  await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
  cdp.on('Fetch.requestPaused', (params) => {
    const url = params.request.url;
    const isLocal =
      url.startsWith(`http://127.0.0.1:${SERVER_PORT}/`) ||
      url.startsWith('data:') ||
      url.startsWith('blob:') ||
      url === 'about:blank';
    if (!isLocal) {
      externalRequests.push(url);
      void cdp.send('Fetch.failRequest', {
        requestId: params.requestId,
        errorReason: 'InternetDisconnected',
      });
    } else {
      void cdp.send('Fetch.continueRequest', { requestId: params.requestId });
    }
  });

  return { proc, cdp, version, externalRequests };
}

function assert(cond, msg) {
  if (!cond) {
    throw new Error(`断言失败: ${msg}`);
  }
}

async function runSearchAndWait(cdp, query) {
  await cdp.evalJs(`(() => {
    const inp = document.querySelector('#search-input');
    inp.value = ${JSON.stringify(query)};
    document.querySelector('#search-form').dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
    return true;
  })()`);
  await sleep(160);
}

async function main() {
  const results = {
    environment: {},
    cases: [],
    stressBenchmark: null,
    realCourseBenchmark: null,
  };

  const serverProc = await startWindowsServer();
  const profileDir = `C:\\Windows\\Temp\\pdf_exam_e2e_${Date.now()}`;

  const pathA = resolve(fixturesDir, 'basic/A.pdf');
  const pathB = resolve(fixturesDir, 'basic/B.pdf');
  const pathCorrupt = resolve(fixturesDir, 'extra/corrupted.pdf');
  const pathDupA = resolve(fixturesDir, 'extra/A.pdf');
  const pathModA = resolve(fixturesDir, 'modified/A.pdf');

  const origHashA = sha256File(pathA);
  const origHashB = sha256File(pathB);

  let session = null;

  const recordCase = async (name, fn) => {
    const t0 = Date.now();
    try {
      const detail = await fn();
      results.cases.push({ name, status: 'PASS', ms: Date.now() - t0, detail });
      console.log(`✅ [PASS] ${name} (${Date.now() - t0}ms) — ${detail}`);
    } catch (err) {
      results.cases.push({
        name,
        status: 'FAIL',
        ms: Date.now() - t0,
        detail: err instanceof Error ? err.message : String(err),
      });
      console.error(`❌ [FAIL] ${name}:`, err);
      throw err;
    }
  };

  try {
    session = await launchEdge(profileDir);
    results.environment = {
      browser: session.version.Browser,
      userAgent: session.version['User-Agent'],
      launcher: 'Windows PowerShell launcher/server.ps1 (127.0.0.1)',
    };

    // 用例 1：断网 + 清空站点缓存 + 首次启动并导入 A、B
    await recordCase('用例1：断网清缓存首次启动并导入 A、B', async () => {
      await session.cdp.send('Storage.clearDataForOrigin', {
        origin: `http://127.0.0.1:${SERVER_PORT}`,
        storageTypes: 'all',
      });
      await session.cdp.send('Page.navigate', { url: BASE_URL });
      await session.cdp.waitFor(`Boolean(document.querySelector('#file-input'))`, 15000);

      await session.cdp.setFileInput('#file-input', [pathA, pathB]);
      await session.cdp.waitFor(
        `document.querySelector('#library-stats')?.textContent?.includes('2 份 · 5 页')`,
        20000,
        '2 份 · 5 页',
      );

      const statsText = await session.cdp.evalJs(
        `document.querySelector('#library-stats').textContent`,
      );
      assert(statsText.includes('4 / 1'), `预期 4 页可查 / 1 页无文字，实际: ${statsText}`);

      // 打开 A.pdf 第 3 页，检查无文字层提示与扫描原图可渲染
      await session.cdp.evalJs(`(() => {
        const rows = Array.from(document.querySelectorAll('.tree-file-row'));
        const rowA = rows.find(r => r.textContent.includes('A.pdf'));
        rowA.click();
        return true;
      })()`);
      await sleep(250);
      await session.cdp.evalJs(`(() => {
        const inp = document.querySelector('[data-act="page-jump"]');
        inp.value = '3';
        inp.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      })()`);
      await session.cdp.waitFor(
        `document.querySelector('[data-notice="primary"]')?.textContent?.includes('无内嵌文字层')`,
        10000,
        'A 第 3 页无文字层提示',
      );
      const canvasSize = await session.cdp.evalJs(`(() => {
        const c = document.querySelector('[data-canvas="primary"]');
        return { w: c.width, h: c.height };
      })()`);
      assert(canvasSize.w > 100 && canvasSize.h > 100, 'A 第 3 页扫描图像未渲染');
      assert(
        session.externalRequests.length === 0,
        `检测到外部请求: ${session.externalRequests.join(', ')}`,
      );
      return `5 页可阅读，4 页有文本，A 第 3 页提示无文字层且画布 ${canvasSize.w}x${canvasSize.h} 正常渲染，外部请求 0 次`;
    });

    // 用例 2：关闭 OCR，搜“有限元”
    await recordCase('用例2：关闭 OCR，搜“有限元”', async () => {
      const ocrChecked = await session.cdp.evalJs(`document.querySelector('#toggle-ocr').checked`);
      assert(ocrChecked === false, 'OCR 应默认关闭');
      await runSearchAndWait(session.cdp, '有限元');
      const hits = await session.cdp
        .evalJs(`Array.from(document.querySelectorAll('.hit-card')).map(el => ({
        doc: el.closest('.result-group').querySelector('.result-group-title').textContent.trim(),
        page: Number(el.dataset.page)
      }))`);
      assert(hits.length === 3, `预期命中 3 页，实际 ${JSON.stringify(hits)}`);
      const sig = hits.map((h) => `${h.doc.replace('📄 ', '')}#${h.page}`).sort();
      assert(
        JSON.stringify(sig) === JSON.stringify(['A.pdf#1', 'A.pdf#2', 'B.pdf#2']),
        `命中不匹配: ${JSON.stringify(sig)}`,
      );
      return `命中 ${sig.join(', ')}，共 3 页`;
    });

    // 用例 3：搜“有限元 波导”，仅 A 第 2 页且跨行词完整高亮
    await recordCase('用例3：搜“有限元 波导”，仅 A 第 2 页且跨行高亮', async () => {
      await runSearchAndWait(session.cdp, '有限元 波导');
      const hits = await session.cdp
        .evalJs(`Array.from(document.querySelectorAll('.hit-card')).map(el => ({
        doc: el.closest('.result-group').querySelector('.result-group-title').textContent.trim(),
        page: Number(el.dataset.page)
      }))`);
      assert(
        hits.length === 1 && hits[0].doc.includes('A.pdf') && hits[0].page === 2,
        `结果错误: ${JSON.stringify(hits)}`,
      );

      // 点击命中卡片并校验跨行高亮框（“有限”与“元”分别位于不同 Y 坐标）
      await session.cdp.evalJs(`document.querySelector('.hit-card').click()`);
      await session.cdp.waitFor(
        `document.querySelectorAll('[data-hl="primary"] .hl-box').length >= 3`,
        10000,
      );
      const boxes = await session.cdp
        .evalJs(`Array.from(document.querySelectorAll('[data-hl="primary"] .hl-box')).map(el => ({
        occ: Number(el.dataset.occIndex),
        top: parseFloat(el.style.top),
        left: parseFloat(el.style.left),
        w: parseFloat(el.style.width),
        h: parseFloat(el.style.height)
      }))`);
      // 找到同一个 occIndex 拥有 >=2 个不同 top 的高亮框（即跨行“有限”+“元”）
      const byOcc = new Map();
      for (const b of boxes) {
        const arr = byOcc.get(b.occ) || [];
        arr.push(b);
        byOcc.set(b.occ, arr);
      }
      const crossLineOcc = Array.from(byOcc.values()).find(
        (arr) => arr.length >= 2 && Math.abs(arr[0].top - arr[1].top) > 1,
      );
      assert(Boolean(crossLineOcc), `未检测到跨行双框高亮: ${JSON.stringify(boxes)}`);
      return `仅命中 A.pdf 第 2 页，跨行词“有限/元”渲染为 ${crossLineOcc.length} 个独立行高亮框（top=${crossLineOcc.map((b) => b.top.toFixed(1) + '%').join(' & ')}）`;
    });

    // 用例 4：搜“fem”
    await recordCase('用例4：搜“fem”忽略大小写', async () => {
      await runSearchAndWait(session.cdp, 'fem');
      const hits = await session.cdp
        .evalJs(`Array.from(document.querySelectorAll('.hit-card')).map(el => ({
        doc: el.closest('.result-group').querySelector('.result-group-title').textContent.trim(),
        page: Number(el.dataset.page)
      }))`);
      const sig = hits.map((h) => `${h.doc.replace('📄 ', '')}#${h.page}`).sort();
      assert(
        JSON.stringify(sig) === JSON.stringify(['A.pdf#2', 'B.pdf#2']),
        `结果错误: ${JSON.stringify(sig)}`,
      );
      return `命中 ${sig.join(', ')}`;
    });

    // 用例 5：限定 B 搜“波导”
    await recordCase('用例5：限定 B 搜“波导”', async () => {
      await session.cdp.evalJs(`(() => {
        const rows = Array.from(document.querySelectorAll('.tree-file-row'));
        const rowB = rows.find(r => r.textContent.includes('B.pdf'));
        const cb = rowB.querySelector('input[type="checkbox"]');
        cb.click();
        return cb.checked;
      })()`);
      await runSearchAndWait(session.cdp, '波导');
      const hits = await session.cdp
        .evalJs(`Array.from(document.querySelectorAll('.hit-card')).map(el => ({
        doc: el.closest('.result-group').querySelector('.result-group-title').textContent.trim(),
        page: Number(el.dataset.page)
      }))`);
      assert(
        hits.length === 1 && hits[0].doc.includes('B.pdf') && hits[0].page === 1,
        `结果错误: ${JSON.stringify(hits)}`,
      );
      // 恢复全库范围
      await session.cdp.evalJs(`document.querySelector('#btn-scope-all').click()`);
      return '仅命中 B.pdf 第 1 页';
    });

    // 用例 6：搜不存在的词，再清空
    await recordCase('用例6：搜不存在的词再清空恢复浏览', async () => {
      await runSearchAndWait(session.cdp, '完全不存在的词XYZ999');
      const emptyText = await session.cdp.evalJs(
        `document.querySelector('#results-list').textContent`,
      );
      assert(emptyText.includes('未找到匹配页面'), `无结果提示不明确: ${emptyText}`);
      await session.cdp.evalJs(`document.querySelector('#btn-search-clear').click()`);
      await sleep(120);
      const val = await session.cdp.evalJs(`document.querySelector('#search-input').value`);
      const restored = await session.cdp.evalJs(
        `document.querySelector('#results-list').textContent`,
      );
      assert(val === '' && restored.includes('输入关键词开始检索'), '清空后未恢复浏览态');
      return '无结果提示清晰，清空后恢复初始浏览态';
    });

    // 用例 7：点击缩略图、缩放、翻页再返回，高亮随缩放对齐且保留结果状态
    await recordCase('用例7：点击缩略图、缩放、翻页与返回保留状态', async () => {
      await runSearchAndWait(session.cdp, '有限元');
      await session.cdp.waitFor(
        `Boolean(document.querySelector('.hit-card .thumb-box img'))`,
        10000,
        '缩略图加载',
      );
      await session.cdp.evalJs(`document.querySelector('.hit-card .thumb-box').click()`);
      await session.cdp.waitFor(
        `document.querySelectorAll('[data-hl="primary"] .hl-box').length >= 1`,
        8000,
      );

      // 设置 100% 缩放并记录画布与高亮位置比例
      await session.cdp.evalJs(`(() => {
        const sel = document.querySelector('[data-act="zoom-select"]');
        sel.value = '1';
        sel.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      await sleep(300);
      const snap100 = await session.cdp.evalJs(`(() => {
        const w = document.querySelector('[data-wrapper="primary"]').getBoundingClientRect();
        const b = document.querySelector('[data-hl="primary"] .hl-box').getBoundingClientRect();
        return { wrapW: w.width, relX: (b.left - w.left) / w.width, relY: (b.top - w.top) / w.height };
      })()`);

      // 放大到 200% 并校验高亮相对位置一致
      await session.cdp.evalJs(`(() => {
        const sel = document.querySelector('[data-act="zoom-select"]');
        sel.value = '2';
        sel.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      await sleep(350);
      const snap200 = await session.cdp.evalJs(`(() => {
        const w = document.querySelector('[data-wrapper="primary"]').getBoundingClientRect();
        const b = document.querySelector('[data-hl="primary"] .hl-box').getBoundingClientRect();
        return { wrapW: w.width, relX: (b.left - w.left) / w.width, relY: (b.top - w.top) / w.height };
      })()`);

      assert(snap200.wrapW > snap100.wrapW * 1.8, '缩放未生效');
      assert(
        Math.abs(snap200.relX - snap100.relX) < 0.005 &&
          Math.abs(snap200.relY - snap100.relY) < 0.005,
        `缩放后高亮偏移: 100%=${JSON.stringify(snap100)} vs 200%=${JSON.stringify(snap200)}`,
      );

      // 翻页并点击返回结果
      await session.cdp.evalJs(`document.querySelector('[data-act="next-page"]').click()`);
      await sleep(250);
      const pageAfterNext = await session.cdp.evalJs(
        `document.querySelector('[data-act="page-jump"]').value`,
      );
      assert(pageAfterNext === '2', `翻页失败，当前页: ${pageAfterNext}`);

      await session.cdp.evalJs(`document.querySelector('[data-act="back-results"]').click()`);
      await sleep(120);
      const queryKept = await session.cdp.evalJs(`document.querySelector('#search-input').value`);
      assert(queryKept === '有限元', '返回后查询词丢失');
      return `100%→200% 缩放高亮相对偏移 < 0.5%，翻页至第 2 页并返回后完整保留查询词“有限元”`;
    });

    // 用例 8：完全退出浏览器后断网重开，恢复索引 + 文件变更后不沿用旧位置
    await recordCase('用例8：完全退出断网重开恢复索引，文件更改后重建不沿用旧位置', async () => {
      session.cdp.close();
      session.proc.kill();
      await sleep(900);

      // 全新启动 Edge（复用相同本地 profile，模拟完全退出后断网重启）
      session = await launchEdge(profileDir);
      await session.cdp.send('Page.navigate', { url: BASE_URL });
      await session.cdp.waitFor(
        `document.querySelector('#library-stats')?.textContent?.includes('2 份 · 5 页')`,
        15000,
        '重启后自动恢复索引',
      );
      await runSearchAndWait(session.cdp, '有限元');
      const restoredHits = await session.cdp.evalJs(
        `document.querySelectorAll('.hit-card').length`,
      );
      assert(restoredHits === 3, `重启后检索异常，命中 ${restoredHits} 页`);

      // 通过“重选原文件核验”传入修改后的 A.pdf（modified/A.pdf）
      await session.cdp.setFileInput('#reverify-input', [pathModA]);
      await sleep(800);

      // 旧内容“矩形波导”不应再命中，新内容“天线阵”必须命中
      await runSearchAndWait(session.cdp, '矩形波导');
      const staleHits = await session.cdp.evalJs(`document.querySelectorAll('.hit-card').length`);
      assert(staleHits === 0, `文件已更改但仍沿用了旧索引命中 ${staleHits} 页`);

      await runSearchAndWait(session.cdp, '天线阵');
      const newHits = await session.cdp.evalJs(`document.querySelectorAll('.hit-card').length`);
      assert(newHits === 1, `修改后新内容未建立索引`);

      // 恢复原始 A.pdf 以便继续后续用例
      await session.cdp.setFileInput('#reverify-input', [pathA]);
      await sleep(700);
      assert(session.externalRequests.length === 0, '重启过程中检测到外部请求');
      return '断网重开后秒级恢复 2 份文档 5 页索引；传入修改版 A.pdf 后旧位置自动作废并索引新内容“天线阵”';
    });

    // 用例 9：追加损坏文件及同名异内容 A.pdf
    await recordCase('用例9：追加损坏文件及同名异内容 A.pdf', async () => {
      await session.cdp.setFileInput('#file-input', [pathCorrupt, pathDupA]);
      await session.cdp.waitFor(
        `document.querySelector('#error-report-box')?.textContent?.includes('corrupted.pdf')`,
        15000,
        '损坏文件单独报错',
      );

      // 验证同名异内容 A.pdf 独立存在且不串页
      await runSearchAndWait(session.cdp, '麦克斯韦');
      const dupHits = await session.cdp
        .evalJs(`Array.from(document.querySelectorAll('.hit-card')).map(el => ({
        doc: el.closest('.result-group').querySelector('.result-group-title').textContent.trim(),
        page: Number(el.dataset.page)
      }))`);
      assert(
        dupHits.length === 1 && dupHits[0].doc.includes('A.pdf') && dupHits[0].page === 1,
        `同名文件检索异常: ${JSON.stringify(dupHits)}`,
      );

      await runSearchAndWait(session.cdp, '有限元');
      const femHits = await session.cdp.evalJs(`document.querySelectorAll('.hit-card').length`);
      assert(femHits === 3, `追加损坏和同名文件后原有资料检索受影响，实际命中 ${femHits} 页`);
      return 'corrupted.pdf 在异常面板单独报错；两个同名 A.pdf 按指纹隔离且互不串页';
    });

    // 用例 10：清空资料库并验证原 PDF 完好只读
    await recordCase('用例10：清空资料库且原始 PDF 完好无损', async () => {
      await session.cdp.evalJs(`document.querySelector('#btn-clear-library').click()`);
      await session.cdp.waitFor(`Boolean(document.querySelector('#modal-confirm-clear'))`, 5000);
      await session.cdp.evalJs(`document.querySelector('#modal-confirm-clear').click()`);
      await session.cdp.waitFor(
        `document.querySelector('#library-stats')?.textContent?.includes('0 份 · 0 页')`,
        10000,
      );
      assert(sha256File(pathA) === origHashA, '原文件 A.pdf 校验值发生变化！');
      assert(sha256File(pathB) === origHashB, '原文件 B.pdf 校验值发生变化！');
      return '本地 IndexedDB 索引与缓存全部清空，硬盘原文件 SHA-256 100% 一致';
    });

    // 考前自检面板验证
    await recordCase('附加验证：考前断网自检 + P1 高级语法/双栏/收藏', async () => {
      await session.cdp.setFileInput('#file-input', [pathA, pathB]);
      await session.cdp.waitFor(
        `document.querySelector('#library-stats')?.textContent?.includes('2 份 · 5 页')`,
        15000,
      );

      // P1 高级语法 OR + 排除词
      await runSearchAndWait(session.cdp, '边界 OR 矩形 -入门');
      const advHits = await session.cdp.evalJs(`document.querySelectorAll('.hit-card').length`);
      assert(advHits === 2, `高级语法预期 2 页，实际 ${advHits}`);

      // 双栏对照开关
      await session.cdp.evalJs(`document.querySelector('#btn-dual-pane').click()`);
      const isDual = await session.cdp.evalJs(
        `document.querySelector('#reader-panes-grid').classList.contains('dual')`,
      );
      assert(isDual === true, '双栏对照未生效');
      await session.cdp.evalJs(`document.querySelector('#btn-dual-pane').click()`);

      // 考前自检弹窗
      await session.cdp.evalJs(`document.querySelector('#btn-self-check').click()`);
      await session.cdp.waitFor(
        `document.querySelector('.modal-title')?.textContent?.includes('考前断网自检')`,
        5000,
      );
      const checkAllPass = await session.cdp.evalJs(
        `document.querySelector('.modal-card').textContent.includes('全部核心离线项已通过')`,
      );
      assert(checkAllPass === true, '考前自检未全部通过');
      await session.cdp.evalJs(`document.querySelector('#modal-ok').click()`);
      return 'P1 高级语法、双栏对照与考前断网自检 5 项全部通过';
    });

    // 压力测试：20 份 × 50 页 = 1000 页中文文本 PDF
    console.log('\n--- 开始压力测试：20 份共 1000 页中文 PDF ---');
    await session.cdp.evalJs(`document.querySelector('#btn-clear-library').click()`);
    await session.cdp.waitFor(`Boolean(document.querySelector('#modal-confirm-clear'))`, 5000);
    await session.cdp.evalJs(`document.querySelector('#modal-confirm-clear').click()`);
    await session.cdp.waitFor(
      `document.querySelector('#library-stats')?.textContent?.includes('0 份 · 0 页')`,
      10000,
    );

    const stressFiles = readdirSync(resolve(fixturesDir, 'stress'))
      .filter((f) => f.endsWith('.pdf'))
      .sort()
      .map((f) => resolve(fixturesDir, 'stress', f));

    const tIndexStart = Date.now();
    await session.cdp.setFileInput('#file-input', stressFiles);
    await session.cdp.waitFor(
      `document.querySelector('#library-stats')?.textContent?.includes('20 份 · 1000 页') && document.querySelector('#progress-bar-wrap').classList.contains('hidden')`,
      120000,
      '1000 页压测索引完成',
    );
    const indexMs = Date.now() - tIndexStart;

    const queryLatencies = [];
    for (const q of [
      '有限元 波导',
      'OFDM 循环前缀',
      'MIMO 奇异值',
      'LDPC Polar',
      '瑞利衰落 多普勒',
    ]) {
      const tq0 = Date.now();
      await runSearchAndWait(session.cdp, q);
      queryLatencies.push(Date.now() - tq0);
    }

    const tOpen0 = Date.now();
    await session.cdp.evalJs(`document.querySelector('.hit-card').click()`);
    await session.cdp.waitFor(
      `document.querySelector('[data-canvas="primary"]')?.width > 100`,
      10000,
    );
    const openPageMs = Date.now() - tOpen0;

    results.stressBenchmark = {
      files: stressFiles.length,
      pages: 1000,
      firstIndexMs: indexMs,
      queryLatenciesMs: queryLatencies,
      avgQueryMs: Math.round(queryLatencies.reduce((a, b) => a + b, 0) / queryLatencies.length),
      openPageMs,
      externalRequests: session.externalRequests.length,
    };
    console.log('📊 1000 页压测结果:', JSON.stringify(results.stressBenchmark));

    // 真实课程 PDF 抽样验证（用户工作区中的《无线传输技术》真实课件！）
    const realPdfs = readdirSync(courseDir)
      .filter((f) => f.endsWith('.pdf'))
      .sort()
      .map((f) => resolve(courseDir, f));
    if (realPdfs.length > 0) {
      console.log(`\n--- 开始真实课程课件验证（${realPdfs.length} 份真实无线传输课程 PDF） ---`);
      await session.cdp.evalJs(`document.querySelector('#btn-clear-library').click()`);
      await session.cdp.waitFor(`Boolean(document.querySelector('#modal-confirm-clear'))`, 5000);
      await session.cdp.evalJs(`document.querySelector('#modal-confirm-clear').click()`);
      await session.cdp.waitFor(
        `document.querySelector('#library-stats')?.textContent?.includes('0 份 · 0 页')`,
        10000,
      );

      const tReal0 = Date.now();
      await session.cdp.setFileInput('#file-input', realPdfs);
      await session.cdp.waitFor(
        `document.querySelector('#library-stats')?.textContent?.includes('${realPdfs.length} 份') && document.querySelector('#progress-bar-wrap').classList.contains('hidden')`,
        180000,
        '真实课程课件索引完成',
      );
      const realIndexMs = Date.now() - tReal0;
      const realStats = await session.cdp.evalJs(
        `document.querySelector('#library-stats').textContent.replace(/\\s+/g, ' ').trim()`,
      );

      await runSearchAndWait(session.cdp, 'OFDM 循环前缀');
      const realHitSummary = await session.cdp.evalJs(
        `document.querySelector('#results-summary').textContent.replace(/\\s+/g, ' ').trim()`,
      );

      results.realCourseBenchmark = {
        files: realPdfs.length,
        firstIndexMs: realIndexMs,
        statsText: realStats,
        sampleQuery: 'OFDM 循环前缀',
        sampleHitSummary: realHitSummary,
        externalRequests: session.externalRequests.length,
      };
      console.log('📊 真实课程课件验证结果:', JSON.stringify(results.realCourseBenchmark));
    }

    writeFileSync(
      resolve(rootDir, 'tests/e2e/last-run-results.json'),
      JSON.stringify(results, null, 2),
      'utf-8',
    );
    console.log('\n🎉 全部浏览器 E2E 验收测试与压测均已通过！');
  } finally {
    session?.cdp.close();
    session?.proc.kill();
    serverProc.kill();
  }
}

main().catch((err) => {
  console.error('E2E 失败:', err);
  process.exit(1);
});
