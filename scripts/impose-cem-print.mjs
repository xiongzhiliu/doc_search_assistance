import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import zlib from 'node:zlib';
import fontkit from '@pdf-lib/fontkit';
import {
  decodePDFRawStream,
  PDFArray,
  PDFDocument,
  PDFName,
  PDFRawStream,
  PDFRef,
  rgb,
} from 'pdf-lib';

const SOURCE_DIR = '/mnt/e/VibeCoding/Antigravity/计算电磁学PPT';
const OUTPUT_DIR = resolve(SOURCE_DIR, '打印成品');
const FONT_PATH = '/mnt/c/Windows/Fonts/simhei.ttf';
const CLEAN_PNG_DIR =
  '/home/lzx/.gemini/antigravity/brain/9346a93e-0394-4e42-a26b-35370bf6edde/scratch';

/**
 * 深蓝背景白/黄/红字页面（已 300DPI 反色清洗为纯白底深黑字）
 */
const CLEANED_DARK_PAGE_OVERRIDES = {
  '第七章 有限元法(3) (1).pdf#1': resolve(CLEAN_PNG_DIR, 'ch7_p1_clean.png'),
  '第八章 矩量法1(3).pdf#12': resolve(CLEAN_PNG_DIR, 'ch8_p12_clean.png'),
  '第八章 矩量法1(3).pdf#14': resolve(CLEAN_PNG_DIR, 'ch8_p14_clean.png'),
  '第八章 矩量法1(3).pdf#17': resolve(CLEAN_PNG_DIR, 'ch8_p17_clean.png'),
};

