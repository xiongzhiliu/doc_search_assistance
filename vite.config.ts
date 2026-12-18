import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';

const rootDir = dirname(fileURLToPath(import.meta.url));

/**
 * 将 pdfjs-dist 与 tesseract.js 本地离线 OCR 资源（Worker、WASM、中英文模型）
 * 完整复制到 public/vendor/，确保开发与构建产物 100% 离线运行，零外部 CDN 请求。
 */
function copyOfflineVendorAssetsPlugin(): Plugin {
  const pdfjsDir = resolve(rootDir, 'node_modules/pdfjs-dist');
  const publicPdfDir = resolve(rootDir, 'public/vendor/pdfjs');

  const tessWorkerSrc = resolve(rootDir, 'node_modules/tesseract.js/dist/worker.min.js');
  const tessCoreDir = resolve(rootDir, 'node_modules/tesseract.js-core');
  const chiSimSrc = resolve(
    rootDir,
    'node_modules/@tesseract.js-data/chi_sim/4.0.0/chi_sim.traineddata.gz',
  );
  const engSrc = resolve(rootDir, 'node_modules/@tesseract.js-data/eng/4.0.0/eng.traineddata.gz');
  const publicOcrDir = resolve(rootDir, 'public/vendor/ocr');

  const syncAssets = (): void => {
    const workerSrc = resolve(pdfjsDir, 'build/pdf.worker.min.mjs');
    const cmapsSrc = resolve(pdfjsDir, 'cmaps');
    const fontsSrc = resolve(pdfjsDir, 'standard_fonts');

    if (existsSync(workerSrc)) {
      mkdirSync(publicPdfDir, { recursive: true });
      copyFileSync(workerSrc, resolve(publicPdfDir, 'pdf.worker.min.mjs'));
      cpSync(cmapsSrc, resolve(publicPdfDir, 'cmaps'), { recursive: true, force: true });
      cpSync(fontsSrc, resolve(publicPdfDir, 'standard_fonts'), { recursive: true, force: true });
    }

    if (existsSync(tessWorkerSrc) && existsSync(tessCoreDir)) {
      const coreOutDir = resolve(publicOcrDir, 'core');
      const langOutDir = resolve(publicOcrDir, 'lang');
      mkdirSync(coreOutDir, { recursive: true });
      mkdirSync(langOutDir, { recursive: true });

      copyFileSync(tessWorkerSrc, resolve(publicOcrDir, 'worker.min.js'));
      for (const fn of readdirSync(tessCoreDir)) {
        if (/^tesseract-core.*\.(?:js|wasm)$/i.test(fn)) {
          copyFileSync(resolve(tessCoreDir, fn), resolve(coreOutDir, fn));
        }
      }
      if (existsSync(chiSimSrc)) {
        copyFileSync(chiSimSrc, resolve(langOutDir, 'chi_sim.traineddata.gz'));
      }
      if (existsSync(engSrc)) {
        copyFileSync(engSrc, resolve(langOutDir, 'eng.traineddata.gz'));
      }
    }
  };

  return {
    name: 'copy-offline-vendor-assets',
    buildStart() {
      syncAssets();
    },
    configureServer() {
      syncAssets();
    },
  };
}

export default defineConfig({
  base: './',
  plugins: [copyOfflineVendorAssetsPlugin()],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'es2022',
    sourcemap: false,
    rollupOptions: {
      output: {
        manualChunks: {
          pdfjs: ['pdfjs-dist'],
        },
      },
    },
  },
  server: {
    host: '127.0.0.1',
    port: 18923,
    strictPort: false,
  },
  preview: {
    host: '127.0.0.1',
    port: 18923,
    strictPort: false,
  },
});
