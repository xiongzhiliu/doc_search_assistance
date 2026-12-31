'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  net,
  protocol,
  session,
  shell,
} = require('electron');

// 注册自定义特权离线协议 app://，无需监听任何本地网络端口即可支持 IndexedDB、Web Worker、SHA-256 与 CMap
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'app',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
    },
  },
]);

const SHARED_DATA_DIR_NAME = 'offline-pdf-search-data';
const STORAGE_SUBITEMS = ['IndexedDB', 'Local Storage', 'Session Storage', 'window-state.json'];

let activeStorageMeta = {
  userDataPath: '',
  isPortable: false,
  migratedFrom: null,
};

function getDirStats(dirPath) {
  let bytes = 0;
  let latestMtimeMs = 0;
  const walk = (curr) => {
    let entries;
    try {
      entries = fs.readdirSync(curr, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(curr, ent.name);
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile()) {
        try {
          const st = fs.statSync(full);
          bytes += st.size;
          if (st.mtimeMs > latestMtimeMs) {
            latestMtimeMs = st.mtimeMs;
          }
        } catch {
          // 忽略不可读文件
        }
      }
    }
  };
  if (fs.existsSync(dirPath)) {
    walk(dirPath);
  }
  return { bytes, latestMtimeMs };
}

function copyStorageItemsSafe(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const item of STORAGE_SUBITEMS) {
    const src = path.join(srcDir, item);
    if (!fs.existsSync(src)) {
      continue;
    }
    const dst = path.join(dstDir, item);
    try {
      fs.cpSync(src, dst, {
        recursive: true,
        force: true,
        filter: (p) => {
          const base = path.basename(p);
          return base !== 'LOCK' && !base.endsWith('.lock');
        },
      });
    } catch {
      // 跳过被其他旧进程锁定的个别文件
    }
  }
}

function applyPendingRestoreIfAny(targetDir) {
  const pendingDir = path.join(targetDir, '.pending-restore');
  if (!fs.existsSync(pendingDir)) {
    return;
  }
  try {
    const backupRoot = path.join(targetDir, 'backups', `before-restore-${Date.now()}`);
    copyStorageItemsSafe(targetDir, backupRoot);

    for (const item of STORAGE_SUBITEMS) {
      const incoming = path.join(pendingDir, item);
      if (!fs.existsSync(incoming)) {
        continue;
      }
      const dst = path.join(targetDir, item);
      if (fs.existsSync(dst)) {
        fs.rmSync(dst, { recursive: true, force: true });
      }
      fs.cpSync(incoming, dst, { recursive: true, force: true });
    }
    fs.rmSync(pendingDir, { recursive: true, force: true });
  } catch {
    // 忽略异常以保证正常启动
  }
}

function collectLegacyCandidateDirs(exeDir) {
  const candidates = new Set();
  candidates.add(path.join(exeDir, 'data'));

  const parentDir = path.resolve(exeDir, '..');
  const grandParentDir = path.resolve(exeDir, '..', '..');

  const scanRoot = (rootDir) => {
    let entries;
    try {
      entries = fs.readdirSync(rootDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (!ent.isDirectory()) {
        continue;
      }
      const full = path.join(rootDir, ent.name);
      candidates.add(path.join(full, 'win-unpacked', 'data'));
      candidates.add(path.join(full, 'data'));
    }
  };

  scanRoot(grandParentDir);
  scanRoot(parentDir);

  return Array.from(candidates).filter((d) => fs.existsSync(path.join(d, 'IndexedDB')));
}

function maybeAutoMigrateLegacyData(sharedDir, exeDir) {
  const markerPath = path.join(sharedDir, '.migrated-from.json');
  const existingStats = getDirStats(path.join(sharedDir, 'IndexedDB'));

  if (existingStats.bytes >= 64 * 1024) {
    if (fs.existsSync(markerPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(markerPath, 'utf-8'));
        return typeof parsed.sourceDir === 'string' ? parsed.sourceDir : null;
      } catch {
        return null;
      }
    }
    return null;
  }

  const candidates = collectLegacyCandidateDirs(exeDir)
    .map((dir) => {
      const stats = getDirStats(path.join(dir, 'IndexedDB'));
      return { dir, bytes: stats.bytes, latestMtimeMs: stats.latestMtimeMs };
    })
    .filter((c) => c.bytes >= 64 * 1024);

  if (candidates.length === 0) {
    return null;
  }

  // 选择最近修改过的有效旧版本数据目录（保留最新一次导入/编辑成果）
  candidates.sort((a, b) => b.latestMtimeMs - a.latestMtimeMs || b.bytes - a.bytes);
  const best = candidates[0];
  if (!best) {
    return null;
  }

  copyStorageItemsSafe(best.dir, sharedDir);
  try {
    fs.writeFileSync(
      markerPath,
      JSON.stringify(
        {
          sourceDir: best.dir,
          migratedAt: new Date().toISOString(),
          sizeBytes: best.bytes,
        },
        null,
        2,
      ),
      'utf-8',
    );
  } catch {
    // 忽略标记写入失败
  }
  return best.dir;
}