const CHAPTERS = [
  {
    file: '第一章-计算电磁学概述(4).pdf',
    shortName: '第1章 概述',
    fullTitle: '第1章 计算电磁学概述',
    bgCleanMode: 'none',
    topics: [
      { label: '电磁工程建模与概述', origPage: 52 },
      { label: '数值方法综合比较', origPage: 60 },
    ],
  },
  {
    file: '第2章 蒙特卡罗法（1）(4).pdf',
    shortName: '第2章 蒙特卡罗法',
    fullTitle: '第2章 蒙特卡罗法 (MC)',
    bgCleanMode: 'ch2-blue-wave',
    topics: [
      { label: 'MC法基本原理与随机游动', origPage: 11 },
      { label: 'MC法收敛性与无偏估计', origPage: 20 },
      { label: 'MC法基本问题与特点', origPage: 24 },
      { label: '拉普拉斯方程与伪随机数', origPage: 41 },
    ],
  },
  {
    file: '第4章 有限差分法(3).pdf',
    shortName: '第4章 有限差分法',
    fullTitle: '第4章 有限差分法 (FDM)',
    bgCleanMode: 'none',
    topics: [
      { label: 'CST 与 HFSS 对比', origPage: 6 },
      { label: '拉普拉斯/泊松五点差分与边界', origPage: 35 },
      { label: '迭代求解与超松弛加速', origPage: 38 },
    ],
  },
  {
    file: '第5章 时域有限差分法1(3).pdf',
    shortName: '第5章 FDTD-1',
    fullTitle: '第5章 时域有限差分法 (1) 基础与稳定性',
    bgCleanMode: 'none',
    topics: [
      { label: '5.1 自由空间差分格式与Yee元胞', origPage: 10 },
      { label: 'Yee网格分量定义与坐标', origPage: 20 },
      { label: '5.2 有耗媒质差分格式', origPage: 32 },
      { label: '5.3 数值稳定性 (CFL条件)', origPage: 50 },
      { label: '数值色散分析', origPage: 62 },
    ],
  },
  {
    file: '第5章 时域有限差分法2(3).pdf',
    shortName: '第5章 FDTD-2',
    fullTitle: '第5章 时域有限差分法 (2) 吸收边界',
    bgCleanMode: 'none',
    topics: [
      { label: '吸收边界条件概述', origPage: 3 },
      { label: 'Mur 吸收边界条件', origPage: 32 },
      { label: '5.6 PML 吸收边界条件', origPage: 34 },
      { label: '5.7 圆柱坐标系 PML', origPage: 69 },
    ],
  },
  {
    file: '第5章 时域有限差分法3(3).pdf',
    shortName: '第5章 FDTD-3',
    fullTitle: '第5章 时域有限差分法 (3) 周期与连接边界',
    bgCleanMode: 'none',
    topics: [
      { label: '5.7 周期性吸收边界条件', origPage: 2 },
      { label: '5.8 总场-散射场连接边界', origPage: 16 },
    ],
  },
  {
    file: '第6章 解非线性方程组的迭代法(2).pdf',
    shortName: '第6章 迭代法',
    fullTitle: '第6章 解线性/非线性方程组的迭代法',
    bgCleanMode: 'ch6-top-banner',
    topics: [
      { label: '6.1.1 雅可比 (Jacobi) 迭代法', origPage: 21 },
      { label: '6.1.2 高斯-赛德尔迭代法与例1', origPage: 30 },
      { label: '6.1.3 超松弛 (SOR) 迭代法', origPage: 39 },
      { label: '6.2 迭代法收敛条件与谱半径', origPage: 48 },
      { label: '例5: SOR 收敛性讨论', origPage: 66 },
    ],
  },
  {
    file: '第七章 有限元法(3) (1).pdf',
    shortName: '第7章 有限元法',
    fullTitle: '第7章 有限元法 (FEM)',
    bgCleanMode: 'none',
    topics: [
      { label: '7.1 概述与有限元主要特点', origPage: 2 },
      { label: '7.2 变分原理与尤拉方程', origPage: 13 },
      { label: '瑞利-里兹法与边界条件', origPage: 22 },
      { label: '泛函极值与尤拉推导', origPage: 32 },
    ],
  },
  {
    file: '第七章 有限元法举例 (1).pdf',
    shortName: '第7章 有限元举例',
    fullTitle: '第7章 有限元法举例（重点推导）',
    bgCleanMode: 'none',
    topics: [
      { label: '三角面元数据结构与系数', origPage: 5 },
      { label: '分片线性插值与基函数推导', origPage: 8 },
      { label: '形函数与矩阵形式 (7-39)', origPage: 10 },
    ],
  },
  {
    file: '第八章 矩量法1(3).pdf',
    shortName: '第8章 矩量法-1',
    fullTitle: '第8章 矩量法 (MoM) 基础与原理',
    bgCleanMode: 'none',
    topics: [
      { label: '矩量法原理/基函数/权函数/内积', origPage: 1 },
      { label: 'MoM 法基本步骤（已去蓝底）', origPage: 12 },
      { label: '6.3 点匹配法与典型算例', origPage: 31 },
    ],
  },
  {
    file: '第八章 矩量法2(3).pdf',
    shortName: '第8章 矩量法-2',
    fullTitle: '第8章 矩量法 (MoM) 线天线与Hallen方程',
    bgCleanMode: 'none',
    topics: [
      { label: 'Hallen 方程推导 (21)-(22)', origPage: 8 },
      { label: '6.5 MoM法解Hallen方程与基函数', origPage: 10 },
      { label: '细线电流展开与矩阵方程', origPage: 15 },
    ],
  },
  {
    file: '第八章 矩量法举例(3).pdf',
    shortName: '第8章 矩量法举例',
    fullTitle: '第8章 矩量法举例（重点计算）',
    bgCleanMode: 'none',
    topics: [
      { label: '带电导体棒电场分布与点匹配', origPage: 9 },
      { label: 'MoM 电位系数 z_mn 与矩阵方程', origPage: 10 },
    ],
  },
];

const A4_LANDSCAPE = { width: 841.89, height: 595.28 };

