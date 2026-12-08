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

// 本地 m3u 常见 UTF-8 / GBK 两种编码：先按 UTF-8 解，出现替换符再退回 GBK
function decodePlaylistBuffer(buf) {
  if (buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF) {
    return buf.slice(3).toString('utf8');
  }
  const utf8 = buf.toString('utf8');
  if (utf8.indexOf('\uFFFD') === -1) return utf8;
  try {
    return new TextDecoder('gbk', { fatal: false }).decode(buf);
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
