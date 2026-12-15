const { app, BrowserWindow, ipcMain, dialog, net, session } = require('electron');
const path = require('path');

// 自动化测试用：M3U_HEADLESS=1 时不开窗口、不启用 GPU
const HEADLESS = process.env.M3U_HEADLESS === '1';
if (HEADLESS) {
  app.disableHardwareAcceleration();
  app.commandLine.appendSwitch('disable-gpu');
  app.commandLine.appendSwitch('no-sandbox');
}

let mainWindow;

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1100,
    height: 700,
    minWidth: 640,
    minHeight: 480,
    show: !HEADLESS,
    // 自绘标题栏：隐藏系统标题栏，把窗口按钮叠进顶栏，避免 Windows 默认白边框割裂暗色 UI。
    // titleBarOverlay 让系统按钮可点击且保留贴边/最大化等原生行为。
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      color: '#13151a',
      symbolColor: '#99a1af',
      height: 44          // 与 index.html 的 .topbar 高度一致
    },
    backgroundColor: '#0a0b0e',   // 抑制启动白屏闪烁
    icon: path.join(__dirname, 'build', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: true,
      contextIsolation: false,
      // 播放器只加载本地 index.html，媒体来自任意第三方源：
      // 关掉同源/混合内容限制，否则大量 http 源和缺 CORS 头的源都放不了
      webSecurity: false,
      allowRunningInsecureContent: true
    }
  });

  // 隐藏菜单栏
  mainWindow.setMenu(null);

  // 部分源（如 iptv.lrj.qzz.io）按 User-Agent 嗅探，只给浏览器 UA 返回真实流地址
  // Electron 默认 UA 会被拒绝（返回空 JSON），这里伪装成标准 Chrome
  mainWindow.webContents.setUserAgent(
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
  );

  mainWindow.loadFile('index.html');

  // 渲染进程日志转发到终端（调试用）
  mainWindow.webContents.on('console-message', (...args) => {
    const e = args[0];
    if (e && typeof e === 'object' && 'message' in e) {
      if (e.level >= 2) console.log('[renderer]', e.message);
    } else {
      const level = args[1];
      if (level >= 2) console.log('[renderer]', args[2]);
    }
  });
//   mainWindow.webContents.openDevTools();
}

app.whenReady().then(() => {
  // 大量 IPTV 源用的是自签证书或证书域名不匹配，Chromium 会直接拒连（net_error -200），
  // 表现就是「播一秒就断」。本地播放器按信任处理。
  try {
    session.defaultSession.setCertificateVerifyProc((request, callback) => callback(0));
  } catch (e) {
    console.warn('设置证书校验回调失败:', e && e.message);
  }

  createWindow();

  app.on('activate', function () {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });

  setupAutoUpdater();
});

app.on('window-all-closed', function () {
  if (process.platform !== 'darwin') app.quit();
});

// 窗口控制事件
ipcMain.on('minimize-window', () => {
  mainWindow.minimize();
});

ipcMain.on('maximize-window', () => {
  if (mainWindow.isMaximized()) {
    mainWindow.restore();
  } else {
    mainWindow.maximize();
  }
});

ipcMain.on('close-window', () => {
  mainWindow.close();
});

// ============ 本地 M3U 文件选择 ============
ipcMain.handle('dialog:open-m3u', async () => {
  const res = await dialog.showOpenDialog(mainWindow, {
    title: '选择 M3U 播放列表',
    properties: ['openFile', 'multiSelections'],
    filters: [
      { name: 'M3U 播放列表', extensions: ['m3u', 'm3u8', 'txt'] },
      { name: '所有文件', extensions: ['*'] }
    ]
  });
  if (res.canceled) return [];
  return res.filePaths || [];
});

// ============ 线路连通性探测 ============
// 用 Electron 的 net 模块（与播放器同一套网络栈），结果更接近真实可播性。
// 只取前 4KB 就断开：既够看清是不是 m3u8 清单，又不会为一条探测把视频拖下来。
const PROBE_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const PROBE_BYTES = 4096;

