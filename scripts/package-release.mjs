import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(resolve(rootDir, 'package.json'), 'utf-8'));
const version = pkg.version || '2.0.0';
const distDir = resolve(rootDir, 'dist');
const releaseRoot = resolve(rootDir, 'release');
const bundleName = `pdf-exam-search-offline-v${version}`;
const stagingDir = resolve(releaseRoot, bundleName);
const zipPath = resolve(releaseRoot, `${bundleName}.zip`);

if (!existsSync(resolve(distDir, 'index.html'))) {
  console.error('未找到 dist/index.html，请先执行 npm run build。');
  process.exit(1);
}

rmSync(stagingDir, { recursive: true, force: true });
rmSync(zipPath, { force: true });

mkdirSync(resolve(stagingDir, 'app'), { recursive: true });
mkdirSync(resolve(stagingDir, 'launcher'), { recursive: true });

// 1. 拷贝已构建的 100% 离线前端与本地 PDF.js 资源
cpSync(distDir, resolve(stagingDir, 'app'), { recursive: true });

// 2. 拷贝本地启动器（仅监听 127.0.0.1，Windows 零依赖）
copyFileSync(
  resolve(rootDir, 'launcher/启动离线检索.bat'),
  resolve(stagingDir, '启动离线检索.bat'),
);
copyFileSync(resolve(rootDir, 'launcher/server.ps1'), resolve(stagingDir, 'launcher/server.ps1'));
copyFileSync(resolve(rootDir, 'launcher/start.sh'), resolve(stagingDir, 'start.sh'));
try {
  chmodSync(resolve(stagingDir, 'start.sh'), 0o755);
} catch {
  // Windows 文件系统忽略 chmod
}

// 3. 拷贝中文快速入门与第三方许可清单
for (const docFile of ['QUICKSTART_CN.md', 'THIRD_PARTY_LICENSES.md', 'README.md']) {
  const src = resolve(rootDir, docFile);
  if (existsSync(src)) {
    copyFileSync(src, resolve(stagingDir, docFile));
  }
}

// 4. 打包为标准 UTF-8 发行 ZIP（自动兼容 python3 / python / PowerShell）
const pyZip = `
import os, sys, zipfile
src_dir, out_zip, root_name = sys.argv[1], sys.argv[2], sys.argv[3]
with zipfile.ZipFile(out_zip, 'w', compression=zipfile.ZIP_DEFLATED, compresslevel=6) as zf:
    for dirpath, _, filenames in os.walk(src_dir):
        for fn in sorted(filenames):
            full = os.path.join(dirpath, fn)
            rel = os.path.relpath(full, src_dir).replace(os.sep, '/')
            zf.write(full, f"{root_name}/{rel}")
print(f"ZIP created: {out_zip} ({os.path.getsize(out_zip) / 1024 / 1024:.2f} MB)")
`;

let zipped = false;
for (const pyBin of ['python3', 'python']) {
  try {
    execFileSync(pyBin, ['-c', pyZip, stagingDir, zipPath, bundleName], { stdio: 'inherit' });
    zipped = true;
    break;
  } catch {
    // 尝试下一个 Python 可执行名
  }
}

if (!zipped) {
  execFileSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-Command',
      `Compress-Archive -Path '${stagingDir}' -DestinationPath '${zipPath}' -Force`,
    ],
    { stdio: 'inherit' },
  );
  console.log(`ZIP created via PowerShell: ${zipPath}`);
}