/**
 * 统一跨版本持久化数据目录：
 * - 默认固定存储在系统用户目录（AppData\Roaming\offline-pdf-search-data），
 *   此后无论怎么升级/更换新版 exe 目录，所有资料库、PDF/PPT/照片与模型配置全部自动继承，无需重新导入！
 * - 首次从旧版（data/ 在 exe 同级目录）升级时，自动识别最近使用过的旧版数据库并无损迁移。
 * - 若确需 U 盘纯便携模式，可在 exe 同级目录新建一个空文件 portable.flag，即切回同级 data/ 目录。
 */
function configurePersistentUserData() {
  if (!app.isPackaged) {
    activeStorageMeta = {
      userDataPath: app.getPath('userData'),
      isPortable: false,
      migratedFrom: null,
    };
    return;
  }

  const exeDir = path.dirname(app.getPath('exe'));
  const portableFlag = path.join(exeDir, 'portable.flag');

  if (fs.existsSync(portableFlag)) {
    const portableDataDir = path.join(exeDir, 'data');
    try {
      fs.mkdirSync(portableDataDir, { recursive: true });
      applyPendingRestoreIfAny(portableDataDir);
      app.setPath('userData', portableDataDir);
      activeStorageMeta = {
        userDataPath: portableDataDir,
        isPortable: true,
        migratedFrom: null,
      };
      return;
    } catch {
      // 回退到统一系统目录
    }
  }

  const sharedDir = path.join(app.getPath('appData'), SHARED_DATA_DIR_NAME);
  try {
    fs.mkdirSync(sharedDir, { recursive: true });
    applyPendingRestoreIfAny(sharedDir);
    const migratedFrom = maybeAutoMigrateLegacyData(sharedDir, exeDir);
    app.setPath('userData', sharedDir);
    activeStorageMeta = {
      userDataPath: sharedDir,
      isPortable: false,
      migratedFrom,
    };
  } catch {
    activeStorageMeta = {
      userDataPath: app.getPath('userData'),
      isPortable: false,
      migratedFrom: null,
    };
  }
}

configurePersistentUserData();

// 确保单实例运行，再次双击 exe 时自动唤起已有窗口
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
}

const MIME_MAP = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
  '.gz': 'application/octet-stream',
  '.bcmap': 'application/octet-stream',
  '.pfb': 'application/octet-stream',
  '.ttf': 'font/ttf',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.pdf': 'application/pdf',
};

function getDistDir() {
  return path.resolve(__dirname, '..', 'dist');
}

function getWindowStatePath() {
  return path.join(app.getPath('userData'), 'window-state.json');
}

function loadWindowState() {
  const defaults = { width: 1380, height: 860, isMaximized: false };
  try {
    const raw = fs.readFileSync(getWindowStatePath(), 'utf-8');
    const parsed = JSON.parse(raw);
    return {
      width:
        typeof parsed.width === 'number' && parsed.width >= 960 ? parsed.width : defaults.width,
      height:
        typeof parsed.height === 'number' && parsed.height >= 620 ? parsed.height : defaults.height,
      x: typeof parsed.x === 'number' ? parsed.x : undefined,
      y: typeof parsed.y === 'number' ? parsed.y : undefined,
      isMaximized: Boolean(parsed.isMaximized),
    };
  } catch {
    return defaults;
  }
}