const COLOR_TEXT = rgb(0.12, 0.14, 0.18);
const COLOR_MUTED = rgb(0.42, 0.45, 0.5);
const COLOR_BORDER = rgb(0.55, 0.58, 0.62);
const COLOR_LABEL_BG = rgb(0.94, 0.95, 0.97);
const COLOR_RULE = rgb(0.84, 0.86, 0.89);
const COLOR_ACCENT = rgb(0.1, 0.25, 0.48);

function cleanChapterVectorBackgrounds(srcDoc, bgCleanMode) {
  if (bgCleanMode === 'none') {
    return;
  }
  const transformer =
    bgCleanMode === 'ch2-blue-wave'
      ? (text) => {
          let out = text.replace(/\/SD\d+\s+sh\b/g, '');
          out = out.replace(/0\.4\s+0\.8\s+1\s+rg\s+q[\s\S]*?\bf\*?\s+Q/g, '');
          out = out.replace(/0\.2\s+0\.6\s+0\.8\s+rg\s+q[\s\S]*?\bf\*?\s+Q/g, '');
          out = out.replace(/0\.0\d*\s+0\.[4-7]\d*\s+0\.[7-9]\d*\s+rg\s+q[\s\S]*?\bf\*?\s+Q/g, '');
          return out;
        }
      : (text) => {
          let out = text.replace(/\/SD\d+\s+sh\b/g, '');
          out = out.replace(
            /(?:0\.8\s+0\.8\s+0\.902|0\.6\s+0\.6\s+0\.8|0\s+0\s+0\.49)\s+rg\s+q\s+\/GS\d+\s+gs\s+[\d.]+\s+[\d.]+\s+[\d.]+\s+[\d.]+\s+re\s+f\*?\s+Q/g,
            '',
          );
          out = out.replace(
            /q\s+\/GS\d+\s+gs\s+(?:10\.32|21\.6|32\.28|43\.08)\s+(?:0|10\.68|10\.8|21\.36|21\.6|32\.28)\s+1[01]\.\d+\s+1[01]\.\d+\s+re\s+f\*?\s+Q/g,
            '',
          );
          return out;
        };

  for (const page of srcDoc.getPages()) {
    const rawContents = page.node.get(PDFName.of('Contents'));
    if (!rawContents) {
      continue;
    }
    const refs = [];
    if (rawContents instanceof PDFRef) {
      const looked = srcDoc.context.lookup(rawContents);
      if (looked instanceof PDFArray) {
        for (const item of looked.asArray()) {
          if (item instanceof PDFRef) {
            refs.push(item);
          }
        }
      } else {
        refs.push(rawContents);
      }
    } else if (rawContents instanceof PDFArray) {
      for (const item of rawContents.asArray()) {
        if (item instanceof PDFRef) {
          refs.push(item);
        }
      }
    }

    for (const ref of refs) {
      const obj = srcDoc.context.lookup(ref);
      if (obj && obj.contents) {
        const rawBytes = decodePDFRawStream(obj).decode();
        const text = Buffer.from(rawBytes).toString('latin1');
        const cleaned = transformer(text);
        if (cleaned !== text) {
          const deflated = zlib.deflateSync(Buffer.from(cleaned, 'latin1'));
          const newDict = obj.dict.clone(srcDoc.context);
          newDict.set(PDFName.of('Filter'), PDFName.of('FlateDecode'));
          newDict.set(PDFName.of('Length'), srcDoc.context.obj(deflated.length));
          srcDoc.context.assign(ref, PDFRawStream.of(newDict, deflated));
        }
      }
    }
  }
}

