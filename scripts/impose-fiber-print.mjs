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

const SOURCE_DIR = '/mnt/e/VibeCoding/Antigravity/光纤通信系统';
const OUTPUT_DIR = resolve(SOURCE_DIR, '打印成品');
const FONT_PATH = '/mnt/c/Windows/Fonts/simhei.ttf';

const CHAPTERS = [
  {
    file: '第1章绪论(1).pdf',
    shortName: '第1章 绪论',
    fullTitle: '第1章 绪论',
    bgCleanMode: 'ch14-footer-and-wave',
    wavePages: new Set([4]),
    topics: [
      { label: '1.1 通信与光通信发展历程', origPage: 9 },
      { label: '1.2 光纤通信系统基本组成', origPage: 44 },
      { label: '1.3 光纤通信发展趋势', origPage: 67 },
    ],
  },
  {
    file: '第2章光纤的传输理论(1).pdf',
    shortName: '第2章 光纤传输',
    fullTitle: '第2章 光纤的传输理论',
    bgCleanMode: 'ch14-footer-and-wave',
    wavePages: new Set([2, 3]),
    topics: [
      { label: '2.1 光纤结构、制作与分类', origPage: 6 },
      { label: '2.2 光纤传输原理与数值孔径 NA', origPage: 30 },
      { label: '2.3 归一化频率V与单模条件', origPage: 52 },
      { label: '2.4.1 光纤损耗（吸收/散射/弯曲）', origPage: 65 },
      { label: '2.4.2 光纤色散（模式/色度/PMD）', origPage: 84 },
      { label: '2.5 光缆基本要求与结构', origPage: 109 },
      { label: '2.6 光纤特性测量与 OTDR', origPage: 131 },
    ],
  },
  {
    file: '第3章激光器及光发射机(1).pdf',
    shortName: '第3章 激光器',
    fullTitle: '第3章 激光器及光发射机',
    bgCleanMode: 'ch14-footer-and-wave',
    wavePages: new Set([2, 4]),
    topics: [
      { label: '3.1 光与物质相互作用', origPage: 10 },
      { label: '3.2 半导体激光器结构与 DFB/QW', origPage: 43 },
      { label: '3.2 频率啁啾与动态特性', origPage: 70 },
      { label: '3.3 激光器伏安/P-I 特性与阈值', origPage: 77 },
      { label: '3.4 半导体发光二极管 LED', origPage: 106 },
      { label: '3.5 光发射机结构、APC 与消光比', origPage: 114 },
    ],
  },
  {
    file: '第4章光检测器及光接收机(2).pdf',
    shortName: '第4章 光接收机',
    fullTitle: '第4章 光检测器及光接收机',
    bgCleanMode: 'ch14-footer-and-wave',
    wavePages: new Set([2, 4]),
    topics: [
      { label: '4.1.1 光电效应、响应度与量子效率', origPage: 7 },
      { label: '4.1.2 PIN 与 APD 光电二极管', origPage: 17 },
      { label: '4.2 光接收机基本组成', origPage: 40 },
      { label: '4.3 光接收机噪声（散粒/热噪声）', origPage: 55 },
      { label: '4.4 光接收机灵敏度与 Q 因子', origPage: 68 },
      { label: '4.5 光接收机性能评估与眼图', origPage: 82 },
    ],
  },
  {
    file: '第5章光无源器件(2).pdf',
    shortName: '第5章 无源器件',
    fullTitle: '第5章 光无源器件',
    bgCleanMode: 'ch56-blue-logo',
    wavePages: new Set(),
    topics: [
      { label: '5.1 光连接器分类与主要指标', origPage: 8 },
      { label: '5.2 光衰减器分类与应用', origPage: 22 },
      { label: '5.3 光耦合器（分光比/插入损耗）', origPage: 28 },
      { label: '5.4 光滤波器与 DWDM 波长规划', origPage: 45 },
      { label: '5.6 光隔离器与光环行器', origPage: 92 },
      { label: '5.7 光调制器（外调制/MZM）', origPage: 102 },
      { label: '5.8 光开关 Switches', origPage: 115 },
    ],
  },
  {
    file: '第6章光放大器(2).pdf',
    shortName: '第6章 光放大器',
    fullTitle: '第6章 光放大器',
    bgCleanMode: 'ch56-blue-logo',
    wavePages: new Set(),
    topics: [
      { label: '6.1 光放大器概述与增益指标', origPage: 4 },
      { label: '6.2 掺铒光纤放大器 EDFA 与 ASE', origPage: 14 },
      { label: '6.2 EDFA 噪声系数与增益平坦', origPage: 22 },
      { label: '6.3 半导体光放大器 SOA', origPage: 55 },
      { label: '6.4 光纤拉曼放大器 FRA', origPage: 62 },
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

/**
 * 100% 矢量无损清理《光纤通信系统》PPT 中的打印耗墨背景装饰：
 * - 第 1~4 章：去除底部深黑/深灰粗页脚条（461页）与提纲页灰色网格波浪背景图（7页），保留全部正文与标注；
 * - 第 5~6 章：去除左上角蓝色渐变方块装饰（206页），保留标题、分隔线与正文图表。
 */
function cleanFiberVectorBackgrounds(srcDoc, ch) {
  const pages = srcDoc.getPages();
  for (let i = 0; i < pages.length; i += 1) {
    const pageNum = i + 1;
    const page = pages[i];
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
      if (!obj || !obj.contents) {
        continue;
      }
      const rawBytes = decodePDFRawStream(obj).decode();
      const text = Buffer.from(rawBytes).toString('latin1');
      let cleaned = text;

      if (ch.bgCleanMode === 'ch14-footer-and-wave') {
        // 仅删除底部 32pt 深灰黑粗条的 q...Q 绘制块，保留前面的 rg 颜色状态避免影响后续标题文字
        cleaned = cleaned.replace(
          /(0\.227\s+0\.255\s+0\.294\s+rg\s+)q\s+\/GS\d+\s+gs\s+0\s+507\.72\s+m[\s\S]{0,120}?f\*?\s+Q/g,
          '$1',
        );
        // 去除提纲页灰色网格波浪底图
        if (ch.wavePages.has(pageNum)) {
          cleaned = cleaned.replace(
            /q\s+720\s+0\s+0\s+-540\s+0\s+540\s+cm\s+\/IM\d+\s+Do\s+Q/g,
            '',
          );
          cleaned = cleaned.replace(
            /q\s+720\s+0\s+0\s+-507\.96\s+0\s+507\.96\s+cm\s+\/IM\d+\s+Do\s+Q/g,
            '',
          );
        }
      } else if (ch.bgCleanMode === 'ch56-blue-logo') {
        // 去除第 5~6 章左上角 44x47 蓝底渐变块及其内部蓝条纹装饰（保留前置 rg 状态）
        cleaned = cleaned.replace(
          /q\s+34\.8\s+42\s+44\.04\s+47\.64\s+re\s+W\*?\s+n\s+\/GS\d+\s+gs\s+q\s+\/SD\d+\s+sh\s+Q\s+Q/g,
          '',
        );
        cleaned = cleaned.replace(
          /(0\.31\s+0\.506\s+0\.741\s+rg\s+)q\s+\/GS\d+\s+gs\s+56\.602\s+86\.89\s+m[\s\S]*?\bf\*?\s+Q/,
          '$1',
        );
      }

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

function drawRunningHeader(page, pageSize, font, chapterTitle, printPageNum, totalPages) {
  const { width, height } = pageSize;
  const isOdd = printPageNum % 2 === 1;
  const leftMargin = isOdd ? 30 : 16;
  const rightMargin = isOdd ? 16 : 30;
  const headerY = height - 18;

  page.drawText(`光纤通信系统  |  ${chapterTitle}`, {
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
  let y = height - 38;

  tocPage1.drawText('光纤通信系统 · 开卷考试打印合集（A4横向 6合1 短边翻页 · 去背景版）', {
    x: mL,
    y,
    size: 17,
    font,
    color: COLOR_ACCENT,
  });
  y -= 24;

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
  y -= 36;

  tocPage1.drawText(
    '一、全书 6 章课件目录（3列×2行=每页6张PPT；已自动清理底部深黑粗条、提纲波浪底图与蓝渐变装饰块）',
    {
      x: mL,
      y,
      size: 10.2,
      font,
      color: COLOR_ACCENT,
    },
  );
  y -= 20;

  const colX = [mL + 6, mL + 280, mL + 370, mL + 455, mL + 585, mL + 700];
  tocPage1.drawRectangle({
    x: mL,
    y: y - 5,
    width: width - mL - mR,
    height: 20,
    color: COLOR_LABEL_BG,
  });
  const headers = ['章节名称', '原页数', '拼版', '打印页码范围', '双面纸张号', '标签色建议'];
  headers.forEach((h, idx) => {
    tocPage1.drawText(h, { x: colX[idx], y, size: 10, font, color: COLOR_TEXT });
  });
  y -= 26;

  const tagHints = ['灰/白', '蓝(重点)', '绿(重点)', '黄(重点)', '橙', '红(重点)'];

  tocEntries.forEach((entry, idx) => {
    const sheetStart = Math.ceil(entry.startPrintPage / 2);
    const sheetEnd = Math.ceil(entry.endPrintPage / 2);

    tocPage1.drawText(entry.fullTitle, { x: colX[0], y, size: 10, font, color: COLOR_TEXT });
    tocPage1.drawText(`${entry.origPages} 页`, {
      x: colX[1],
      y,
      size: 10,
      font,
      color: COLOR_MUTED,
    });
    tocPage1.drawText('6合1 (3×2)', { x: colX[2], y, size: 10, font, color: COLOR_MUTED });
    tocPage1.drawText(`P.${entry.startPrintPage} ~ P.${entry.endPrintPage}`, {
      x: colX[3],
      y,
      size: 10,
      font,
      color: COLOR_ACCENT,
    });
    tocPage1.drawText(`第 ${sheetStart} ~ ${sheetEnd} 张`, {
      x: colX[4],
      y,
      size: 10,
      font,
      color: COLOR_TEXT,
    });
    tocPage1.drawText(tagHints[idx] || '', {
      x: colX[5],
      y,
      size: 10,
      font,
      color: COLOR_MUTED,
    });

    tocPage1.drawLine({
      start: { x: mL, y: y - 8 },
      end: { x: width - mR, y: y - 8 },
      thickness: 0.4,
      color: COLOR_RULE,
    });
    y -= 30;
  });

  const boxY = 74;
  const boxH = 150;
  tocPage1.drawRectangle({
    x: mL,
    y: boxY,
    width: width - mL - mR,
    height: boxH,
    borderColor: COLOR_BORDER,
    borderWidth: 0.5,
  });
  tocPage1.drawText('考前自记核心公式 / 常用常数（c, h, q, kB, dBm 换算）手写区：', {
    x: mL + 10,
    y: boxY + boxH - 18,
    size: 9.5,
    font,
    color: COLOR_ACCENT,
  });
  for (let ly = boxY + boxH - 40; ly > boxY + 14; ly -= 24) {
    tocPage1.drawLine({
      start: { x: mL + 10, y: ly },
      end: { x: width - mR - 10, y: ly },
      thickness: 0.35,
      color: COLOR_RULE,
    });
  }

  tocPage1.drawText(
    '注：各章连续紧凑排版，无空白插入页；每格顶部标注“章节名 · 原第 X 页”。下一页为高频考点与节次页码速查表。',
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

  tocPage2.drawText('二、考场高频考点、节次与公式页码速查表（直接按 P.xx 翻页）', {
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
    tocPage2.drawText('章节 / 考点与节次', {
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
  tocPage2.drawText('老师划重点 / 历年真题对应页码速记区：', {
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

  const cols = 3;
  const rows = 2;
  const perPage = cols * rows;
  const labelH = 12.5;
  const colGap = 7;

  console.log('开始生成：光纤通信系统_A4横向_6合1_短边翻页去背景版.pdf ...');

  for (const ch of CHAPTERS) {
    const srcPath = resolve(SOURCE_DIR, ch.file);
    if (!existsSync(srcPath)) {
      throw new Error(`未找到源文件：${srcPath}`);
    }
    const srcDoc = await PDFDocument.load(readFileSync(srcPath), { ignoreEncryption: true });
    cleanFiberVectorBackgrounds(srcDoc, ch);

    const origCount = srcDoc.getPageCount();
    const startPrintPage = outDoc.getPageCount() + 1;
    const embeddedPages = await outDoc.embedPages(srcDoc.getPages());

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
        const emb = embeddedPages[origIdx];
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
        const scale = Math.min(availSlideW / emb.width, availSlideH / emb.height);
        const drawW = emb.width * scale;
        const drawH = emb.height * scale;
        const drawX = cellX + (cellW - drawW) / 2;
        const drawY = cellBottomY + (availSlideH - drawH) / 2 + 1;

        outPage.drawPage(emb, { x: drawX, y: drawY, width: drawW, height: drawH });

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

  const outPath = resolve(OUTPUT_DIR, '光纤通信系统_A4横向_6合1_短边翻页去背景版.pdf');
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