function saveWindowState(win) {
  try {
    const isMaximized = win.isMaximized();
    const bounds = isMaximized ? win.getNormalBounds() : win.getBounds();
    fs.writeFileSync(
      getWindowStatePath(),
      JSON.stringify({
        width: bounds.width,
        height: bounds.height,
        x: bounds.x,
        y: bounds.y,
        isMaximized,
      }),
      'utf-8',
    );
  } catch {
    // 忽略窗口状态写入异常
  }
}

function resolveLegacyDataDirFromPick(pickedDir) {
  const probes = [
    pickedDir,
    path.join(pickedDir, 'data'),
    path.join(pickedDir, 'win-unpacked', 'data'),
  ];
  for (const p of probes) {
    if (fs.existsSync(path.join(p, 'IndexedDB'))) {
      return p;
    }
  }
  return null;
}

async function promptImportLegacyData(win) {
  const res = await dialog.showOpenDialog(win, {
    title: '选择旧版本文件夹或 data 目录（将无损恢复其中的全部资料库与配置）',
    properties: ['openDirectory'],
  });
  if (res.canceled || res.filePaths.length === 0) {
    return { ok: false, canceled: true };
  }

  const picked = res.filePaths[0];
  const resolvedDataDir = resolveLegacyDataDirFromPick(picked);
  if (!resolvedDataDir) {
    await dialog.showMessageBox(win, {
      type: 'warning',
      title: '未找到旧版数据',
      message: '所选目录中未检测到 IndexedDB 资料库数据。',
      detail: '请选择旧版本的文件夹（例如 desktop-v2.2.0、win-unpacked 或其内部的 data 文件夹）。',
    });
    return { ok: false, message: '未找到 IndexedDB 数据' };
  }

  const targetDir = app.getPath('userData');
  if (path.resolve(resolvedDataDir) === path.resolve(targetDir)) {
    await dialog.showMessageBox(win, {
      type: 'info',
      title: '提示',
      message: '所选目录正是当前正在使用的数据目录，无需重复导入。',
    });
    return { ok: false, message: '与当前目录相同' };
  }

  const stats = getDirStats(path.join(resolvedDataDir, 'IndexedDB'));
  const sizeMb = (stats.bytes / (1024 * 1024)).toFixed(1);
  const confirm = await dialog.showMessageBox(win, {
    type: 'question',
    buttons: ['确认导入并重启', '取消'],
    defaultId: 0,
    cancelId: 1,
    title: '确认从旧版本目录恢复数据',
    message: `检测到旧版资料库数据（约 ${sizeMb} MB），是否导入到当前统一数据目录？`,
    detail: `来源：${resolvedDataDir}\n\n导入前会自动把当前数据备份到 backups/ 目录，确认后将立即重启生效。`,
  });
  if (confirm.response !== 0) {
    return { ok: false, canceled: true };
  }

  const pendingDir = path.join(targetDir, '.pending-restore');
  if (fs.existsSync(pendingDir)) {
    fs.rmSync(pendingDir, { recursive: true, force: true });
  }
  copyStorageItemsSafe(resolvedDataDir, pendingDir);

  app.relaunch();
  app.exit(0);
  return { ok: true };
}

function registerAppProtocol() {
  const distDir = getDistDir();
  protocol.handle('app', async (request) => {
    const urlObj = new URL(request.url);
    let relPath = decodeURIComponent(urlObj.pathname).replace(/^\/+/, '');
    if (!relPath || relPath.endsWith('/')) {
      relPath += 'index.html';
    }

    const resolved = path.resolve(distDir, relPath);
    if (
      !resolved.startsWith(distDir) ||
      !fs.existsSync(resolved) ||
      fs.statSync(resolved).isDirectory()
    ) {
      return new Response('Not Found', { status: 404 });
    }

    const ext = path.extname(resolved).toLowerCase();
    const mime = MIME_MAP[ext] || 'application/octet-stream';
    const fileRes = await net.fetch(pathToFileURL(resolved).toString());
    return new Response(fileRes.body, {
      status: fileRes.status,
      headers: {
        'Content-Type': mime,
        'Cache-Control': 'no-cache',
      },
    });
  });
}

