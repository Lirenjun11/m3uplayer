// 临时诊断：用与 main.js 一致的网络配置播放指定频道，逐秒记录 video 事件与线路失效来源
// 用法: electron test-play.js "频道名" [秒数]
const { app, BrowserWindow, ipcMain, session, net } = require('electron');
const path = require('path');

const TARGET = process.argv[2] || 'CCTV5体育';
const SECONDS = Number(process.argv[3] || 20);
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

app.disableHardwareAcceleration();
app.commandLine.appendSwitch('disable-gpu');
app.commandLine.appendSwitch('no-sandbox');

// 复制 main.js 的探测实现，保证 playByContentType 行为一致
function probeUrl(url, timeout) {
  return new Promise((resolve) => {
    let settled = false, req = null, timer = null, finalUrl = url, size = 0;
    const chunks = [];
    const finish = (r) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { if (req) req.abort(); } catch (e) {}
      resolve(r);
    };
    try { req = net.request({ method: 'GET', url, redirect: 'follow' }); }
    catch (e) { return finish({ ok: false, reason: 'bad-url', finalUrl }); }
    timer = setTimeout(() => finish({ ok: false, reason: 'timeout', finalUrl }), timeout);
    req.on('redirect', (_s, _m, u) => { finalUrl = u; });
    try {
      req.setHeader('Range', 'bytes=0-4095');
      req.setHeader('User-Agent', UA);
    } catch (e) {}
    req.on('response', (res) => {
      const status = res.statusCode || 0;
      const type = String(res.headers['content-type'] || '');
      const ok = status >= 200 && status < 400;
      res.on('data', (c) => {
        if (size < 4096) { chunks.push(c); size += c.length; }
        if (size >= 4096) finish({ ok, status, type, finalUrl, head: Buffer.concat(chunks).toString('utf8') });
      });
      res.on('end', () => finish({ ok, status, type, finalUrl, head: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', () => finish({ ok: false, status, type, finalUrl, head: '' }));
    });
    req.on('error', (e) => finish({ ok: false, reason: (e && e.message) || 'error', finalUrl }));
    req.end();
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

app.whenReady().then(async () => {
  app.setPath('userData', path.join(app.getPath('appData'), 'm3uplayer'));
  try { session.defaultSession.setCertificateVerifyProc((_r, cb) => cb(0)); } catch (e) {}
  ipcMain.on('config:path', (e) => {
    e.returnValue = path.join(app.getPath('userData'), 'm3u-config.json');
  });
  ipcMain.handle('update:get-app-version', () => app.getVersion());
  ipcMain.handle('probe:url', async (_e, url, timeout) => probeUrl(url, timeout || 4500));
  require('./flv-proxy').register(ipcMain);

  const win = new BrowserWindow({
    width: 1100, height: 700, show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: true,
      contextIsolation: false,
      webSecurity: false,
      allowRunningInsecureContent: true
    }
  });
  win.webContents.setUserAgent(UA);
  win.webContents.on('console-message', (...args) => {
    const e = args[0];
    if (e && typeof e === 'object' && 'message' in e) console.log('[page]', e.message);
    else console.log('[page]', args[2]);
  });
  win.webContents.on('preload-error', (_e, p, err) => console.log('[preload-error]', p, err.message));
  await win.loadFile('index.html');

  for (let i = 0; i < 60; i++) {
    await sleep(1000);
    const n = await win.webContents.executeJavaScript('typeof channels !== "undefined" ? channels.length : -1').catch(() => -1);
    if (n > 0) { console.log('>>> 频道加载完成:', n); break; }
    if (i === 59) { console.log('>>> 频道加载超时'); app.quit(); return; }
  }

  const idx = await win.webContents.executeJavaScript(
    `channels.findIndex(c => c.name.toLowerCase().includes(${JSON.stringify(TARGET.toLowerCase())}))`
  );
  if (idx < 0) {
    console.log('>>> 未找到频道:', TARGET);
    console.log('>>> 样例:', await win.webContents.executeJavaScript('channels.slice(0,15).map(c=>c.name).join(" | ")'));
    app.quit();
    return;
  }

  await win.webContents.executeJavaScript(`
    (() => {
      window.__diag = { events: [], fails: [] };
      const v = document.getElementById('my-video');
      const track = ['error','stalled','waiting','canplay','playing','ended','pause','abort','emptied','loadstart'];
      track.forEach(n => v.addEventListener(n, () => {
        window.__diag.events.push([
          n, +v.currentTime.toFixed(2), v.readyState,
          v.error ? v.error.code + ':' + v.error.message : ''
        ]);
      }));
      if (typeof window.onLineFailed === 'function') {
        const orig = window.onLineFailed;
        window.onLineFailed = function(c, l, g) {
          window.__diag.fails.push(['onLineFailed', c, l, g, document.getElementById('my-video').error ?
            document.getElementById('my-video').error.code + ':' + document.getElementById('my-video').error.message : '']);
          return orig.apply(this, arguments);
        };
      }
      // 捕获 flv.js 实例，记录 ERROR/LOADING_COMPLETE/MEDIA_INFO 的事件细节
      const origCreate = window.flvjs && window.flvjs.createPlayer;
      if (origCreate) {
        window.flvjs.createPlayer = function(cfg) {
          const p = origCreate.apply(this, arguments);
          window.__diag.player = p;
          p.on(window.flvjs.Events.ERROR, function(type, details, info) {
            window.__diag.events.push(['FLV_ERROR', type, details, JSON.stringify(info || {}).slice(0, 120)]);
          });
          p.on(window.flvjs.Events.LOADING_COMPLETE, function() {
            window.__diag.events.push(['FLV_LOADING_COMPLETE']);
          });
          p.on(window.flvjs.Events.MEDIA_INFO, function(info) {
            window.__diag.events.push(['FLV_MEDIA_INFO', JSON.stringify(info || {}).slice(0, 120)]);
          });
          return p;
        };
      }
      return typeof window.onLineFailed;
    })()
  `).then(r => console.log('>>> onLineFailed hook:', r));

  const info = await win.webContents.executeJavaScript(`
    (() => {
      const ch = channels[${idx}];
      playChannel(ch, ${idx});
      return JSON.stringify({ name: ch.name, lines: ch.lines.length, urls: ch.lines.slice(0,3).map(l => l.url) }, null, 1);
    })()
  `);
  console.log('>>> 目标:', info);

  for (let s = 1; s <= SECONDS; s++) {
    await sleep(1000);
    const st = await win.webContents.executeJavaScript(`
      (() => {
        const v = document.getElementById('my-video');
        return [
          v.currentTime.toFixed(1), v.readyState, v.paused ? 'P' : 'R',
          v.error ? v.error.code : '-', 'line' + (currentLineIdx + 1),
          'gen' + playGen, 'failed' + failedLines.size,
          document.getElementById('video-standby').classList.contains('hidden') ? 'video' : 'STANDBY',
          document.getElementById('video-loading').classList.contains('show') ? 'LOADING' : ''
        ].join(' ');
      })()
    `);
    console.log(String(s).padStart(2), st);
  }

  const diag = await win.webContents.executeJavaScript(`JSON.stringify(window.__diag)`);
  const d = JSON.parse(diag);
  console.log('>>> video 事件:', JSON.stringify(d.events));
  console.log('>>> 失效调用:', JSON.stringify(d.fails));
  app.quit();
});
