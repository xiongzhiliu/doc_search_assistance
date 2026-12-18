import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import fontkit from '@pdf-lib/fontkit';
import { PDFDocument, rgb } from 'pdf-lib';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const fixturesDir = resolve(rootDir, 'test-fixtures');
const basicDir = resolve(fixturesDir, 'basic');
const extraDir = resolve(fixturesDir, 'extra');
const modifiedDir = resolve(fixturesDir, 'modified');
const stressDir = resolve(fixturesDir, 'stress');

const FONT_CANDIDATES = [
  '/mnt/c/Windows/Fonts/simhei.ttf',
  '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc',
  '/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc',
];

function findCjkFontPath() {
  for (const p of FONT_CANDIDATES) {
    if (existsSync(p)) {
      return p;
    }
  }
  throw new Error('未找到可用的中文字体文件，无法生成中文测试 PDF。');
}

/**
 * 使用 Python PIL 生成一张包含“波导”字样的纯位图 PNG（无 PDF 文字层），
 * 用于 03_TESTS.md 中 A.pdf 第 3 页的扫描页验收用例。
 */
function generateScannedWaveguidePng(outPath, fontPath) {
  const pyCode = `
import sys
from PIL import Image, ImageDraw, ImageFont

out_path, font_path = sys.argv[1], sys.argv[2]
img = Image.new("RGB", (800, 520), color=(252, 252, 250))
draw = ImageDraw.Draw(img)
draw.rectangle([24, 24, 776, 496], outline=(160, 170, 185), width=3)
font_big = ImageFont.truetype(font_path, 72)
font_sub = ImageFont.truetype(font_path, 28)
draw.text((280, 175), "波导", fill=(20, 35, 65), font=font_big)
draw.text((150, 310), "（纯图像扫描页示意图：不含内嵌文字层）", fill=(90, 100, 115), font=font_sub)
img.save(out_path, format="PNG")
`;
  execFileSync('python3', ['-c', pyCode, outPath, fontPath], { stdio: 'inherit' });
}

async function createPdfWithPages(fontBytes, pageBuilders) {
  const pdfDoc = await PDFDocument.create();
  pdfDoc.registerFontkit(fontkit);
  const cjkFont = await pdfDoc.embedFont(fontBytes, { subset: true });

  for (const build of pageBuilders) {
    const page = pdfDoc.addPage([595.28, 841.89]); // A4
    await build(pdfDoc, page, cjkFont);
  }

  return pdfDoc.save();
}

