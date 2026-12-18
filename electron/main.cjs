'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { app, BrowserWindow, Menu, net, protocol, session } = require('electron');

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

/**
 * 绿色便携数据目录：
 * 若打包后的 exe 所在目录可写，则把 IndexedDB 与应用数据直接保存在同级 data/ 目录中，
 * 整个文件夹拷到 U 盘或考场电脑上也能完整携带已导入的 PDF 与多资料库。
 */
function configurePortableUserData() {
  if (!app.isPackaged) {
    return;
  }
  const exeDir = path.dirname(app.getPath('exe'));
  const portableDataDir = path.join(exeDir, 'data');
  try {
    fs.mkdirSync(portableDataDir, { recursive: true });
    const probe = path.join(portableDataDir, '.write-test');
    fs.writeFileSync(probe, 'ok');
    fs.unlinkSync(probe);
    app.setPath('userData', portableDataDir);
  } catch {
    // 若安装目录只读（如 Program Files），回退到系统默认 AppData 目录
  }
}

configurePortableUserData();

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