function probeUrl(url, timeout) {
  return new Promise((resolve) => {
    let settled = false;
    let req = null;
    let timer = null;
    let finalUrl = url;
    const chunks = [];
    let size = 0;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { if (req) req.abort(); } catch (e) {}
      resolve(result);
    };

    const build = (extra) => {
      let head = '';
      try { head = Buffer.concat(chunks).slice(0, PROBE_BYTES).toString('utf8'); } catch (e) {}
      return Object.assign({ finalUrl, head }, extra);
    };

    try {
      req = net.request({ method: 'GET', url, redirect: 'follow' });
    } catch (e) {
      return finish({ ok: false, reason: 'bad-url', finalUrl });
    }

    timer = setTimeout(() => finish({ ok: false, reason: 'timeout', finalUrl }), timeout);

    req.on('redirect', (status, method, redirectUrl) => { finalUrl = redirectUrl; });

    try {
      req.setHeader('Range', 'bytes=0-' + (PROBE_BYTES - 1));
      req.setHeader('User-Agent', PROBE_UA);
    } catch (e) {}

    req.on('response', (res) => {
      const status = res.statusCode || 0;
      const type = String(res.headers['content-type'] || '');
      const ok = status >= 200 && status < 400;

      res.on('data', (chunk) => {
        if (size < PROBE_BYTES) {
          chunks.push(chunk);
          size += chunk.length;
        }
        if (size >= PROBE_BYTES) finish(build({ ok, status, type }));
      });
      res.on('end', () => finish(build({ ok, status, type })));
      res.on('error', () => finish(build({ ok: false, status, type, reason: 'stream' })));
    });
    req.on('error', (err) => finish({ ok: false, reason: (err && err.message) || 'error', finalUrl }));

    req.end();
  });
}

ipcMain.handle('probe:url', async (_e, url, timeout) => probeUrl(url, timeout || 4500));

// ============ FLV 短连接拼接代理 ============
// 把上游 2~3 秒就断的短连接拼成一条连续本地流，消除「播一下断一下」。
const flvProxy = require('./flv-proxy');
flvProxy.register(ipcMain);

// ============ 自动更新（GitHub Releases） ============
const { autoUpdater } = require('electron-updater');

// 配置文件路径（userData 目录，打包安装后可写）
ipcMain.on('config:path', (e) => {
  e.returnValue = path.join(app.getPath('userData'), 'm3u-config.json');
});

function sendUpdaterEvent(type, data = {}) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('updater:event', { type, ...data });
  }
}

function setupAutoUpdater() {
  autoUpdater.logger = console;
  autoUpdater.autoDownload = true; // 发现新版本后自动后台下载
  autoUpdater.autoInstallOnAppQuit = true; // 下载完成后退出应用时自动安装

  autoUpdater.on('checking-for-update', () => sendUpdaterEvent('checking'));
  autoUpdater.on('update-available', (info) => sendUpdaterEvent('available', { version: info.version }));
  autoUpdater.on('update-not-available', (info) => sendUpdaterEvent('not-available', { version: info.version }));
  autoUpdater.on('download-progress', (progress) => sendUpdaterEvent('progress', {
    percent: progress.percent,
    transferred: progress.transferred,
    total: progress.total
  }));
  autoUpdater.on('update-downloaded', (info) => sendUpdaterEvent('downloaded', { version: info.version }));
  autoUpdater.on('error', (err) => sendUpdaterEvent('error', { message: err ? (err.message || String(err)) : '未知错误' }));
}

ipcMain.handle('update:get-app-version', () => app.getVersion());

ipcMain.handle('update:check', async () => {
  // 开发模式下没有 app-update.yml，electron-updater 无法工作
  if (!app.isPackaged) {
    const err = new Error('开发模式下不支持检查更新，请使用打包安装版测试');
    sendUpdaterEvent('error', { message: err.message });
    throw err;
  }
  try {
    const result = await autoUpdater.checkForUpdatesAndNotify();
    const updateInfo = result && result.updateInfo ? result.updateInfo : null;
    return { ok: true, currentVersion: app.getVersion(), latestVersion: updateInfo ? updateInfo.version : null };
  } catch (err) {
    sendUpdaterEvent('error', { message: err ? (err.message || String(err)) : '未知错误' });
    throw err;
  }
});

ipcMain.on('update:install', () => {
  autoUpdater.quitAndInstall(false, true);
});
