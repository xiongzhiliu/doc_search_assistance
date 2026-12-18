#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="${SCRIPT_DIR}/app"
if [ ! -f "${APP_DIR}/index.html" ] && [ -f "${SCRIPT_DIR}/dist/index.html" ]; then
  APP_DIR="${SCRIPT_DIR}/dist"
fi

PORT="${1:-18923}"
URL="http://127.0.0.1:${PORT}/"

echo "=========================================================="
echo "  中文离线 PDF 检索工具 · 本地服务启动中"
echo "  监听地址：${URL}（仅限本机回环 127.0.0.1）"
echo "  按 Ctrl+C 停止服务"
echo "=========================================================="

if command -v python3 >/dev/null 2>&1; then
  (sleep 1 && (command -v xdg-open >/dev/null 2>&1 && xdg-open "${URL}" || command -v open >/dev/null 2>&1 && open "${URL}" || true)) &
  exec python3 -m http.server "${PORT}" --bind 127.0.0.1 --directory "${APP_DIR}"
elif command -v node >/dev/null 2>&1; then
  exec node -e "
    const http = require('node:http');
    const fs = require('node:fs');
    const path = require('node:path');
    const root = path.resolve(process.argv[1]);
    const port = Number(process.argv[2]);
    const mime = { '.html':'text/html; charset=utf-8', '.js':'application/javascript; charset=utf-8', '.mjs':'application/javascript; charset=utf-8', '.css':'text/css; charset=utf-8', '.bcmap':'application/octet-stream', '.pfb':'application/octet-stream', '.wasm':'application/wasm', '.svg':'image/svg+xml', '.png':'image/png', '.json':'application/json' };
    http.createServer((req, res) => {
      const clean = decodeURIComponent((req.url || '/').split('?')[0]).replace(/^\\/+/, '') || 'index.html';
      const target = path.resolve(root, clean);
      if (!target.startsWith(root) || !fs.existsSync(target) || fs.statSync(target).isDirectory()) { res.writeHead(404); res.end('Not Found'); return; }
      res.writeHead(200, { 'Content-Type': mime[path.extname(target).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
      fs.createReadStream(target).pipe(res);
    }).listen(port, '127.0.0.1', () => console.log('Listening on http://127.0.0.1:' + port + '/'));
  " "${APP_DIR}" "${PORT}"
else
  echo "[错误] 未检测到 python3 或 node。Windows 用户请直接双击 启动离线检索.bat。" >&2
  exit 1
fi