function drawRunningHeader(page, pageSize, font, chapterTitle, printPageNum, totalPages) {
  const { width, height } = pageSize;
  const isOdd = printPageNum % 2 === 1;
  // 短边左装订：奇数页左侧留装订边，偶数页右侧留装订边
  const leftMargin = isOdd ? 30 : 16;
  const rightMargin = isOdd ? 16 : 30;
  const headerY = height - 18;

  page.drawText(`计算电磁学  |  ${chapterTitle}`, {
    x: leftMargin,
    y: headerY,
    size: 8.5,
    font,
    color: COLOR_TEXT,
  });

  const rightText = `P.${printPageNum} / ${totalPages}  (第${Math.ceil(printPageNum / 2)}张${isOdd ? '正' : '反'})`;
  const rw = font.widthOfTextAtSize(rightText, 8.5);
  page.drawText(rightText, {
    x: width - rightMargin - rw,
    y: headerY,
    size: 8.5,
    font,
    color: COLOR_MUTED,
  });

  page.drawLine({
    start: { x: leftMargin, y: headerY - 4 },
    end: { x: width - rightMargin, y: headerY - 4 },
    thickness: 0.5,
    color: COLOR_RULE,
  });
}

function drawFrontMatterPages(
  tocPage1,
  tocPage2,
  pageSize,
  font,
  tocEntries,
  topicEntries,
  totalPages,
) {
  const { width, height } = pageSize;
  const totalSheets = Math.ceil(totalPages / 2);

  // ==================== 第 1 页：总目录 ====================
  const mL = 32;
  const mR = 20;
  let y = height - 36;

  tocPage1.drawText('计算电磁学 · 开卷考试打印合集（A4横向 6合1 短边翻页 · 去背景版）', {
    x: mL,
    y,
    size: 17,
    font,
    color: COLOR_ACCENT,
  });
  y -= 22;

  const printTip = `打印参数：A4 横向 · 100%原大小（不缩放） · 灰度双面 · 左侧短边装订选「短边翻转」 · 共 ${totalPages} 页（${totalSheets} 张A4，无空白页）`;
  tocPage1.drawRectangle({
    x: mL,
    y: y - 16,
    width: width - mL - mR,
    height: 24,
    color: COLOR_LABEL_BG,
    borderColor: COLOR_BORDER,
    borderWidth: 0.6,
  });
  tocPage1.drawText(printTip, {
    x: mL + 8,
    y: y - 8,
    size: 9.2,
    font,
    color: COLOR_TEXT,
  });
  y -= 34;

  tocPage1.drawText(
    '一、全书 12 份课件章节目录（3列×2行=每页6张PPT；已自动清理第2章蓝波浪、第6章蓝顶栏及第7/8章深蓝底白字页）',
    {
      x: mL,
      y,
      size: 10.2,
      font,
      color: COLOR_ACCENT,
    },
  );
  y -= 18;

  const colX = [mL + 6, mL + 290, mL + 375, mL + 455, mL + 585, mL + 700];
  tocPage1.drawRectangle({
    x: mL,
    y: y - 5,
    width: width - mL - mR,
    height: 18,
    color: COLOR_LABEL_BG,
  });
  const headers = ['章节名称', '原页数', '拼版', '打印页码范围', '双面纸张号', '标签色建议'];
  headers.forEach((h, idx) => {
    tocPage1.drawText(h, { x: colX[idx], y, size: 9.5, font, color: COLOR_TEXT });
  });
  y -= 20;

  const tagHints = [
    '灰/白',
    '蓝',
    '绿',
    '黄',
    '黄',
    '黄',
    '橙',
    '红',
    '红(重点)',
    '紫',
    '紫',
    '紫(重点)',
  ];

  tocEntries.forEach((entry, idx) => {
    const sheetStart = Math.ceil(entry.startPrintPage / 2);
    const sheetEnd = Math.ceil(entry.endPrintPage / 2);

    tocPage1.drawText(entry.fullTitle, { x: colX[0], y, size: 9.5, font, color: COLOR_TEXT });
    tocPage1.drawText(`${entry.origPages} 页`, {
      x: colX[1],
      y,
      size: 9.5,
      font,
      color: COLOR_MUTED,
    });
    tocPage1.drawText('6合1 (3×2)', { x: colX[2], y, size: 9.5, font, color: COLOR_MUTED });
    tocPage1.drawText(`P.${entry.startPrintPage} ~ P.${entry.endPrintPage}`, {
      x: colX[3],
      y,
      size: 9.5,
      font,
      color: COLOR_ACCENT,
    });
    tocPage1.drawText(`第 ${sheetStart} ~ ${sheetEnd} 张`, {
      x: colX[4],
      y,
      size: 9.5,
      font,
      color: COLOR_TEXT,
    });
    tocPage1.drawText(tagHints[idx] || '', {
      x: colX[5],
      y,
      size: 9.5,
      font,
      color: COLOR_MUTED,
    });

    tocPage1.drawLine({
      start: { x: mL, y: y - 6 },
      end: { x: width - mR, y: y - 6 },
      thickness: 0.4,
      color: COLOR_RULE,
    });
    y -= 23;
  });

  tocPage1.drawText(
    '注：各章连续紧凑排版，无空白插入页；每格顶部标注“章节名 · 原第 X 页”，两行之间与页底均留有适量留白可手写批注。',
    {
      x: mL,
      y: 42,
      size: 8.8,
      font,
      color: COLOR_MUTED,
    },
  );
  const p1Footer = `P.1 / ${totalPages}（第1张正面）`;
  const p1Fw = font.widthOfTextAtSize(p1Footer, 8.5);
  tocPage1.drawText(p1Footer, {
    x: width - mR - p1Fw,
    y: 22,
    size: 8.5,
    font,
    color: COLOR_MUTED,
  });

  // ==================== 第 2 页：高频考点速查表 ====================
  const mL2 = 20;
  const mR2 = 32;
  let y2 = height - 34;

  tocPage2.drawText('二、考场高频考点、公式与例题页码速查表（直接按 P.xx 翻页）', {
    x: mL2,
    y: y2,
    size: 14,
    font,
    color: COLOR_ACCENT,
  });
  y2 -= 24;

  const half = Math.ceil(topicEntries.length / 2);
  const colWidth = (width - mL2 - mR2 - 22) / 2;
  const topicRowStep = 20.0;
  const topicFontSize = 8.6;

  for (let colIdx = 0; colIdx < 2; colIdx += 1) {
    const startIdx = colIdx * half;
    const slice = topicEntries.slice(startIdx, startIdx + half);
    const baseX = mL2 + colIdx * (colWidth + 22);
    let cy = y2;

    tocPage2.drawRectangle({
      x: baseX,
      y: cy - 4,
      width: colWidth,
      height: 16,
      color: COLOR_LABEL_BG,
    });
    tocPage2.drawText('章节 / 考点与例题', {
      x: baseX + 4,
      y: cy,
      size: topicFontSize,
      font,
      color: COLOR_TEXT,
    });
    tocPage2.drawText('打印页码 (原页)', {
      x: baseX + colWidth - 88,
      y: cy,
      size: topicFontSize,
      font,
      color: COLOR_ACCENT,
    });
    cy -= 19;

    for (const item of slice) {
      const leftText = `[${item.shortName}] ${item.label}`;
      const rightText = `P.${item.printPage} (原p.${item.origPage})`;
      tocPage2.drawText(leftText, {
        x: baseX + 4,
        y: cy,
        size: topicFontSize,
        font,
        color: COLOR_TEXT,
      });
      const rw = font.widthOfTextAtSize(rightText, topicFontSize);
      tocPage2.drawText(rightText, {
        x: baseX + colWidth - rw - 4,
        y: cy,
        size: topicFontSize,
        font,
        color: COLOR_ACCENT,
      });
      tocPage2.drawLine({
        start: { x: baseX, y: cy - 5.5 },
        end: { x: baseX + colWidth, y: cy - 5.5 },
        thickness: 0.35,
        color: COLOR_RULE,
      });
      cy -= topicRowStep;
    }
  }

  const boxBottomY = 38;
  const boxHeight = 44;
  tocPage2.drawRectangle({
    x: mL2,
    y: boxBottomY,
    width: width - mL2 - mR2,
    height: boxHeight,
    borderColor: COLOR_BORDER,
    borderWidth: 0.5,
  });
  tocPage2.drawText('考前自记最常用公式 / 老师划重点页码区：', {
    x: mL2 + 8,
    y: boxBottomY + boxHeight - 14,
    size: 8.8,
    font,
    color: COLOR_MUTED,
  });

  const p2Footer = `P.2 / ${totalPages}（第1张反面）`;
  const p2Fw = font.widthOfTextAtSize(p2Footer, 8.5);
  tocPage2.drawText(p2Footer, {
    x: width - mR2 - p2Fw,
    y: 18,
    size: 8.5,
    font,
    color: COLOR_MUTED,
  });
}

