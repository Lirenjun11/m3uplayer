// 临时冒烟测试：注入假频道数据，验证侧栏视图/分组下拉/收藏/台标回退
const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('path');
const fs = require('fs');

const CFG = path.join(app.getPath('temp'), 'm3uplayer-smoke-config.json');
try { fs.unlinkSync(CFG); } catch (e) {}

const results = [];
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('disable-gpu');
app.commandLine.appendSwitch('no-sandbox');

setTimeout(() => {
  console.log('===== TIMEOUT =====');
  results.forEach(r => console.log(r));
  app.exit(2);
}, 30000);
function check(name, ok, extra) {
  results.push(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`);
}

app.whenReady().then(async () => {
  ipcMain.on('config:path', (e) => {
    e.returnValue = path.join(app.getPath('temp'), 'm3uplayer-smoke-config.json');
  });
  ipcMain.handle('update:get-app-version', () => app.getVersion());

  const win = new BrowserWindow({
    width: 1100, height: 700, show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: true,
      contextIsolation: false
    }
  });

  const errors = [];
  win.webContents.on('console-message', (...args) => {
    const e = args[0];
    if (e && typeof e === 'object' && 'message' in e) {
      if (e.level >= 2) errors.push(e.message);
    } else if (args[1] >= 2) {
      errors.push(args[2]);
    }
  });
  win.webContents.on('preload-error', (e, p, err) => errors.push('preload: ' + err.message));

  await win.loadFile('index.html');
  await new Promise(r => setTimeout(r, 800));
  console.log('>>> page loaded');

  const js = (code) => win.webContents.executeJavaScript(code).catch(e => {
    console.log('[eval-err]', e.message);
    return null;
  });

  // 注入假数据并让在途请求失效
  await js(`
    m3uFetchSeq = 99999;
    applyChannels([
      { name:'CCTV-5 体育', attributes:{'tvg-logo':'http://127.0.0.1:9/none.png','group-title':'央视'}, lines:[
        { url:'http://a/1.m3u8', group:'央视', attrs:{} },
        { url:'http://b/2.m3u8', group:'央视', attrs:{} } ] },
      { name:'湖南卫视', attributes:{'group-title':'卫视'}, lines:[
        { url:'http://c/3.flv', group:'卫视', attrs:{} } ] },
      { name:'凤凰中文', attributes:{'group-title':'卫视'}, lines:[
        { url:'http://d/4.m3u8', group:'卫视', attrs:{} } ] }
    ]);
  `);
  await new Promise(r => setTimeout(r, 600));

  check('列表渲染 3 条', (await js(`document.querySelectorAll('.ch-item').length`)) === 3);
  check('分组菜单含 全部+2 组', (await js(`document.querySelectorAll('.gm-item').length`)) === 3);
  check('全部计数=3', (await js(`document.getElementById('tab-count-all').textContent`)) === '3');
  check('每条都有收藏按钮', (await js(`document.querySelectorAll('.ch-star').length`)) === 3);

  // 台标失败回退
  const logo = await js(`(() => {
    const box = document.querySelector('.ch-logo');
    return JSON.stringify({ text: box.textContent.trim(), bg: box.style.background, hasImg: !!box.querySelector('img') });
  })()`);
  check('台标失败回退为首字', /C5/.test(logo) && !/"hasImg":true/.test(logo), logo);

  // 收藏
  await js(`document.querySelector('.ch-star').click()`);
  await new Promise(r => setTimeout(r, 200));
  check('收藏后计数=1', (await js(`document.getElementById('tab-count-fav').textContent`)) === '1');
  check('收藏已落盘', (await js(`JSON.stringify((loadConfig().favorites||[]))`)).indexOf('CCTV-5 体育') > -1);

  // 切到收藏视图
  await js(`document.querySelector('[data-view="fav"]').click()`);
  await new Promise(r => setTimeout(r, 200));
  check('收藏视图只显示 1 条', (await js(`document.querySelectorAll('.ch-item').length`)) === 1);
  check('收藏视图隐藏分组下拉', (await js(`document.getElementById('group-wrap').style.display`)) === 'none');

  // 切回全部 + 选分组
  await js(`document.querySelector('[data-view="all"]').click()`);
  await new Promise(r => setTimeout(r, 100));
  await js(`document.getElementById('group-select').click()`);
  check('分组菜单可展开', (await js(`document.getElementById('group-menu').classList.contains('open')`)) === true);
  await js(`[...document.querySelectorAll('.gm-item')].find(el => el.dataset.cat === '卫视').click()`);
  await new Promise(r => setTimeout(r, 200));
  check('按分组过滤=2 条', (await js(`document.querySelectorAll('.ch-item').length`)) === 2);
  check('分组标签已更新', (await js(`document.getElementById('group-label').textContent`)) === '卫视');

  // 搜索防抖
  await js(`(() => { const i = document.getElementById('search-input'); i.value='湖南'; i.dispatchEvent(new Event('input')); })()`);
  await new Promise(r => setTimeout(r, 400));
  check('搜索过滤=1 条', (await js(`document.querySelectorAll('.ch-item').length`)) === 1);

  // 虚拟滚动 + 尺寸变化
  await js(`(() => { const i = document.getElementById('search-input'); i.value=''; i.dispatchEvent(new Event('input')); })()`);
  await new Promise(r => setTimeout(r, 300));
  check('清空搜索恢复 2 条', (await js(`document.querySelectorAll('.ch-item').length`)) === 2);

  // 播放代次：模拟旧回调不应改变状态
  const gen = await js(`(() => {
    playChannel(channels[0], 0);
    const g = playGen;
    const before = currentChannelIdx;
    playChannel(channels[2], 2);
    onLineFailed(0, 0, g);
    return JSON.stringify({ staleIgnored: currentChannelIdx === 2, failedMarked: failedLines.has('0:0'), before });
  })()`);
  check('过期线路回调被丢弃', /"staleIgnored":true/.test(gen) && /"failedMarked":false/.test(gen), gen);

  // ---- 本地 M3U 文件 ----
  const os = require('os');
  const dir = path.join(os.tmpdir(), 'm3uplayer-local-test');
  fs.mkdirSync(dir, { recursive: true });
  const utf8File = path.join(dir, 'local-utf8.m3u');
  const gbkFile = path.join(dir, 'local-gbk.txt');
  fs.writeFileSync(utf8File, [
    '#EXTM3U',
    '#EXTINF:-1 tvg-logo="http://127.0.0.1:9/x.png" group-title="央视",CCTV-1 综合',
    'http://127.0.0.1:9/1.m3u8',
    '#EXTINF:-1 group-title="卫视",湖南卫视',
    'http://127.0.0.1:9/2.m3u8'
  ].join('\n'), 'utf8');
  fs.writeFileSync(gbkFile, Buffer.from([0xD6, 0xD0, 0xCE, 0xC4]));

  check('本地路径识别(盘符)', (await js(`isLocalSource(${JSON.stringify(utf8File)})`)) === true);
  check('本地路径识别(file://)', (await js(`isLocalSource('file:///D:/a/b.m3u')`)) === true);
  check('远程源不误判', (await js(`isLocalSource('https://a.com/b.m3u')`)) === false);
  check('文件名提取', (await js(`baseName(${JSON.stringify(utf8File)})`)) === 'local-utf8.m3u');

  const gbkText = await js(`window.readTextFile(${JSON.stringify(gbkFile)})`);
  check('GBK 编码解码', gbkText === '中文', String(gbkText));

  // 真实场景：整份 UTF-8 列表里混进几个坏字节，不能因此整篇按 GBK 解成乱码
  const mixedFile = path.join(dir, 'mixed.m3u');
  fs.writeFileSync(mixedFile, Buffer.concat([
    Buffer.from('#EXTM3U\n#EXTINF:-1 group-title="央视",CCTV-1 综合\nhttp://a/1.m3u8\n', 'utf8'),
    Buffer.from([0xB4, 0xE0]),
    Buffer.from('\n#EXTINF:-1,湖南卫视\nhttp://a/2.m3u8\n', 'utf8')
  ]));
  const mixedText = await js(`window.readTextFile(${JSON.stringify(mixedFile)})`);
  check('UTF-8 混坏字节不乱码',
    mixedText.includes('CCTV-1 综合') && mixedText.includes('湖南卫视'),
    mixedText.replace(/\n/g, '|').slice(0, 70));

  check('粘连行 URL 被截断',
    (await js(`sanitizeUrl('http://a/b.mp4做你的雪莲.艾歌,https://c/d.mkv')`)) === 'http://a/b.mp4');
  check('合法中文路径不误伤',
    (await js(`sanitizeUrl('https://tv.youdu.fan:666/mtv/一条路.MP4')`)) === 'https://tv.youdu.fan:666/mtv/一条路.MP4');

  await js(`(async () => { m3uUrl = ${JSON.stringify(utf8File)}; await loadM3U({ force: true }); })()`);
  await new Promise(r => setTimeout(r, 500));
  const localState = await js(`JSON.stringify({ n: channels.length, names: channels.map(c => c.name), pill: document.getElementById('source-pill-text').textContent })`);
  check('本地文件载入 2 个频道', /"n":2/.test(localState), localState);
  check('本地文件名进顶栏', /本地 · local-utf8\.m3u/.test(localState), localState);

  // ---- 批量线路检测（stub 网络，只验证编排与判定逻辑） ----
  await js(`
    window.probeUrl = (url) => {
      if (url.indexOf('dead') >= 0) return Promise.resolve({ ok: false, reason: 'reset' });
      if (url.indexOf('missing.ts') >= 0) return Promise.resolve({ ok: false, status: 404 });
      if (url.indexOf('seg1.ts') >= 0) return Promise.resolve({ ok: true, status: 200, type: 'video/mp2t', head: 'G@' });
      if (url.indexOf('noseg') >= 0) return Promise.resolve({ ok: true, status: 200, type: 'application/x-mpegurl', head: '#EXTM3U\\n#EXTINF:5,\\nmissing.ts\\n', finalUrl: url });
      if (url.indexOf('manifest') >= 0) return Promise.resolve({ ok: true, status: 200, type: 'application/x-mpegurl', head: '#EXTM3U\\n#EXTINF:5,\\nseg1.ts\\n', finalUrl: url });
      if (url.indexOf('htmlpage') >= 0) return Promise.resolve({ ok: true, status: 200, type: 'text/html', head: '<html>' });
      return Promise.resolve({ ok: true, status: 200, type: 'video/mp4', head: 'ftypisom' });
    };
    applyChannels([
      { name:'直链可播A', attributes:{'group-title':'测试'}, lines:[{url:'http://ok/1.mp4',group:'测试',attrs:{}}] },
      { name:'死链B', attributes:{'group-title':'测试'}, lines:[{url:'http://dead/1.mp4',group:'测试',attrs:{}}] },
      { name:'清单分片都好C', attributes:{'group-title':'测试'}, lines:[{url:'http://manifest/x.m3u8',group:'测试',attrs:{}}] },
      { name:'清单好分片404的D', attributes:{'group-title':'测试'}, lines:[{url:'http://noseg/x.m3u8',group:'测试',attrs:{}}] },
      { name:'返回网页的E', attributes:{'group-title':'测试'}, lines:[{url:'http://htmlpage/x',group:'测试',attrs:{}}] }
    ]);
  `);
  await js(`startProbe()`);
  await new Promise(r => setTimeout(r, 400));

  const probeState = await js(`JSON.stringify({
    dead: failedLines.has('1:0'),
    manifestOk: !failedLines.has('2:0'),
    segDead: failedLines.has('3:0'),
    htmlDead: failedLines.has('4:0'),
    stat: document.getElementById('stat-failed').textContent
  })`);
  check('死链被标记', /"dead":true/.test(probeState), probeState);
  check('清单+分片都通判为可用', /"manifestOk":true/.test(probeState), probeState);
  check('清单200但分片404判为失效', /"segDead":true/.test(probeState), probeState);
  check('返回HTML判为失效', /"htmlDead":true/.test(probeState), probeState);
  check('失效统计=3', /"stat":"3"/.test(probeState), probeState);

  await js(`document.getElementById('only-alive-btn').click()`);
  await new Promise(r => setTimeout(r, 250));
  check('只看可用过滤到 2 条', (await js(`document.querySelectorAll('.ch-item').length`)) === 2);
  await js(`document.getElementById('only-alive-btn').click()`);
  await new Promise(r => setTimeout(r, 250));
  check('关闭只看可用恢复 5 条', (await js(`document.querySelectorAll('.ch-item').length`)) === 5);

  // ---- 卡顿看门狗：轻量自愈 2 次后切线路 ----
  const stallState = await js(`(() => {
    const calls = [];
    const origPlay = window.playLine;
    const origFail = window.onLineFailed;
    window.playLine = () => calls.push('play');
    window.onLineFailed = () => calls.push('fail');
    currentChannelIdx = 0; currentLineIdx = 0;
    hls = null; flvPlayer = null;
    stallCount = 0;
    onStall(); onStall(); onStall();
    window.playLine = origPlay;
    window.onLineFailed = origFail;
    currentChannelIdx = -1; currentLineIdx = -1; stallCount = 0;
    return JSON.stringify(calls);
  })()`);
  check('卡顿自愈两次后切线路', stallState === '["play","play","fail"]', stallState);

  // ---- 直播流截断：短片循环继续播，只有零画面的空流才判失效 ----
  const eofState = await js(`(() => {
    const calls = [];
    const origFail = window.onLineFailed;
    window.onLineFailed = () => calls.push('fail');
    currentChannelIdx = 0; currentLineIdx = 0; playGen = 999;
    flvPlayer = { unload(){}, load(){}, play(){ return Promise.resolve(); } };
    playbackKind = 'flv'; eofCount = 0;
    for (let i = 0; i < 8; i++) { cycleMaxTime = 1.2; reconnectFLV(); }
    const shortClipFails = calls.length;
    calls.length = 0; eofCount = 0;
    for (let i = 0; i < 4; i++) { cycleMaxTime = 0; reconnectFLV(); }
    const emptyFails = calls.length;
    window.onLineFailed = origFail;
    flvPlayer = null; playbackKind = null; cycleMaxTime = 0;
    currentChannelIdx = -1; currentLineIdx = -1;
    return JSON.stringify({ shortClipFails, emptyFails });
  })()`);
  check('短片循环型直播不判失效', /"shortClipFails":0/.test(eofState), eofState);
  check('连续空流才判失效', /"emptyFails":1/.test(eofState), eofState);

  check('无控制台错误', errors.length === 0, errors.slice(0, 3).join(' | '));

  console.log('\n===== SMOKE RESULT =====');
  results.forEach(r => console.log(r));
  const failed = results.filter(r => r.startsWith('FAIL')).length;
  console.log(`===== ${results.length - failed}/${results.length} passed =====`);
  app.quit();
}).catch(err => {
  console.log('===== FATAL =====', err && err.stack || err);
  app.exit(1);
});
