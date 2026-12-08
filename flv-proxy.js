// FLV 短连接拼接代理
// 很多免费 IPTV 源（斗鱼/影视厅类）服务端每次只推 2~3 秒 FLV 就断开连接，
// 直接交给 flv.js 会每 2~3 秒触发一次 ended → 画面卡一下再重连，观感很差。
// 这里在主进程把上游的短连接不断重连、拼成一条「永不结束」的本地流：
// 后续连接只保留 FLV tag 数据（跳过 9 字节 FLV header + 4 字节 PreviousTagSize0），
// 时间戳本身在服务端是连续递增的，拼接后 flv.js 看到的就是一条连续直播流。
const http = require('http');
const crypto = require('crypto');
const { net } = require('electron');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

let server = null;
let port = 0;
const streams = new Map(); // token -> { url, clients:Set, pumping, stopped, firstChunk }

function getBase() {
  return new Promise((resolve) => {
    if (server) return resolve(`http://127.0.0.1:${port}`);
    server = http.createServer((req, res) => {
      const m = /^\/flv\/([\w-]+)$/.exec(req.url || '');
      if (!m) { res.writeHead(404); res.end(); return; }
      const st = streams.get(m[1]);
      if (!st || st.stopped) { res.writeHead(404); res.end(); return; }

      res.writeHead(200, {
        'Content-Type': 'video/x-flv',
        'Cache-Control': 'no-store',
        'Access-Control-Allow-Origin': '*',
        'Connection': 'keep-alive'
      });
      // 每个客户端连接都需要完整的 FLV header：flv.js 自己也会断线重连，
      // 新连接若拿不到 header 就会报 Non-FLV。所以标记 zuo 这条连接是否首块。
      const client = { res, firstChunk: true };
      st.clients.add(client);
      const drop = () => st.clients.delete(client);
      res.on('close', drop);
      res.on('error', drop);
      pump(st);
    });
    // 只监听本机，避免把代理暴露到局域网
    server.listen(0, '127.0.0.1', () => {
      port = server.address().port;
      resolve(`http://127.0.0.1:${port}`);
    });
  });
}

// payload 是去掉 FLV header 的裸 tag 数据；header 是完整的 FLV 头。
// 每个客户端连接第一次写要带完整 header，之后续接只写裸 tag。
function broadcast(st, fullHead, tags) {
  for (const c of st.clients) {
    try {
      const data = c.firstChunk ? fullHead : tags;
      c.firstChunk = false;
      if (data && data.length) c.res.write(data);
    } catch (e) { st.clients.delete(c); }
  }
}

function pump(st) {
  if (st.pumping || st.stopped || !st.clients.size) return;
  st.pumping = true;
  let retryScheduled = false;

  const retry = () => {
    if (retryScheduled) return;
    if (st.stopped || !st.clients.size) { st.pumping = false; return; }
    retryScheduled = true;
    setTimeout(() => { retryScheduled = false; pumpOnce(); }, 0);
  };

  const pumpOnce = () => {
    if (st.stopped || !st.clients.size) { st.pumping = false; return; }
    let req;
    try { req = net.request({ method: 'GET', url: st.url, redirect: 'follow' }); }
    catch (e) { retry(); return; }
    try { req.setHeader('User-Agent', UA); } catch (e) {}
    // 不设 Range：flv.js 直连直播流时也不带，斗鱼 CDN 对 Range 的响应可能是异常内容

    let gotHeader = false;
    let fullHead = null;
    req.on('response', (res) => {
      const status = res.statusCode || 0;
      if (status < 200 || status >= 400) { try { res.resume(); } catch (e) {} retry(); return; }
      res.on('data', (chunk) => {
        if (!gotHeader) {
          let head = Buffer.concat([st.headerRemainder || Buffer.alloc(0), chunk]);
          if (head.length < 13) { st.headerRemainder = head; return; }  // FLV header(9)+PrevTagSize0(4)
          st.headerRemainder = null;
          if (head.slice(0, 3).toString() !== 'FLV') {
            // 上游这次不是 FLV（入口在 FLV/m3u8 间轮换）：静默丢弃本次、稍后重试
            gotHeader = true;
            try { if (req.abort) req.abort(); } catch (e) {}
            retry();
            return;
          }
          fullHead = head;
          gotHeader = true;
          // 首个客户端连接写完整头，已有连接写裸 tag（去掉 13 字节头）
          broadcast(st, fullHead, head.slice(13));
          return;
        }
        // 后续 chunk 都是裸 tag 数据
        broadcast(st, null, chunk);
      });
      res.on('end', retry);
      res.on('error', retry);
    });
    req.on('error', retry);
    req.end();
  };

  pumpOnce();
}

async function open(url) {
  const token = crypto.randomBytes(10).toString('hex');
  streams.set(token, {
    url, clients: new Set(), pumping: false, stopped: false, headerRemainder: null
  });
  const base = await getBase();
  return `${base}/flv/${token}`;
}

function close(token) {
  const st = streams.get(token);
  if (!st) return;
  st.stopped = true;
  for (const c of st.clients) { try { c.end(); } catch (e) {} }
  st.clients.clear();
  streams.delete(token);
}

// 供主进程注册 IPC
function register(ipcMain) {
  ipcMain.handle('flv:open', async (_e, url) => open(url));
  ipcMain.handle('flv:close', async (_e, token) => close(token));
}

module.exports = { register, open, close };