async function main() {
  mkdirSync(OUTPUT_DIR, { recursive: true });
  const fontBytes = readFileSync(FONT_PATH);
  const pageSize = A4_LANDSCAPE;

  const outDoc = await PDFDocument.create();
  outDoc.registerFontkit(fontkit);
  const cjkFont = await outDoc.embedFont(fontBytes, { subset: true });

  const tocPage1 = outDoc.addPage([pageSize.width, pageSize.height]);
  const tocPage2 = outDoc.addPage([pageSize.width, pageSize.height]);

  const tocEntries = [];
  const topicEntries = [];
  const headerQueue = [];

  // A4 横向 3列 × 2行 = 每页 6 张 4:3 PPT（紧凑贴合边框 + 均衡留白）
  const cols = 3;
  const rows = 2;
  const perPage = cols * rows;
  const labelH = 12.5;
  const colGap = 7;

  console.log('开始生成：计算电磁学_A4横向_6合1_短边翻页去背景版.pdf ...');

  for (const ch of CHAPTERS) {
    const srcPath = resolve(SOURCE_DIR, ch.file);
    if (!existsSync(srcPath)) {
      throw new Error(`未找到源文件：${srcPath}`);
    }
    const srcDoc = await PDFDocument.load(readFileSync(srcPath), { ignoreEncryption: true });
    cleanChapterVectorBackgrounds(srcDoc, ch.bgCleanMode);

    const origCount = srcDoc.getPageCount();
    const startPrintPage = outDoc.getPageCount() + 1;
    const embeddedPages = await outDoc.embedPages(srcDoc.getPages());

    const pngOverrides = new Map();
    for (let pIdx = 0; pIdx < origCount; pIdx += 1) {
      const key = `${ch.file}#${pIdx + 1}`;
      const pngPath = CLEANED_DARK_PAGE_OVERRIDES[key];
      if (pngPath && existsSync(pngPath)) {
        pngOverrides.set(pIdx, await outDoc.embedPng(readFileSync(pngPath)));
      }
    }

    const sheetCount = Math.ceil(origCount / perPage);
    for (let s = 0; s < sheetCount; s += 1) {
      const outPage = outDoc.addPage([pageSize.width, pageSize.height]);
      const printPageNum = outDoc.getPageCount();
      const isOdd = printPageNum % 2 === 1;

      const leftMargin = isOdd ? 30 : 16;
      const rightMargin = isOdd ? 16 : 30;
      const headerBottomY = pageSize.height - 26;
      const bottomMargin = 18;

      const usableW = pageSize.width - leftMargin - rightMargin;
      const cellW = (usableW - colGap * (cols - 1)) / cols;
      // 紧贴 4:3 比例计算单格高度，杜绝框内大片空白
      const tightSlideH = (cellW - 2) * (540 / 720);
      const cellH = labelH + tightSlideH + 2;

      const availH = headerBottomY - bottomMargin;
      const extraH = Math.max(0, availH - rows * cellH);
      const topGap = Math.round(extraH * 0.3);
      const rowGap = Math.round(extraH * 0.36);

      for (let slot = 0; slot < perPage; slot += 1) {
        const origIdx = s * perPage + slot;
        if (origIdx >= origCount) {
          break;
        }
        const col = slot % cols;
        const row = Math.floor(slot / cols);

        const cellX = leftMargin + col * (cellW + colGap);
        const cellTopY = headerBottomY - topGap - row * (cellH + rowGap);
        const cellBottomY = cellTopY - cellH;

        const labelBottomY = cellTopY - labelH;
        outPage.drawRectangle({
          x: cellX,
          y: labelBottomY,
          width: cellW,
          height: labelH,
          color: COLOR_LABEL_BG,
        });
        outPage.drawText(`${ch.shortName} · 原第 ${origIdx + 1}/${origCount} 页`, {
          x: cellX + 4,
          y: labelBottomY + 3.2,
          size: 7.2,
          font: cjkFont,
          color: COLOR_TEXT,
        });

        const availSlideW = cellW - 2;
        const availSlideH = cellH - labelH - 2;

        const overrideImg = pngOverrides.get(origIdx);
        if (overrideImg) {
          const scale = Math.min(availSlideW / overrideImg.width, availSlideH / overrideImg.height);
          const drawW = overrideImg.width * scale;
          const drawH = overrideImg.height * scale;
          const drawX = cellX + (cellW - drawW) / 2;
          const drawY = cellBottomY + (availSlideH - drawH) / 2 + 1;
          outPage.drawImage(overrideImg, { x: drawX, y: drawY, width: drawW, height: drawH });
        } else {
          const emb = embeddedPages[origIdx];
          const scale = Math.min(availSlideW / emb.width, availSlideH / emb.height);
          const drawW = emb.width * scale;
          const drawH = emb.height * scale;
          const drawX = cellX + (cellW - drawW) / 2;
          const drawY = cellBottomY + (availSlideH - drawH) / 2 + 1;
          outPage.drawPage(emb, { x: drawX, y: drawY, width: drawW, height: drawH });
        }

        outPage.drawRectangle({
          x: cellX,
          y: cellBottomY,
          width: cellW,
          height: cellH,
          borderColor: COLOR_BORDER,
          borderWidth: 0.6,
        });
        outPage.drawLine({
          start: { x: cellX, y: labelBottomY },
          end: { x: cellX + cellW, y: labelBottomY },
          thickness: 0.4,
          color: COLOR_RULE,
        });
      }

      headerQueue.push({
        page: outPage,
        chapterTitle: ch.fullTitle,
        printPageNum,
      });
    }

    const endPrintPage = outDoc.getPageCount();
    tocEntries.push({
      shortName: ch.shortName,
      fullTitle: ch.fullTitle,
      origPages: origCount,
      startPrintPage,
      endPrintPage,
    });

    for (const topic of ch.topics) {
      const clampedOrig = Math.max(1, Math.min(origCount, topic.origPage));
      const offsetSheet = Math.floor((clampedOrig - 1) / perPage);
      topicEntries.push({
        shortName: ch.shortName,
        label: topic.label,
        origPage: clampedOrig,
        printPage: startPrintPage + offsetSheet,
      });
    }

    console.log(
      `  ✓ ${ch.shortName}: 原 ${origCount} 页 -> 打印 P.${startPrintPage}~P.${endPrintPage} (6up 3×2, bg=${ch.bgCleanMode})`,
    );
  }

  const totalPages = outDoc.getPageCount();
  for (const h of headerQueue) {
    drawRunningHeader(h.page, pageSize, cjkFont, h.chapterTitle, h.printPageNum, totalPages);
  }
  drawFrontMatterPages(tocPage1, tocPage2, pageSize, cjkFont, tocEntries, topicEntries, totalPages);

  const outPath = resolve(OUTPUT_DIR, '计算电磁学_A4横向_6合1_短边翻页去背景版.pdf');
  const bytes = await outDoc.save({ useObjectStreams: true });
  writeFileSync(outPath, bytes);
  const sizeMB = (statSync(outPath).size / 1024 / 1024).toFixed(2);
  console.log(
    `✅ 输出完成：${outPath} | 共 ${totalPages} 页（双面 ${Math.ceil(totalPages / 2)} 张A4） | ${sizeMB} MB`,
  );
}

main().catch((err) => {
  console.error('拼版失败:', err);
  process.exit(1);
});