async function generateAcceptanceFixtures(fontPath, fontBytes) {
  mkdirSync(basicDir, { recursive: true });
  mkdirSync(extraDir, { recursive: true });
  mkdirSync(modifiedDir, { recursive: true });

  const scanPngPath = resolve(fixturesDir, 'scanned-waveguide.png');
  generateScannedWaveguidePng(scanPngPath, fontPath);
  const scanPngBytes = readFileSync(scanPngPath);

  // 1. basic/A.pdf（严格按 03_TESTS.md 要求构造）
  // 第 1 页：“有限元法入门”
  // 第 2 页：“矩形波导的有限元法 FEM”（将“有限”和“元”分行！）
  // 第 3 页：仅嵌入一张含“波导”的图片（无文字层）
  const pdfA = await createPdfWithPages(fontBytes, [
    async (_doc, page, font) => {
      page.drawText('有限元法入门', {
        x: 64,
        y: 740,
        size: 24,
        font,
        color: rgb(0.08, 0.12, 0.2),
      });
      page.drawText('第一章 变分原理与离散化基础', {
        x: 64,
        y: 690,
        size: 14,
        font,
        color: rgb(0.25, 0.3, 0.38),
      });
    },
    async (_doc, page, font) => {
      // 刻意将“有限”和“元”分在两行，验证跨行中文拼接与完整高亮
      page.drawText('矩形波导的有限', {
        x: 64,
        y: 740,
        size: 22,
        font,
        color: rgb(0.08, 0.12, 0.2),
      });
      page.drawText('元法 FEM', {
        x: 64,
        y: 706,
        size: 22,
        font,
        color: rgb(0.08, 0.12, 0.2),
      });
      page.drawText('刚度矩阵 K 与质量矩阵 M 推导见本页公式区域。', {
        x: 64,
        y: 650,
        size: 14,
        font,
        color: rgb(0.25, 0.3, 0.38),
      });
    },
    async (doc, page) => {
      const pngImage = await doc.embedPng(scanPngBytes);
      const dims = pngImage.scale(0.6);
      page.drawImage(pngImage, {
        x: (595.28 - dims.width) / 2,
        y: 440,
        width: dims.width,
        height: dims.height,
      });
    },
  ]);
  writeFileSync(resolve(basicDir, 'A.pdf'), pdfA);

  // 2. basic/B.pdf
  // 第 1 页：“波导边界条件”
  // 第 2 页：“有限元法 FEM”
  const pdfB = await createPdfWithPages(fontBytes, [
    async (_doc, page, font) => {
      page.drawText('波导边界条件', {
        x: 64,
        y: 740,
        size: 24,
        font,
        color: rgb(0.08, 0.12, 0.2),
      });
      page.drawText('理想电壁 PEC 与理想磁壁 PMC 条件说明。', {
        x: 64,
        y: 690,
        size: 14,
        font,
        color: rgb(0.25, 0.3, 0.38),
      });
    },
    async (_doc, page, font) => {
      page.drawText('有限元法 FEM', {
        x: 64,
        y: 740,
        size: 24,
        font,
        color: rgb(0.08, 0.12, 0.2),
      });
      page.drawText('数值离散收敛性分析与网格划分要点。', {
        x: 64,
        y: 690,
        size: 14,
        font,
        color: rgb(0.25, 0.3, 0.38),
      });
    },
  ]);
  writeFileSync(resolve(basicDir, 'B.pdf'), pdfB);

  // 3. extra/corrupted.pdf（损坏文件）
  writeFileSync(
    resolve(extraDir, 'corrupted.pdf'),
    Buffer.from('%PDF-1.7\nCORRUPTED_BINARY_STREAM_INVALID_XREF_0000\n', 'utf-8'),
  );

  // 4. extra/A.pdf（另一个目录下的同名异内容 A.pdf，用于验证不串页）
  const pdfDupA = await createPdfWithPages(fontBytes, [
    async (_doc, page, font) => {
      page.drawText('麦克斯韦方程组与电磁场基础', {
        x: 64,
        y: 740,
        size: 22,
        font,
        color: rgb(0.08, 0.12, 0.2),
      });
      page.drawText('这是另一目录中的同名异内容文件 A.pdf 第 1 页。', {
        x: 64,
        y: 690,
        size: 14,
        font,
        color: rgb(0.25, 0.3, 0.38),
      });
    },
    async (_doc, page, font) => {
      page.drawText('传输线阻抗匹配 Smith 圆图', {
        x: 64,
        y: 740,
        size: 22,
        font,
        color: rgb(0.08, 0.12, 0.2),
      });
      page.drawText('反射系数与驻波比计算例题。', {
        x: 64,
        y: 690,
        size: 14,
        font,
        color: rgb(0.25, 0.3, 0.38),
      });
    },
  ]);
  writeFileSync(resolve(extraDir, 'A.pdf'), pdfDupA);

  // 5. modified/A.pdf（用于验证文件修改后不沿用旧位置）
  const pdfModA = await createPdfWithPages(fontBytes, [
    async (_doc, page, font) => {
      page.drawText('全新修订版：天线阵方向图综合', {
        x: 64,
        y: 740,
        size: 22,
        font,
        color: rgb(0.08, 0.12, 0.2),
      });
    },
    async (_doc, page, font) => {
      page.drawText('无线信道衰落特性与分集增益', {
        x: 64,
        y: 740,
        size: 22,
        font,
        color: rgb(0.08, 0.12, 0.2),
      });
    },
  ]);
  writeFileSync(resolve(modifiedDir, 'A.pdf'), pdfModA);

  console.log('已生成验收测试夹具：');
  console.log(' - test-fixtures/basic/A.pdf (3页，含跨行中文与第3页纯图扫描页)');
  console.log(' - test-fixtures/basic/B.pdf (2页)');
  console.log(' - test-fixtures/extra/corrupted.pdf (损坏文件)');
  console.log(' - test-fixtures/extra/A.pdf (同名异内容 A.pdf)');
  console.log(' - test-fixtures/modified/A.pdf (修订版 A.pdf)');
}

async function generateStressFixtures(fontBytes) {
  mkdirSync(stressDir, { recursive: true });
  const topics = [
    '正交频分复用 OFDM 循环前缀与子载波正交性',
    '多输入多输出 MIMO 信道容量与奇异值分解 SVD',
    '矩形波导模式截止频率与有限元法 FEM 矩阵推导',
    '瑞利衰落信道多普勒频移与相干时间计算',
    '低密度奇偶校验码 LDPC 与极化码 Polar 译码原理',
  ];

  // 生成 20 份 × 50 页 = 1000 页压力测试 PDF
  for (let fileIdx = 1; fileIdx <= 20; fileIdx += 1) {
    const builders = [];
    for (let pageIdx = 1; pageIdx <= 50; pageIdx += 1) {
      const topic = topics[(fileIdx + pageIdx) % topics.length];
      builders.push(async (_doc, page, font) => {
        page.drawText(`课程讲义第 ${fileIdx} 章 - 第 ${pageIdx} 页`, {
          x: 56,
          y: 760,
          size: 16,
          font,
        });
        page.drawText(`核心主题：${topic}`, {
          x: 56,
          y: 720,
          size: 13,
          font,
        });
        page.drawText(
          `要点摘要：本页编号 D${fileIdx}-P${pageIdx}，包含信噪比 SNR、误码率 BER 与频谱效率推导。`,
          {
            x: 56,
            y: 684,
            size: 12,
            font,
          },
        );
      });
    }
    const bytes = await createPdfWithPages(fontBytes, builders);
    const filename = `stress_${String(fileIdx).padStart(2, '0')}.pdf`;
    writeFileSync(resolve(stressDir, filename), bytes);
  }
  console.log(
    '已生成压力测试夹具：test-fixtures/stress/stress_01.pdf ~ stress_20.pdf（20 份共 1000 页）',
  );
}

async function main() {
  const fontPath = findCjkFontPath();
  const fontBytes = readFileSync(fontPath);
  await generateAcceptanceFixtures(fontPath, fontBytes);
  if (process.argv.includes('--stress')) {
    await generateStressFixtures(fontBytes);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