function buildAppMenu(win) {
  const template = [
    {
      label: '文件',
      submenu: [
        {
          label: '打开统一数据存储目录',
          click: () => {
            void shell.openPath(app.getPath('userData'));
          },
        },
        {
          label: '从旧版本 data 目录导入/恢复数据…',
          click: () => {
            void promptImportLegacyData(win);
          },
        },
        { type: 'separator' },
        {
          label: '重新加载界面',
          accelerator: 'CmdOrCtrl+R',
          click: () => win.webContents.reload(),
        },
        { type: 'separator' },
        { label: '退出', accelerator: 'Alt+F4', role: 'quit' },
      ],
    },
    {
      label: '编辑',
      submenu: [
        { label: '撤销', role: 'undo' },
        { label: '重做', role: 'redo' },
        { type: 'separator' },
        { label: '剪切', role: 'cut' },
        { label: '复制', role: 'copy' },
        { label: '粘贴', role: 'paste' },
        { label: '全选', role: 'selectAll' },
      ],
    },
    {
      label: '视图',
      submenu: [
        { label: '全屏切换', accelerator: 'F11', role: 'togglefullscreen' },
        { label: '重置界面缩放', role: 'resetZoom' },
        { label: '放大界面', role: 'zoomIn' },
        { label: '缩小界面', role: 'zoomOut' },
        { type: 'separator' },
        {
          label: '开发者工具',
          accelerator: 'CmdOrCtrl+Shift+I',
          click: () => win.webContents.toggleDevTools(),
        },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

let mainWindow = null;

function createMainWindow() {
  const state = loadWindowState();
  const iconPath = path.resolve(__dirname, '..', 'build', 'icon.png');
  const preloadPath = path.resolve(__dirname, 'preload.cjs');

  const win = new BrowserWindow({
    width: state.width,
    height: state.height,
    x: state.x,
    y: state.y,
    minWidth: 960,
    minHeight: 620,
    title: '中文离线 PDF 检索工具',
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    autoHideMenuBar: true,
    show: false,
    backgroundColor: '#f4f6f9',
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });

  if (state.isMaximized) {
    win.maximize();
  }

  buildAppMenu(win);

  // 禁止弹出任何浏览器新窗口或跳转到外部网页
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event, navUrl) => {
    if (!navUrl.startsWith('app://local/')) {
      event.preventDefault();
    }
  });

  win.once('ready-to-show', () => {
    win.show();
  });

  win.on('close', () => {
    saveWindowState(win);
  });

  win.on('closed', () => {
    mainWindow = null;
  });

  void win.loadURL('app://local/index.html');
  mainWindow = win;
}

ipcMain.handle('desktop:get-storage-info', () => ({
  userDataPath: activeStorageMeta.userDataPath || app.getPath('userData'),
  isPortable: activeStorageMeta.isPortable,
  migratedFrom: activeStorageMeta.migratedFrom,
}));

ipcMain.handle('desktop:open-data-folder', async () => {
  await shell.openPath(app.getPath('userData'));
  return { ok: true };
});

ipcMain.handle('desktop:import-legacy-data', async () => {
  if (!mainWindow) {
    return { ok: false };
  }
  return promptImportLegacyData(mainWindow);
});

app.on('second-instance', () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) {
      mainWindow.restore();
    }
    mainWindow.focus();
  }
});

app.whenReady().then(() => {
  // 允许剪切板与持久化存储权限，不弹出多余提示
  session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => {
    if (
      permission === 'clipboard-read' ||
      permission === 'clipboard-sanitized-write' ||
      permission === 'persistent-storage'
    ) {
      callback(true);
      return;
    }
    callback(false);
  });

  registerAppProtocol();
  createMainWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createMainWindow();
    }
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
