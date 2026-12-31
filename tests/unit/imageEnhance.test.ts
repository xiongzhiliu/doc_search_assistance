import { describe, expect, it } from 'vitest';
import {
  applyDeblurUnsharpMask,
  applyIlluminationAndContrast,
  detectDocumentQuad,
  enhanceRgbaBuffer,
  estimateSkewAngleDeg,
  solveHomography,
  warpPerspectiveQuad,
  type RgbaImageBuffer,
} from '../../src/core/imageEnhance';

function createSolidBuffer(
  width: number,
  height: number,
  r: number,
  g: number,
  b: number,
): RgbaImageBuffer {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    const o = i * 4;
    data[o] = r;
    data[o + 1] = g;
    data[o + 2] = b;
    data[o + 3] = 255;
  }
  return { data, width, height };
}

function setPixel(buf: RgbaImageBuffer, x: number, y: number, v: number): void {
  if (x < 0 || y < 0 || x >= buf.width || y >= buf.height) {
    return;
  }
  const o = (y * buf.width + x) * 4;
  buf.data[o] = v;
  buf.data[o + 1] = v;
  buf.data[o + 2] = v;
  buf.data[o + 3] = 255;
}

describe('离线画质增强引擎（畸变纠正、倾角纠偏、去阴影与去模糊锐化）', () => {
  it('能准确求解单应性矩阵并检测暗背景上的梯形白纸文档四角进行透视拉正', () => {
    const H = solveHomography(
      [
        { x: 0, y: 0 },
        { x: 100, y: 0 },
        { x: 100, y: 100 },
        { x: 0, y: 100 },
      ],
      [
        { x: 20, y: 15 },
        { x: 100, y: 15 },
        { x: 115, y: 110 },
        { x: 5, y: 110 },
      ],
    );
    expect(H).not.toBeNull();
    expect(H?.length).toBe(9);

    // 构造 160x160 暗桌面 + 中央亮白梯形纸张
    const buf = createSolidBuffer(160, 160, 28, 30, 34);
    for (let y = 20; y <= 140; y += 1) {
      const t = (y - 20) / 120;
      const xLeft = Math.round(36 - t * 20);
      const xRight = Math.round(124 + t * 20);
      for (let x = xLeft; x <= xRight; x += 1) {
        setPixel(buf, x, y, 240);
      }
    }

    const quad = detectDocumentQuad(buf);
    expect(quad).not.toBeNull();
    if (quad) {
      const warped = warpPerspectiveQuad(buf, quad);
      expect(warped).not.toBeNull();
      expect(warped!.width).toBeGreaterThanOrEqual(80);
      expect(warped!.height).toBeGreaterThanOrEqual(100);
    }

    // 满幅均匀白底不应误触发裁剪
    const fullWhite = createSolidBuffer(160, 160, 245, 245, 245);
    expect(detectDocumentQuad(fullWhite)).toBeNull();
  });

  it('能检测倾斜文字行角度并进行去模糊锐化与自适应光照去阴影', () => {
    // 1. 构造约 +4° 倾斜的多行黑色文字条纹
    const tilted = createSolidBuffer(180, 180, 245, 245, 245);
    const rad = (4 * Math.PI) / 180;
    for (let row = 24; row <= 156; row += 16) {
      for (let x = 20; x <= 160; x += 1) {
        const y = Math.round(row + (x - 90) * Math.tan(rad));
        setPixel(tilted, x, y, 20);
        setPixel(tilted, x, y + 1, 20);
      }
    }
    const skew = estimateSkewAngleDeg(tilted);
    expect(Math.abs(skew)).toBeGreaterThanOrEqual(2.5);
    expect(Math.abs(skew)).toBeLessThanOrEqual(6.0);

    // 2. 测试去模糊锐化提升模糊边缘梯度
    const blurry = createSolidBuffer(80, 80, 220, 220, 220);
    for (let y = 30; y <= 50; y += 1) {
      for (let x = 20; x <= 60; x += 1) {
        const dist = Math.abs(y - 40);
        const val = dist === 0 ? 90 : dist === 1 ? 130 : dist === 2 ? 175 : 220;
        setPixel(blurry, x, y, val);
      }
    }
    const centerBefore = blurry.data[(40 * 80 + 40) * 4] ?? 255;
    applyDeblurUnsharpMask(blurry, 'strong-deblur');
    const centerAfter = blurry.data[(40 * 80 + 40) * 4] ?? 255;
    expect(centerAfter).toBeLessThan(centerBefore);

    // 3. 测试深底黑板不误漂白
    const blackboard = createSolidBuffer(100, 100, 32, 48, 38);
    for (let x = 20; x < 80; x += 1) {
      setPixel(blackboard, x, 50, 220);
    }
    const { isDarkBackground } = applyIlluminationAndContrast(blackboard, 'natural');
    expect(isDarkBackground).toBe(true);
    // 背景仍保持深色，前景粉笔字依然明亮
    expect(blackboard.data[(10 * 100 + 10) * 4] ?? 255).toBeLessThan(90);
    expect(blackboard.data[(50 * 100 + 50) * 4] ?? 0).toBeGreaterThan(200);

    // 4. 完整流水线运行稳定
    const result = enhanceRgbaBuffer(tilted, {
      perspectiveAndDeskew: true,
      deblur: true,
      illuminationAndContrast: true,
      preset: 'scan-white',
    });
    expect(result.stats.appliedDeblur).toBe(true);
    expect(result.stats.appliedIllumination).toBe(true);
    expect(Math.abs(result.stats.deskewAngleDeg)).toBeGreaterThanOrEqual(2.0);
  });
});
