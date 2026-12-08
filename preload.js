const { ipcRenderer, webUtils } = require('electron');
const fs = require('fs');
const path = require('path');

// 配置文件存放在 userData 目录（打包安装后可写），首次运行时从旧位置迁移
const LEGACY_CONFIG_FILE = path.join(__dirname, 'm3u-config.json');
const CONFIG_FILE = ipcRenderer.sendSync('config:path');

try {
  if (!fs.existsSync(CONFIG_FILE) && fs.existsSync(LEGACY_CONFIG_FILE)) {
    fs.copyFileSync(LEGACY_CONFIG_FILE, CONFIG_FILE);
    console.log('已迁移配置文件到:', CONFIG_FILE);
  }
} catch (error) {
  console.error('迁移配置文件失败:', error);
}

function loadConfig() {
  try {
    if (fs.existsSync(CONFIG_FILE)) {
      const data = fs.readFileSync(CONFIG_FILE, 'utf8');
      return JSON.parse(data);
    }
  } catch (error) {
    console.error('加载配置文件失败:', error);
  }
  return { urls: [], currentUrl: '' };
}

function saveConfig(config) {
  try {
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2), 'utf8');
    return true;
  } catch (error) {
    console.error('保存配置文件失败:', error);
    return false;
  }
}

function addUrl(url) {
  const config = loadConfig();
  if (!config.urls.includes(url)) {
    config.urls.push(url);
    saveConfig(config);
  }
  return config;
}

function removeUrl(url) {
  const config = loadConfig();
  config.urls = config.urls.filter(u => u !== url);
  if (config.currentUrl === url) {
    config.currentUrl = config.urls[0] || '';
  }
  saveConfig(config);
  return config;
}

function setCurrentUrl(url) {
  const config = loadConfig();
  config.currentUrl = url;
  saveConfig(config);
  return config;
}

window.__configPath = CONFIG_FILE;
window.loadConfig = loadConfig;
window.addUrl = addUrl;
window.removeUrl = removeUrl;
window.setCurrentUrl = setCurrentUrl;
// 通用配置合并写入（收藏、最近播放、音量等）
window.updateConfig = (patch) => {
  const config = loadConfig();
  if (patch && typeof patch === 'object') Object.assign(config, patch);
  saveConfig(config);
  return config;
};

// ============ 本地 M3U 文件 ============
function normalizeFsPath(p) {
  let s = String(p || '').trim();
  if (/^file:\/\//i.test(s)) {
    s = s.replace(/^file:\/\//i, '');
    try { s = decodeURIComponent(s); } catch (e) {}
    if (/^\/[a-zA-Z]:/.test(s)) s = s.slice(1); // file:///D:/x → D:/x
  }
  return s;
}

// 统计字节流被合法 UTF-8 序列覆盖的比例。
// 用它来判定编码：真实 GBK 文本的汉字字节绝大多数不是合法 UTF-8 序列，
// 覆盖率会明显偏低；而“UTF-8 里夹几个坏字节”的覆盖率仍接近 1。
function utf8Coverage(buf) {
  let i = 0, valid = 0, invalid = 0;
  while (i < buf.length) {
    const b = buf[i];
    let len = 0;
    if (b < 0x80) len = 1;
    else if (b >= 0xC2 && b <= 0xDF) len = 2;
    else if (b >= 0xE0 && b <= 0xEF) len = 3;
    else if (b >= 0xF0 && b <= 0xF4) len = 4;

    if (!len || i + len > buf.length) { invalid++; i++; continue; }

    let ok = true;
    for (let k = 1; k < len; k++) {
      if ((buf[i + k] & 0xC0) !== 0x80) { ok = false; break; }
    }
    if (ok) { valid += len; i += len; } else { invalid++; i++; }
  }
  const total = valid + invalid;
  return total ? valid / total : 1;
}

function countReplacement(s) {
  let n = 0;
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) === 0xFFFD) n++;
  return n;
}

// 本地 m3u 编码混杂：UTF-8 / GBK / 带 BOM 都可能出现
function decodePlaylistBuffer(buf) {
  if (buf.length >= 2 && buf[0] === 0xFF && buf[1] === 0xFE) {
    try { return new TextDecoder('utf-16le').decode(buf); } catch (e) {}
  }
  if (buf.length >= 2 && buf[0] === 0xFE && buf[1] === 0xFF) {
    try { return new TextDecoder('utf-16be').decode(buf); } catch (e) {}
  }
  if (buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF) {
    return buf.slice(3).toString('utf8');
  }

  const utf8 = buf.toString('utf8');

  // 绝大多数字节是合法 UTF-8：整篇按 UTF-8 处理，个别坏字节留作替换符，
  // 绝不能因为几个坏字节就把整份文件转成 GBK（那会把中文全变成乱码）
  if (utf8Coverage(buf) >= 0.95) return utf8;

  try {
    const gbk = new TextDecoder('gbk', { fatal: false }).decode(buf);
    // 谁解出来的坏字符少就用谁
    return countReplacement(gbk) <= countReplacement(utf8) ? gbk : utf8;
  } catch (e) {
    return utf8;
  }
}

window.readTextFile = async (filePath) => {
  const p = normalizeFsPath(filePath);
  const buf = await fs.promises.readFile(p);
  return decodePlaylistBuffer(buf);
};

window.pickM3UFiles = () => ipcRenderer.invoke('dialog:open-m3u');

// 线路连通性探测（主进程发起，与播放同网络栈）
window.probeUrl = (url, timeout) => ipcRenderer.invoke('probe:url', url, timeout);

// FLV 短连接拼接代理：返回本地连续流地址 / 关闭释放
window.openFlvProxy = (url) => ipcRenderer.invoke('flv:open', url);
window.closeFlvProxy = (token) => ipcRenderer.invoke('flv:close', token);

// Electron 32+ 起 File.path 被移除，拖拽取路径要走 webUtils
window.getPathForFile = (file) => {
  try {
    if (webUtils && typeof webUtils.getPathForFile === 'function') {
      return webUtils.getPathForFile(file);
    }
  } catch (e) {}
  return (file && file.path) || '';
};

// 自动更新 API
window.updateAPI = {
  getAppVersion: () => ipcRenderer.invoke('update:get-app-version'),
  check: () => ipcRenderer.invoke('update:check'),
  install: () => ipcRenderer.send('update:install'),
  onUpdaterEvent: (callback) => {
    ipcRenderer.on('updater:event', (_event, data) => callback(data));
  }
};

window.addEventListener('DOMContentLoaded', () => {
  const replaceText = (selector, text) => {
    const element = document.getElementById(selector);
    if (element) element.innerText = text;
  };

  for (const type of ['chrome', 'node', 'electron']) {
    replaceText(`${type}-version`, process.versions[type]);
  }
});
