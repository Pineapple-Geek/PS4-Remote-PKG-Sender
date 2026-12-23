const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const dgram = require('dgram');
const { ipcRenderer, shell } = require('electron');

let WebTorrent = null;
try {
  WebTorrent = require('webtorrent');
} catch (err) {
  WebTorrent = null;
}

let createExtractorFromFile = null;
try {
  createExtractorFromFile = require('node-unrar-js').createExtractorFromFile;
} catch (err) {
  createExtractorFromFile = null;
}

const CONFIG_PATH = path.join(__dirname, 'config.json');
const THEME_DIR = path.join(__dirname, 'theme');
const PS4_PORT = 12800;
const DDP_PORT = 987;
const DDP_VERSION = '00020020';
const APP_TITLE_ID = 'FLTZ00003';

const TASK_STATUSES = [
  { bits: 0x18A, label: 'Téléchargement', state: 'active' },
  { bits: 0x18E, label: 'Installation', state: 'active' },
  { bits: 0x193, label: 'Installé', state: 'ok' },
  { bits: 0x1A8, label: 'En pause', state: 'warning' },
  { bits: 0x188, label: 'Arrêté', state: 'warning' }
];

const TASK_ENDPOINTS = {
  check: 'get_task_progress',
  pause: 'pause_task',
  resume: 'resume_task',
  stop: 'stop_task',
  remove: 'unregister_task'
};

const $ = function (id) {
  return document.getElementById(id);
};

/* ------------------------------ État ------------------------------ */

let httpServer = null;
let httpPort = 8080;
let sending = false;
let torrentBusy = false;
let extracting = false;
let selectedFiles = [];

const servedFiles = new Map(); // nom propre -> chemin absolu
const tasks = new Map(); // task_id -> tâche

let torrentClient = null;
let activeTorrent = null;
let activeTorrentServer = null;
let pendingTorrent = null;
let pendingFiles = [];
let progressTimer = null;
let currentTheme = 'dark';

let lastDevices = [];
let refreshingTasks = false;
let ps4CheckTimer = null;

/* --------------------------- Utilitaires --------------------------- */

function formatBytes(bytes) {
  if (typeof bytes !== 'number' || isNaN(bytes)) {
    return '';
  }
  const units = ['o', 'Ko', 'Mo', 'Go', 'To'];
  let i = 0;
  let value = bytes;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i++;
  }
  return (i === 0 ? value : value.toFixed(1)) + ' ' + units[i];
}

function isValidIPv4(ip) {
  const parts = String(ip || '').trim().split('.');
  if (parts.length !== 4) {
    return false;
  }
  for (let i = 0; i < parts.length; i++) {
    if (!/^\d{1,3}$/.test(parts[i])) {
      return false;
    }
    const n = parseInt(parts[i], 10);
    if (n < 0 || n > 255) {
      return false;
    }
  }
  return true;
}

function parseApiNumber(value) {
  if (typeof value === 'number') {
    return isNaN(value) ? null : value;
  }
  if (typeof value === 'string') {
    const text = value.trim();
    if (/^0[xX][0-9a-fA-F]+$/.test(text)) {
      return parseInt(text, 16);
    }
    if (/^-?\d+$/.test(text)) {
      return parseInt(text, 10);
    }
  }
  return null;
}

function pad2(n) {
  return (n < 10 ? '0' : '') + n;
}

function formatTimeLeft(progress, restSec) {
  if (progress === 100) {
    return '∞';
  }
  if (restSec === null || restSec === undefined) {
    return '';
  }
  if (restSec === 0) {
    return '∞';
  }
  const h = Math.floor(restSec / 3600);
  const m = Math.floor((restSec % 3600) / 60);
  const s = Math.floor(restSec % 60);
  return pad2(h) + ':' + pad2(m) + ':' + pad2(s);
}

function niceName(name) {
  const clean = String(name).replace(/[^a-zA-Z0-9\-_.]/g, '');
  return clean || 'fichier.pkg';
}

function nowTime() {
  const d = new Date();
  return d.toLocaleTimeString('fr-FR', { hour12: false });
}

function getPs4Ip() {
  return $('PS4IP').value.trim();
}

function ensureDir(dir) {
  const resolved = path.resolve(dir);
  if (fs.existsSync(resolved)) {
    return;
  }
  const parent = path.dirname(resolved);
  if (parent && parent !== resolved) {
    ensureDir(parent);
  }
  try {
    fs.mkdirSync(resolved);
  } catch (err) {
    if (!fs.existsSync(resolved)) {
      throw err;
    }
  }
}

// Electron 3 utilise Node 10.2 : fs.mkdirSync({ recursive: true }) n'existe pas.
// node-unrar-js l'utilise pour créer les dossiers d'extraction.
function extractWithRecursiveMkdir(extractor, options) {
  const originalMkdirSync = fs.mkdirSync;
  fs.mkdirSync = function (dir, opts) {
    if (opts && opts.recursive) {
      ensureDir(dir);
      return undefined;
    }
    return originalMkdirSync.call(fs, dir, opts);
  };
  try {
    const result = extractor.extract(options);
    Array.from(result.files); // force l'extraction (itérateur paresseux)
    return result;
  } finally {
    fs.mkdirSync = originalMkdirSync;
  }
}

function findFilesByExt(dir, ext) {
  const result = [];
  const walk = function (folder) {
    let entries = [];
    try {
      entries = fs.readdirSync(folder);
    } catch (err) {
      return;
    }
    entries.forEach(function (entry) {
      const full = path.join(folder, entry);
      let stat;
      try {
        stat = fs.statSync(full);
      } catch (err) {
        return;
      }
      if (stat.isDirectory()) {
        walk(full);
      } else if (new RegExp(ext.replace('.', '\\.') + '$', 'i').test(entry)) {
        result.push(full);
      }
    });
  };
  walk(dir);
  return result;
}

/* ---------------------------- Notifications ---------------------------- */

function toast(message, type) {
  const container = $('toastContainer');
  const el = document.createElement('div');
  el.className = 'toast' + (type ? ' toast-' + type : '');
  el.textContent = message;
  container.appendChild(el);
  setTimeout(function () {
    el.classList.add('toast-out');
  }, 3600);
  setTimeout(function () {
    if (el.parentNode) {
      el.parentNode.removeChild(el);
    }
  }, 4000);
}

let logBox = null;
function log(message, level) {
  if (!logBox) {
    logBox = $('log');
  }
  const line = document.createElement('div');
  line.className = 'log-line' + (level ? ' log-' + level : '');
  const time = document.createElement('span');
  time.className = 'log-time';
  time.textContent = nowTime();
  const text = document.createElement('span');
  text.textContent = '  ' + message;
  line.appendChild(time);
  line.appendChild(text);
  logBox.appendChild(line);
  while (logBox.children.length > 400) {
    logBox.removeChild(logBox.firstChild);
  }
  logBox.scrollTop = logBox.scrollHeight;
}

$('clearLog').addEventListener('click', function () {
  $('log').innerHTML = '';
});

/* ------------------------------- Thème ------------------------------- */

function readConfig() {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch (err) {
    return {};
  }
}

function writeConfig(patch) {
  const cfg = readConfig();
  Object.keys(patch).forEach(function (key) {
    cfg[key] = patch[key];
  });
  try {
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 3));
    return true;
  } catch (err) {
    log("Impossible d'enregistrer la configuration : " + err.message, 'error');
    return false;
  }
}

function themeExists(name) {
  if (!name || /[\\/]/.test(name) || name === '.' || name === '..') {
    return false;
  }
  return fs.existsSync(path.join(THEME_DIR, name, 'style.css'));
}

function applyTheme(name) {
  if (!themeExists(name)) {
    return false;
  }
  currentTheme = name;
  $('LinkCSS').setAttribute('href', './theme/' + encodeURIComponent(name) + '/style.css');
  return true;
}

function listThemes() {
  try {
    return fs.readdirSync(THEME_DIR).filter(function (name) {
      return themeExists(name);
    });
  } catch (err) {
    return [];
  }
}

function renderThemeList() {
  const wrap = $('themeList');
  wrap.innerHTML = '';
  listThemes().forEach(function (name) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'theme-option' + (name === currentTheme ? ' selected' : '');
    btn.setAttribute('data-theme', name);
    const swatch = document.createElement('span');
    swatch.className = 'theme-swatch theme-swatch-' + name;
    const label = document.createElement('span');
    label.textContent = name;
    btn.appendChild(swatch);
    btn.appendChild(label);
    btn.addEventListener('click', function () {
      $('ThemeTXT').value = name;
      Array.prototype.forEach.call(wrap.children, function (child) {
        child.classList.remove('selected');
      });
      btn.classList.add('selected');
    });
    wrap.appendChild(btn);
  });
  $('ThemeTXT').value = currentTheme;
}

function openModal(id) {
  $(id).classList.add('open');
}

function closeModal(id) {
  $(id).classList.remove('open');
}

function openThemeModal() {
  renderThemeList();
  openModal('ModalTheme');
}

$('openTheme').addEventListener('click', openThemeModal);

$('ValiderTheme').addEventListener('click', function () {
  const name = $('ThemeTXT').value.trim();
  if (!name) {
    toast('Veuillez saisir le nom du thème.', 'warning');
    return;
  }
  if (!themeExists(name)) {
    toast('Thème introuvable : ' + name, 'error');
    return;
  }
  if (writeConfig({ theme: name })) {
    applyTheme(name);
    toast('Thème appliqué : ' + name, 'success');
    closeModal('ModalTheme');
  }
});

$('ThemeTXT').addEventListener('keydown', function (ev) {
  if (ev.key === 'Enter') {
    $('ValiderTheme').click();
  }
});

/* --------------------------- Configuration --------------------------- */

const initialConfig = readConfig();
if (!applyTheme(initialConfig.theme)) {
  applyTheme('dark');
}
if (initialConfig.ps4ip) {
  $('PS4IP').value = initialConfig.ps4ip;
}
if (initialConfig.ps4credential) {
  $('ps4Credential').value = initialConfig.ps4credential;
}
$('PS4IP').addEventListener('change', function () {
  const value = this.value.trim();
  this.value = value;
  if (value) {
    writeConfig({ ps4ip: value });
    checkPs4Status(false);
  }
});
$('ps4Credential').addEventListener('change', function () {
  writeConfig({ ps4credential: this.value.trim() });
});

/* ----------------------------- Réseau local ----------------------------- */

function getNetworkInterfaces() {
  const ifaces = [];
  const nets = os.networkInterfaces();
  Object.keys(nets).forEach(function (ifname) {
    let alias = 0;
    nets[ifname].forEach(function (iface) {
      if (iface.family !== 'IPv4' || iface.internal !== false) {
        return;
      }
      if (alias >= 1) {
        ifaces.push({ title: ifname + '-' + alias + ': ' + iface.address, ip: iface.address });
      } else {
        ifaces.push({ title: ifname + ': ' + iface.address, ip: iface.address });
      }
      alias++;
    });
  });
  return ifaces;
}

const localSelect = $('localIP');
const interfaces = getNetworkInterfaces();
if (!interfaces.length) {
  const opt = document.createElement('option');
  opt.value = '127.0.0.1';
  opt.textContent = '127.0.0.1 (aucune interface réseau)';
  localSelect.appendChild(opt);
}
interfaces.forEach(function (iface) {
  const opt = document.createElement('option');
  opt.value = iface.ip;
  opt.textContent = iface.title;
  localSelect.appendChild(opt);
});
if (initialConfig.localip && interfaces.some(function (i) { return i.ip === initialConfig.localip; })) {
  localSelect.value = initialConfig.localip;
} else if (initialConfig.ps4ip) {
  // Choisit l'interface sur le même réseau que la PS4.
  const ps4Prefix = String(initialConfig.ps4ip).split('.').slice(0, 3).join('.');
  const sameNet = interfaces.filter(function (i) {
    return i.ip.split('.').slice(0, 3).join('.') === ps4Prefix;
  });
  if (sameNet.length) {
    localSelect.value = sameNet[0].ip;
    writeConfig({ localip: sameNet[0].ip });
  }
}
localSelect.addEventListener('change', function () {
  writeConfig({ localip: this.value });
  updateServerStatus();
});

/* --------------------------- Serveur HTTP local --------------------------- */

function handleRequest(req, res) {
  let urlPath = '/';
  try {
    urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
  } catch (err) {
    urlPath = '/';
  }
  const name = urlPath.replace(/^\/+/, '');
  const filePath = servedFiles.get(name);
  if (!filePath) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Fichier introuvable');
    return;
  }
  fs.stat(filePath, function (err, stats) {
    if (err || !stats.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Fichier introuvable');
      return;
    }
    const headers = {
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': 'attachment; filename="' + name + '"',
      'Accept-Ranges': 'bytes'
    };
    let start = 0;
    let end = stats.size - 1;
    let status = 200;
    if (req.headers.range) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range);
      if (match) {
        if (match[1] !== '') {
          start = parseInt(match[1], 10);
        }
        if (match[2] !== '') {
          end = parseInt(match[2], 10);
        }
        if (match[1] === '' && match[2] !== '') {
          start = stats.size - parseInt(match[2], 10);
          end = stats.size - 1;
        }
        if (isNaN(start) || isNaN(end) || start < 0 || end < start || start >= stats.size) {
          res.writeHead(416, { 'Content-Range': 'bytes */' + stats.size });
          res.end();
          return;
        }
        if (end >= stats.size) {
          end = stats.size - 1;
        }
        status = 206;
        headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + stats.size;
      }
    }
    headers['Content-Length'] = end - start + 1;
    res.writeHead(status, headers);
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    const stream = fs.createReadStream(filePath, { start: start, end: end });
    stream.on('error', function () {
      res.destroy();
    });
    stream.pipe(res);
  });
}

function startHttpServer(port) {
  return new Promise(function (resolve, reject) {
    const srv = http.createServer(handleRequest);
    srv.once('error', function (err) {
      reject(err);
    });
    srv.listen(port, '0.0.0.0', function () {
      resolve(srv);
    });
  });
}

function closeHttpServer() {
  return new Promise(function (resolve) {
    if (!httpServer) {
      resolve();
      return;
    }
    const srv = httpServer;
    httpServer = null;
    try {
      srv.close();
    } catch (err) {
      /* déjà fermé */
    }
    resolve();
  });
}

function updateServerStatus() {
  const pill = $('serverStatus');
  if (httpServer && httpServer.listening) {
    pill.textContent = 'Serveur actif · ' + localSelect.value + ':' + httpPort;
    pill.className = 'status-pill status-ok';
  } else {
    pill.textContent = 'Serveur arrêté';
    pill.className = 'status-pill status-error';
  }
}

function initServer(port) {
  httpPort = port;
  return startHttpServer(port).then(function (srv) {
    httpServer = srv;
    srv.on('error', function (err) {
      log('Erreur du serveur HTTP : ' + err.message, 'error');
    });
    updateServerStatus();
    log('Serveur HTTP démarré sur le port ' + port + '.', 'success');
  }).catch(function (err) {
    httpServer = null;
    updateServerStatus();
    log('Impossible de démarrer le serveur HTTP sur le port ' + port + ' : ' + err.message, 'error');
    toast('Port ' + port + ' indisponible. Choisissez un autre port.', 'error');
  });
}

$('changePort').addEventListener('click', function () {
  const btn = this;
  const port = parseInt($('portNumber').value, 10);
  if (!(port >= 1 && port <= 65535)) {
    toast('Port invalide (1 à 65535).', 'warning');
    return;
  }
  if (port === httpPort && httpServer && httpServer.listening) {
    toast('Le serveur utilise déjà ce port.', 'info');
    return;
  }
  btn.disabled = true;
  closeHttpServer().then(function () {
    return initServer(port);
  }).then(function () {
    renderFileList();
    btn.disabled = false;
  });
});

/* ------------------------------ Fichiers PKG / RAR ------------------------------ */

function getFileSize(filePath) {
  try {
    return fs.statSync(filePath).size;
  } catch (err) {
    return 0;
  }
}

function makeUniqueNice(base, filePath) {
  let candidate = base;
  let i = 1;
  while (servedFiles.has(candidate) && servedFiles.get(candidate) !== filePath) {
    const ext = path.extname(base);
    candidate = base.slice(0, base.length - ext.length) + '_' + i + ext;
    i++;
  }
  return candidate;
}

function addLocalPkgPath(filePath, size) {
  const name = path.basename(filePath);
  const already = selectedFiles.some(function (f) {
    return f.path === filePath && f.name === name;
  });
  if (already) {
    return false;
  }
  const nice = makeUniqueNice(niceName(name), filePath);
  servedFiles.set(nice, filePath);
  selectedFiles.push({
    name: name,
    path: filePath,
    nice: nice,
    size: typeof size === 'number' && size > 0 ? size : getFileSize(filePath)
  });
  return true;
}

function extractRarAndAdd(rarPath) {
  const rarName = path.basename(rarPath);
  if (!createExtractorFromFile) {
    log("Module d'extraction RAR introuvable.", 'error');
    toast("Module d'extraction RAR introuvable.", 'error');
    return;
  }
  if (extracting) {
    toast('Une extraction est déjà en cours.', 'info');
    return;
  }
  extracting = true;
  updateActionButtons();
  log('Extraction de ' + rarName + '…');
  const destDir = path.join(os.tmpdir(), 'ps4-remote-pkg-sender', 'rar', niceName(rarName));
  const marker = path.join(destDir, '.extracted');
  let pkgPaths = [];
  if (!fs.existsSync(marker)) {
    ensureDir(destDir);
  } else {
    pkgPaths = findFilesByExt(destDir, '.pkg');
  }
  let chain = Promise.resolve();
  if (!pkgPaths.length) {
    chain = Promise.resolve().then(function () {
      // node-unrar-js gère mal les dossiers imbriqués : on aplatit les noms.
      const usedNames = {};
      const filenameTransform = function (filename) {
        const base = path.basename(String(filename).replace(/\\/g, '/')) || 'fichier.pkg';
        let candidate = base;
        if (usedNames[candidate.toLowerCase()]) {
          const ext = path.extname(base);
          let i = 1;
          do {
            candidate = base.slice(0, base.length - ext.length) + '_' + i + ext;
            i++;
          } while (usedNames[candidate.toLowerCase()]);
        }
        usedNames[candidate.toLowerCase()] = true;
        return candidate;
      };
      return createExtractorFromFile({
        filepath: rarPath,
        targetPath: destDir,
        filenameTransform: filenameTransform
      });
    }).then(function (extractor) {
      const headers = Array.from(extractor.getFileList().fileHeaders);
      const pkgHeaders = headers.filter(function (h) {
        return !h.flags.directory && /\.pkg$/i.test(h.name);
      });
      if (!pkgHeaders.length) {
        throw new Error('Aucun fichier PKG dans cette archive');
      }
      extractWithRecursiveMkdir(extractor, { files: pkgHeaders.map(function (h) { return h.name; }) });
      try {
        fs.writeFileSync(marker, 'ok');
      } catch (err) {
        /* marqueur non écrit : l'archive sera ré-extraite plus tard */
      }
      pkgPaths = findFilesByExt(destDir, '.pkg');
    });
  }
  chain.then(function () {
    let added = 0;
    pkgPaths.forEach(function (p) {
      if (addLocalPkgPath(p)) {
        added++;
      }
    });
    if (!pkgPaths.length) {
      log('Aucun fichier PKG extrait de ' + rarName + '.', 'warning');
      toast('Aucun fichier PKG dans ' + rarName + '.', 'warning');
    } else if (added) {
      log(added + ' fichier(s) PKG extrait(s) de ' + rarName + '.', 'success');
      toast(added + ' PKG extrait(s) de ' + rarName + '.', 'success');
    }
  }).catch(function (err) {
    log('Erreur extraction de ' + rarName + ' : ' + err.message, 'error');
    toast("Erreur pendant l'extraction de " + rarName + '.', 'error');
  }).then(function () {
    extracting = false;
    renderFileList();
  });
}

function addFiles(fileList) {
  const incoming = Array.from(fileList || []);
  if (!incoming.length) {
    return;
  }
  const pkgEntries = [];
  const rarPaths = [];
  let skipped = 0;
  incoming.forEach(function (file) {
    const filePath = file.path || '';
    const name = file.name || (filePath ? path.basename(filePath) : '');
    if (!name || !filePath) {
      return;
    }
    if (/\.pkg$/i.test(name)) {
      pkgEntries.push({ name: name, path: filePath, size: file.size });
    } else if (/\.rar$/i.test(name)) {
      rarPaths.push(filePath);
    } else {
      skipped++;
    }
  });
  let added = 0;
  pkgEntries.forEach(function (entry) {
    if (addLocalPkgPath(entry.path, entry.size)) {
      added++;
    } else {
      skipped++;
    }
  });
  if (skipped > 0) {
    log(skipped + ' fichier(s) ignoré(s) ou déjà présent(s). Formats acceptés : .pkg et .rar.', 'warning');
  }
  if (added) {
    log(added + ' fichier(s) PKG ajouté(s).');
  }
  renderFileList();
  rarPaths.forEach(function (rarPath) {
    extractRarAndAdd(rarPath);
  });
}

function openTestUrl(file) {
  if (!httpServer || !httpServer.listening) {
    toast("Le serveur HTTP n'est pas actif.", 'warning');
    return;
  }
  const url = 'http://' + localSelect.value + ':' + httpPort + '/' + encodeURIComponent(file.nice);
  shell.openExternal(url);
}

function renderFileList() {
  const list = $('fileList');
  list.innerHTML = '';
  if (!selectedFiles.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = 'Aucun fichier sélectionné.';
    list.appendChild(empty);
  } else {
    selectedFiles.forEach(function (file) {
      const item = document.createElement('div');
      item.className = 'file-item';

      const info = document.createElement('div');
      info.className = 'file-info';
      const name = document.createElement('div');
      name.className = 'file-name';
      name.textContent = file.name;
      name.title = file.name;
      const meta = document.createElement('div');
      meta.className = 'file-meta';
      meta.textContent = formatBytes(file.size);
      info.appendChild(name);
      info.appendChild(meta);

      const actions = document.createElement('div');
      actions.className = 'file-actions';
      const link = document.createElement('a');
      link.href = '#';
      link.className = 'link-btn';
      link.textContent = 'Tester';
      link.addEventListener('click', function (ev) {
        ev.preventDefault();
        openTestUrl(file);
      });
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'btn btn-ghost btn-sm';
      remove.textContent = 'Retirer';
      remove.addEventListener('click', function () {
        const index = selectedFiles.indexOf(file);
        if (index > -1) {
          selectedFiles.splice(index, 1);
        }
        if (!selectedFiles.some(function (f) { return f.nice === file.nice; })) {
          servedFiles.delete(file.nice);
        }
        renderFileList();
      });
      actions.appendChild(link);
      actions.appendChild(remove);

      item.appendChild(info);
      item.appendChild(actions);
      list.appendChild(item);
    });
  }
  updateActionButtons();
}

const dropZone = $('dropZone');
['dragenter', 'dragover'].forEach(function (evt) {
  dropZone.addEventListener(evt, function (ev) {
    ev.preventDefault();
    ev.stopPropagation();
    dropZone.classList.add('dragover');
  });
});
['dragleave', 'drop'].forEach(function (evt) {
  dropZone.addEventListener(evt, function (ev) {
    ev.preventDefault();
    ev.stopPropagation();
    dropZone.classList.remove('dragover');
  });
});
dropZone.addEventListener('drop', function (ev) {
  if (ev.dataTransfer && ev.dataTransfer.files && ev.dataTransfer.files.length) {
    addFiles(ev.dataTransfer.files);
  }
});
window.addEventListener('dragover', function (ev) {
  ev.preventDefault();
});
window.addEventListener('drop', function (ev) {
  ev.preventDefault();
});

$('browseFiles').addEventListener('click', function () {
  $('filePicker').click();
});
$('filePicker').addEventListener('change', function (ev) {
  addFiles(ev.currentTarget.files);
  ev.currentTarget.value = '';
});

/* --------------------------- API PS4 (port 12800) --------------------------- */

function ps4Request(endpoint, payload, timeoutMs) {
  return new Promise(function (resolve, reject) {
    const body = JSON.stringify(payload);
    const req = http.request({
      host: getPs4Ip(),
      port: PS4_PORT,
      path: '/api/' + endpoint,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body)
      },
      timeout: timeoutMs || 5000
    }, function (res) {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', function (chunk) {
        data += chunk;
      });
      res.on('end', function () {
        resolve({ statusCode: res.statusCode, body: data });
      });
    });
    req.on('timeout', function () {
      req.destroy(new Error('Délai dépassé'));
    });
    req.on('error', function (err) {
      reject(err);
    });
    req.write(body);
    req.end();
  });
}

function parsePs4Response(text) {
  if (typeof text !== 'string') {
    return null;
  }
  // L'API PS4 renvoie parfois des codes hexadécimaux sans guillemets.
  const sanitized = text.replace(/0[xX][0-9a-fA-F]+/g, function (match) {
    return '"' + match + '"';
  });
  try {
    return JSON.parse(sanitized);
  } catch (err) {
    return null;
  }
}

function taskErrorCodeToString(code) {
  const normalized = String(code).toLowerCase();
  if (normalized === '0x80990015') {
    return 'PKG déjà en téléchargement ou déjà installé, vérifiez la PS4.';
  }
  return 'Erreur ' + code;
}

function installErrorMessage(data) {
  if (data && data.error_code !== undefined && data.error_code !== null) {
    return taskErrorCodeToString(data.error_code) + ' (' + data.error_code + ')';
  }
  if (data && data.error !== undefined && data.error !== null) {
    return 'Erreur ' + data.error;
  }
  return 'Erreur inconnue';
}

// L'API renvoie exists sous forme de texte ("false") ou de booléen.
function installerIsRunning(data) {
  return !!(data && data.status === 'success' && (data.exists === false || data.exists === 'false'));
}

function isInstallerRunning() {
  return ps4Request('is_exists', { title_id: '' }, 2500).then(function (result) {
    const data = parsePs4Response(result.body);
    return installerIsRunning(data);
  }).catch(function () {
    return false;
  });
}

function requireInstaller() {
  const ip = getPs4Ip();
  if (!isValidIPv4(ip)) {
    toast("Adresse IP de la PS4 invalide.", 'warning');
    return Promise.resolve(false);
  }
  return isInstallerRunning().then(function (running) {
    if (running) {
      return true;
    }
    log("Remote PKG Installer n'est pas actif sur " + ip + '. Lancez l\'application sur la PS4.', 'error');
    toast("Remote PKG Installer n'est pas actif. Lancez-le sur la PS4 puis réessayez.", 'error');
    checkPs4Status(false);
    return false;
  });
}

/* --------------------------- Découverte DDP (port 987) --------------------------- */

function buildDdpRequest(type, data) {
  let message = type + ' * HTTP/1.1\n';
  Object.keys(data).forEach(function (key) {
    message += key + ':' + data[key] + '\n';
  });
  message += 'device-discovery-protocol-version:' + DDP_VERSION + '\n';
  return message;
}

function parseDdpResponse(text) {
  const lines = String(text).split('\n');
  const match = /HTTP\/1\.1\s+(\d{3})\s*(.*)/.exec(lines[0] || '');
  const data = {};
  lines.slice(1).forEach(function (line) {
    const index = line.indexOf(':');
    if (index > 0) {
      data[line.slice(0, index).trim()] = line.slice(index + 1).trim();
    }
  });
  return {
    statusCode: match ? parseInt(match[1], 10) : -1,
    statusText: match ? match[2].trim() : '',
    data: data
  };
}

function discoverConsoles(timeoutMs, targetHost) {
  return new Promise(function (resolve) {
    const socket = dgram.createSocket('udp4');
    const results = new Map();
    let finished = false;
    let timer = null;
    const finish = function () {
      if (finished) {
        return;
      }
      finished = true;
      if (timer) {
        clearTimeout(timer);
      }
      try {
        socket.close();
      } catch (err) {
        /* socket déjà fermé */
      }
      resolve(Array.from(results.values()));
    };
    timer = setTimeout(finish, timeoutMs);
    socket.on('error', finish);
    socket.on('message', function (msg, rinfo) {
      const parsed = parseDdpResponse(msg.toString('utf8'));
      const entry = {
        host: rinfo.address,
        statusCode: parsed.statusCode,
        statusText: parsed.statusText,
        data: parsed.data
      };
      results.set(rinfo.address, entry);
      if (targetHost && rinfo.address === targetHost) {
        finish();
      }
    });
    socket.bind(0, function () {
      try {
        socket.setBroadcast(true);
      } catch (err) {
        /* broadcast indisponible */
      }
      const payload = Buffer.from(buildDdpRequest('SRCH', {}), 'utf8');
      socket.send(payload, 0, payload.length, DDP_PORT, targetHost || '255.255.255.255', function (err) {
        if (err) {
          finish();
        }
      });
    });
  });
}

function sendDdp(host, message) {
  return new Promise(function (resolve, reject) {
    const socket = dgram.createSocket('udp4');
    const payload = Buffer.from(message, 'utf8');
    socket.on('error', function (err) {
      try {
        socket.close();
      } catch (e) {
        /* déjà fermé */
      }
      reject(err);
    });
    socket.send(payload, 0, payload.length, DDP_PORT, host, function (err) {
      try {
        socket.close();
      } catch (e) {
        /* déjà fermé */
      }
      if (err) {
        reject(err);
      } else {
        resolve();
      }
    });
  });
}

function deviceStatusLabel(device) {
  if (device.statusCode === 200) {
    return 'En ligne';
  }
  if (device.statusCode === 620) {
    return 'En veille';
  }
  return device.statusText || 'Inconnu';
}

function renderDevices(devices) {
  const wrap = $('ps4Devices');
  wrap.innerHTML = '';
  if (!devices.length) {
    wrap.hidden = true;
    return;
  }
  wrap.hidden = false;
  devices.forEach(function (device) {
    const btn = document.createElement('button');
    btn.type = 'button';
    const selected = device.host === getPs4Ip();
    btn.className = 'device-item' + (selected ? ' selected' : '');
    const name = (device.data && device.data['host-name']) || 'PS4';
    btn.textContent = name + ' · ' + device.host + ' · ' + deviceStatusLabel(device);
    btn.addEventListener('click', function () {
      $('PS4IP').value = device.host;
      writeConfig({ ps4ip: device.host });
      renderDevices(lastDevices);
      checkPs4Status(false);
    });
    wrap.appendChild(btn);
  });
}

function setPs4Pill(state, text) {
  const pill = $('ps4Status');
  pill.textContent = text;
  pill.className = 'status-pill status-' + state;
}

function checkPs4Status(showToast) {
  const ip = getPs4Ip();
  if (!isValidIPv4(ip)) {
    setPs4Pill('error', 'IP PS4 invalide');
    if (showToast) {
      toast("Adresse IP de la PS4 invalide.", 'warning');
    }
    return Promise.resolve({ online: false, standby: false, appRunning: false });
  }
  setPs4Pill('pending', 'Vérification…');
  const ddpPromise = discoverConsoles(1800, ip);
  const apiPromise = ps4Request('is_exists', { title_id: '' }, 2500).then(function (result) {
    const data = parsePs4Response(result.body);
    return {
      reachable: true,
      running: installerIsRunning(data)
    };
  }).catch(function () {
    return { reachable: false, running: false };
  });
  return Promise.all([ddpPromise, apiPromise]).then(function (results) {
    const consoleInfo = results[0][0] || null;
    const api = results[1];
    const ddpOnline = !!(consoleInfo && consoleInfo.statusCode === 200);
    const standby = !!(consoleInfo && consoleInfo.statusCode === 620) && !ddpOnline && !api.reachable;
    const online = ddpOnline || api.reachable;
    const appRunning = api.running || !!(consoleInfo && consoleInfo.data && consoleInfo.data['running-app-titleid'] === APP_TITLE_ID);
    let state;
    let text;
    if (online && appRunning) {
      state = 'ok';
      text = 'PS4 en ligne · Installateur actif';
    } else if (online) {
      state = 'warning';
      text = 'PS4 en ligne · Installateur fermé';
    } else if (standby) {
      state = 'warning';
      text = 'PS4 en veille';
    } else {
      state = 'error';
      text = 'PS4 hors ligne';
    }
    setPs4Pill(state, text);
    if (showToast) {
      toast(text, state === 'ok' ? 'success' : (state === 'error' ? 'error' : 'warning'));
    }
    return { online: online, standby: standby, appRunning: appRunning, consoleInfo: consoleInfo };
  });
}

$('checkPs4').addEventListener('click', function () {
  checkPs4Status(true);
});

$('discoverPs4').addEventListener('click', function () {
  const btn = this;
  btn.disabled = true;
  btn.textContent = 'Recherche…';
  log('Recherche des PS4 sur le réseau local…');
  discoverConsoles(5000).then(function (list) {
    lastDevices = list;
    if (!list.length) {
      $('ps4Devices').hidden = true;
      log('Aucune PS4 trouvée sur le réseau.', 'warning');
      toast('Aucune PS4 trouvée sur le réseau.', 'warning');
    } else {
      log(list.length + ' PS4 trouvée(s) sur le réseau.', 'success');
      renderDevices(list);
    }
  }).then(function () {
    btn.disabled = false;
    btn.textContent = 'Découvrir';
  });
});

$('wakePs4').addEventListener('click', function () {
  const ip = getPs4Ip();
  if (!isValidIPv4(ip)) {
    toast("Adresse IP de la PS4 invalide.", 'warning');
    return;
  }
  const credential = $('ps4Credential').value.trim();
  if (!credential) {
    toast("Le réveil nécessite un user credential PSN (Options avancées).", 'warning');
    return;
  }
  const request = buildDdpRequest('WAKEUP', {
    'client-type': 'a',
    'auth-type': 'C',
    'user-credential': credential
  });
  sendDdp(ip, request).then(function () {
    log('Demande de réveil envoyée à ' + ip + '.');
    toast('Demande de réveil envoyée.', 'success');
    setTimeout(function () {
      checkPs4Status(false);
    }, 5000);
  }).catch(function (err) {
    log('Erreur de réveil : ' + err.message, 'error');
    toast('Impossible d\'envoyer la demande de réveil.', 'error');
  });
});

/* ------------------------------- Installation ------------------------------- */

function updateActionButtons() {
  const locked = sending || torrentBusy || extracting;
  $('send').disabled = locked || selectedFiles.length === 0;
  $('sendTorrent').disabled = locked;
  $('browseFiles').disabled = locked;
  $('Valider').disabled = locked || pendingFiles.length === 0;
}

function registerInstallTask(data, payload, source, label) {
  const id = data.task_id;
  if (id === undefined || id === null) {
    return null;
  }
  const cfg = readConfig();
  const saved = (cfg.installRequests && typeof cfg.installRequests === 'object') ? cfg.installRequests : {};
  saved[id] = {
    type: payload.type,
    label: label,
    packages: payload.packages || null,
    url: payload.url || null,
    localFiles: payload.local_files || null,
    source: source || ''
  };
  writeConfig({ installRequests: saved });
  const task = tasks.get(id) || {
    id: id,
    label: label,
    source: source || '',
    statusText: 'En attente',
    state: 'pending',
    progress: 0,
    timeLeft: ''
  };
  task.label = label || task.label;
  task.source = source || task.source;
  task.statusText = 'En attente';
  task.state = 'pending';
  tasks.set(id, task);
  renderTasks();
  log('Tâche #' + id + ' créée : ' + task.label, 'success');
  return task;
}

function startInstall(payload, source, label) {
  if (sending) {
    return;
  }
  const ip = getPs4Ip();
  if (!isValidIPv4(ip)) {
    toast("Adresse IP de la PS4 invalide.", 'warning');
    $('PS4IP').focus();
    return;
  }
  writeConfig({ ps4ip: ip });
  sending = true;
  updateActionButtons();
  requireInstaller().then(function (ready) {
    if (!ready) {
      return;
    }
    log('Envoi de l\'installation vers ' + ip + ' : ' + label);
    return ps4Request('install', payload, 8000).then(function (result) {
      const data = parsePs4Response(result.body);
      log('Réponse installation → ' + result.body, data && data.status === 'success' ? 'info' : 'error');
      if (!data || data.status !== 'success') {
        const message = installErrorMessage(data);
        toast("Échec de l'installation : " + message, 'error');
        return;
      }
      registerInstallTask(data, payload, source, label);
      toast('Installation lancée (tâche #' + data.task_id + ').', 'success');
      setTimeout(function () {
        refreshTask(data.task_id, false);
      }, 600);
    });
  }).catch(function (err) {
    log('Erreur réseau vers ' + ip + ':' + PS4_PORT + ' → ' + err.message, 'error');
    toast("Impossible de joindre la PS4 à l'adresse " + ip + '.', 'error');
  }).then(function () {
    sending = false;
    updateActionButtons();
  });
}

function sendSelectedFiles() {
  if (!selectedFiles.length) {
    return;
  }
  if (!httpServer || !httpServer.listening) {
    toast("Le serveur HTTP n'est pas actif. Changez le port pour le redémarrer.", 'error');
    return;
  }
  const urls = selectedFiles.map(function (file) {
    return 'http://' + localSelect.value + ':' + httpPort + '/' + encodeURIComponent(file.nice);
  });
  const localPaths = selectedFiles.map(function (file) {
    return file.path;
  });
  const label = selectedFiles.map(function (file) {
    return file.path;
  }).join(', ');
  startInstall({
    type: 'direct',
    packages: urls,
    local_files: localPaths
  }, 'Fichiers locaux', label);
}

$('send').addEventListener('click', function () {
  sendSelectedFiles();
});

/* ------------------------------- Tâches ------------------------------- */

function stateClass(state) {
  if (state === 'ok') {
    return 'ok';
  }
  if (state === 'error') {
    return 'error';
  }
  if (state === 'warning') {
    return 'warning';
  }
  if (state === 'active') {
    return 'active';
  }
  return 'pending';
}

function computeTaskStatusText(data) {
  if (data.error_code !== undefined && data.error_code !== null) {
    return taskErrorCodeToString(data.error_code);
  }
  const err = parseApiNumber(data.error);
  if (err !== null && err !== 0) {
    return 'Erreur ' + err;
  }
  if (data.bits === undefined || data.bits === null) {
    return '';
  }
  const bits = parseApiNumber(data.bits);
  if (bits === null) {
    return 'Inconnu (' + data.bits + ')';
  }
  for (let i = 0; i < TASK_STATUSES.length; i++) {
    const status = TASK_STATUSES[i];
    if ((bits & status.bits) === status.bits) {
      return status.label;
    }
  }
  return 'Inconnu (' + data.bits + ')';
}

function computeTaskState(data) {
  if (data.error_code !== undefined && data.error_code !== null) {
    return 'error';
  }
  const err = parseApiNumber(data.error);
  if (err !== null && err !== 0) {
    return 'error';
  }
  if (data.bits === undefined || data.bits === null) {
    return 'pending';
  }
  const bits = parseApiNumber(data.bits);
  if (bits === null) {
    return 'pending';
  }
  for (let i = 0; i < TASK_STATUSES.length; i++) {
    const status = TASK_STATUSES[i];
    if ((bits & status.bits) === status.bits) {
      return status.state;
    }
  }
  return 'pending';
}

function applyTaskProgress(id, data) {
  const task = tasks.get(id);
  if (!task) {
    return;
  }
  const lengthTotal = parseApiNumber(data.length_total);
  const transferredTotal = parseApiNumber(data.transferred_total);
  let progress = null;
  if (lengthTotal !== null && lengthTotal > 0 && transferredTotal !== null) {
    progress = Math.floor((transferredTotal * 100) / lengthTotal);
  } else if (typeof data.preparing_percent === 'number') {
    progress = data.preparing_percent;
  } else if (typeof data.local_copy_percent === 'number') {
    progress = data.local_copy_percent;
  }
  if (progress !== null) {
    task.progress = Math.max(0, Math.min(100, progress));
  }
  const restSec = parseApiNumber(data.rest_sec_total);
  task.timeLeft = formatTimeLeft(task.progress, restSec);
  task.statusText = computeTaskStatusText(data) || 'En attente';
  task.state = computeTaskState(data);
}

function loadSavedTasks() {
  const cfg = readConfig();
  const saved = cfg.installRequests;
  if (!saved || typeof saved !== 'object') {
    return;
  }
  Object.keys(saved).forEach(function (key) {
    const id = parseInt(key, 10);
    const request = saved[key];
    if (isNaN(id) || !request) {
      return;
    }
    const label = request.label ||
      (Array.isArray(request.localFiles) && request.localFiles.join(', ')) ||
      (Array.isArray(request.packages) && request.packages.join(', ')) ||
      request.url ||
      ('Tâche ' + id);
    tasks.set(id, {
      id: id,
      label: label,
      source: request.source || '',
      statusText: 'En attente',
      state: 'pending',
      progress: 0,
      timeLeft: ''
    });
  });
}

function refreshTask(taskId, showErrors) {
  if (!tasks.has(taskId)) {
    return Promise.resolve();
  }
  return ps4Request('get_task_progress', { task_id: taskId }, 3000).then(function (result) {
    const data = parsePs4Response(result.body);
    if (!data) {
      if (showErrors) {
        log('Réponse invalide pour la tâche #' + taskId + ' : ' + result.body, 'error');
      }
      return;
    }
    if (data.status !== 'success') {
      if (showErrors) {
        const message = installErrorMessage(data);
        log('Tâche #' + taskId + ' : ' + message, 'error');
        toast('Tâche #' + taskId + ' : ' + message, 'error');
      }
      return;
    }
    applyTaskProgress(taskId, data);
    renderTasks();
    if (showErrors) {
      log('Tâche #' + taskId + ' → ' + result.body);
    }
  }).catch(function (err) {
    if (showErrors) {
      log('Erreur tâche #' + taskId + ' → ' + err.message, 'error');
      toast('Impossible de joindre la PS4.', 'error');
    }
  });
}

function refreshAllTasks() {
  if (refreshingTasks || sending || !tasks.size) {
    return;
  }
  if (!isValidIPv4(getPs4Ip())) {
    return;
  }
  refreshingTasks = true;
  isInstallerRunning().then(function (running) {
    if (!running) {
      return;
    }
    let chain = Promise.resolve();
    const ids = Array.from(tasks.keys());
    ids.forEach(function (id) {
      chain = chain.then(function () {
        if (!tasks.has(id)) {
          return;
        }
        return refreshTask(id, false);
      });
    });
    return chain;
  }).then(function () {
    refreshingTasks = false;
  }, function () {
    refreshingTasks = false;
  });
}

function deleteTaskLocal(taskId) {
  tasks.delete(taskId);
  const cfg = readConfig();
  if (cfg.installRequests && typeof cfg.installRequests === 'object') {
    delete cfg.installRequests[taskId];
    writeConfig({ installRequests: cfg.installRequests });
  }
  renderTasks();
}

function handleTaskAction(action, taskId, btn) {
  const ip = getPs4Ip();
  if (!isValidIPv4(ip)) {
    toast("Adresse IP de la PS4 invalide.", 'warning');
    return;
  }
  if (btn) {
    btn.disabled = true;
  }
  if (action === 'remove') {
    // Retrait de la liste locale même si la PS4 ne répond pas.
    ps4Request(TASK_ENDPOINTS[action], { task_id: taskId }, 3000).then(function (result) {
      const data = parsePs4Response(result.body);
      log('Tâche #' + taskId + ' (remove) → ' + result.body);
      if (!data || data.status !== 'success') {
        log('Tâche #' + taskId + ' : retirée de la liste locale (non retirée sur la PS4).', 'warning');
      }
      deleteTaskLocal(taskId);
      toast('Tâche #' + taskId + ' retirée.', 'success');
    }).catch(function (err) {
      log('Tâche #' + taskId + ' : PS4 non joignable (' + err.message + '). Retirée de la liste locale.', 'warning');
      deleteTaskLocal(taskId);
      toast('Tâche #' + taskId + ' retirée.', 'success');
    });
    return;
  }
  ps4Request(TASK_ENDPOINTS[action], { task_id: taskId }, 3000).then(function (result) {
    const data = parsePs4Response(result.body);
    log('Tâche #' + taskId + ' (' + action + ') → ' + result.body);
    if (!data || data.status !== 'success') {
      const message = installErrorMessage(data);
      toast('Action impossible sur la tâche #' + taskId + ' : ' + message, 'error');
      if (btn && btn.parentNode) {
        btn.disabled = false;
      }
      return;
    }
    if (btn && btn.parentNode) {
      btn.disabled = false;
    }
    setTimeout(function () {
      refreshTask(taskId, false);
    }, 300);
  }).catch(function (err) {
    log('Erreur sur la tâche #' + taskId + ' → ' + err.message, 'error');
    toast('Impossible de joindre la PS4.', 'error');
    if (btn && btn.parentNode) {
      btn.disabled = false;
    }
  });
}

function makeTaskButton(label, action, taskId, extraClass) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'btn btn-secondary btn-sm' + (extraClass ? ' ' + extraClass : '');
  btn.textContent = label;
  btn.addEventListener('click', function () {
    handleTaskAction(action, taskId, btn);
  });
  return btn;
}

function renderTasks() {
  const wrap = $('taskList');
  wrap.innerHTML = '';
  if (!tasks.size) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = 'Aucune tâche pour le moment.';
    wrap.appendChild(empty);
    return;
  }
  tasks.forEach(function (task) {
    const item = document.createElement('div');
    item.className = 'task-item';
    item.setAttribute('data-task-id', task.id);

    const top = document.createElement('div');
    top.className = 'task-top';

    const title = document.createElement('div');
    title.className = 'task-title';
    const idBadge = document.createElement('span');
    idBadge.className = 'badge';
    idBadge.textContent = '#' + task.id;
    const name = document.createElement('span');
    name.className = 'task-name';
    name.textContent = task.label;
    name.title = task.label;
    title.appendChild(idBadge);
    title.appendChild(name);

    const status = document.createElement('span');
    status.className = 'task-status status-' + stateClass(task.state);
    status.textContent = task.statusText || 'En attente';
    top.appendChild(title);
    top.appendChild(status);

    const bar = document.createElement('div');
    bar.className = 'progress';
    const fill = document.createElement('div');
    fill.className = 'progress-fill';
    const progressValue = typeof task.progress === 'number' ? task.progress : 0;
    fill.style.width = Math.max(0, Math.min(100, progressValue)) + '%';
    bar.appendChild(fill);

    const meta = document.createElement('div');
    meta.className = 'task-meta';
    const progressLabel = document.createElement('span');
    progressLabel.textContent = 'Progression : ' + Math.round(progressValue) + '%' + (task.source ? ' · ' + task.source : '');
    const timeLabel = document.createElement('span');
    timeLabel.textContent = task.timeLeft ? 'Temps restant : ' + task.timeLeft : '';
    meta.appendChild(progressLabel);
    meta.appendChild(timeLabel);

    const actions = document.createElement('div');
    actions.className = 'task-actions';
    actions.appendChild(makeTaskButton('Vérifier', 'check', task.id));
    actions.appendChild(makeTaskButton('Pause', 'pause', task.id));
    actions.appendChild(makeTaskButton('Reprendre', 'resume', task.id));
    actions.appendChild(makeTaskButton('Arrêter', 'stop', task.id));
    actions.appendChild(makeTaskButton('Retirer', 'remove', task.id, 'btn-danger-ghost'));

    item.appendChild(top);
    item.appendChild(bar);
    item.appendChild(meta);
    item.appendChild(actions);
    wrap.appendChild(item);
  });
}

/* ------------------------------- Torrent ------------------------------- */

function ensureTorrentClient() {
  if (!WebTorrent) {
    return null;
  }
  if (!torrentClient) {
    torrentClient = new WebTorrent();
    torrentClient.on('error', function (err) {
      log('Erreur client torrent : ' + (err && err.message ? err.message : err), 'error');
      toast('Erreur du client torrent.', 'error');
    });
  }
  return torrentClient;
}

function setTorrentBusy(busy) {
  torrentBusy = busy;
  updateActionButtons();
}

function setTorrentStatus(text, isError) {
  const el = $('torrentStatus');
  if (!text) {
    el.hidden = true;
    el.textContent = '';
    return;
  }
  el.hidden = false;
  el.textContent = text;
  el.className = 'torrent-status' + (isError ? ' torrent-error' : '');
}

function stopProgressTimer() {
  if (progressTimer) {
    clearInterval(progressTimer);
    progressTimer = null;
  }
}

function destroyActiveTorrent() {
  stopProgressTimer();
  if (activeTorrentServer) {
    try {
      activeTorrentServer.close();
    } catch (err) {
      /* serveur déjà fermé */
    }
    activeTorrentServer = null;
  }
  if (activeTorrent) {
    try {
      activeTorrent.destroy();
    } catch (err) {
      /* torrent déjà détruit */
    }
    activeTorrent = null;
  }
}

function updateTorrentProgress(torrent) {
  stopProgressTimer();
  const render = function () {
    if (!torrent || torrent.destroyed) {
      stopProgressTimer();
      return;
    }
    const pct = typeof torrent.progress === 'number' ? (torrent.progress * 100).toFixed(1) : '0.0';
    setTorrentStatus(
      'Torrent « ' + (torrent.name || '…') + ' » · ' + pct + '% · ' +
      formatBytes(torrent.downloadSpeed || 0) + '/s · ' + (torrent.numPeers || 0) + ' pair(s)',
      false
    );
  };
  render();
  progressTimer = setInterval(render, 1000);
}

function renderPkgModal() {
  const list = $('listpkg');
  list.innerHTML = '';
  pendingFiles.forEach(function (file, pos) {
    const li = document.createElement('li');
    li.className = 'pkg-item';

    const order = document.createElement('span');
    order.className = 'pkg-order';
    order.textContent = String(pos + 1);

    const name = document.createElement('span');
    name.className = 'pkg-name';
    name.textContent = file.name;
    name.title = file.name;

    const size = document.createElement('span');
    size.className = 'pkg-size';
    size.textContent = formatBytes(file.length || 0);

    const actions = document.createElement('div');
    actions.className = 'pkg-actions';
    const up = document.createElement('button');
    up.type = 'button';
    up.className = 'icon-btn';
    up.textContent = '▲';
    up.title = 'Monter';
    up.setAttribute('aria-label', 'Monter');
    up.disabled = pos === 0;
    up.addEventListener('click', function () {
      movePkg(pos, -1);
    });
    const down = document.createElement('button');
    down.type = 'button';
    down.className = 'icon-btn';
    down.textContent = '▼';
    down.title = 'Descendre';
    down.setAttribute('aria-label', 'Descendre');
    down.disabled = pos === pendingFiles.length - 1;
    down.addEventListener('click', function () {
      movePkg(pos, 1);
    });
    actions.appendChild(up);
    actions.appendChild(down);

    li.appendChild(order);
    li.appendChild(name);
    li.appendChild(size);
    li.appendChild(actions);
    list.appendChild(li);
  });
  updateActionButtons();
}

function movePkg(pos, delta) {
  const target = pos + delta;
  if (target < 0 || target >= pendingFiles.length) {
    return;
  }
  const tmp = pendingFiles[pos];
  pendingFiles[pos] = pendingFiles[target];
  pendingFiles[target] = tmp;
  renderPkgModal();
}

function cancelPkgModal() {
  closeModal('ModalPKG');
  if (pendingTorrent && pendingTorrent !== activeTorrent) {
    if (torrentClient) {
      try {
        torrentClient.remove(pendingTorrent);
      } catch (err) {
        /* torrent déjà retiré */
      }
    }
    setTorrentStatus('Torrent annulé.', false);
  }
  pendingTorrent = null;
  pendingFiles = [];
  updateActionButtons();
}

$('sendTorrent').addEventListener('click', function () {
  const ip = getPs4Ip();
  if (!isValidIPv4(ip)) {
    toast("Adresse IP de la PS4 invalide.", 'warning');
    $('PS4IP').focus();
    return;
  }
  const magnet = $('magnetLink').value.trim();
  if (!magnet) {
    toast('Collez un lien magnet.', 'warning');
    $('magnetLink').focus();
    return;
  }
  const torrentPort = parseInt($('torrentPortNumber').value, 10);
  if (!(torrentPort >= 1 && torrentPort <= 65535)) {
    toast('Port torrent invalide (1 à 65535).', 'warning');
    return;
  }
  if (!WebTorrent) {
    const msg = "Le module WebTorrent est introuvable. Exécutez « npm install » dans resources/app pour activer les torrents.";
    log(msg, 'error');
    toast(msg, 'error');
    setTorrentStatus(msg, true);
    return;
  }
  writeConfig({ ps4ip: ip });
  destroyActiveTorrent();
  pendingTorrent = null;
  pendingFiles = [];
  const client = ensureTorrentClient();
  setTorrentStatus('Récupération des métadonnées du torrent…', false);
  setTorrentBusy(true);

  let torrent;
  try {
    torrent = client.add(magnet);
  } catch (err) {
    setTorrentStatus('Lien magnet invalide : ' + err.message, true);
    setTorrentBusy(false);
    return;
  }

  let handled = false;
  const finishWaiting = function () {
    if (handled) {
      return;
    }
    handled = true;
    setTorrentBusy(false);
  };

  torrent.on('error', function (err) {
    if (handled) {
      return;
    }
    finishWaiting();
    const message = err && err.message ? err.message : String(err);
    setTorrentStatus('Erreur torrent : ' + message, true);
    log('Erreur torrent : ' + message, 'error');
    toast('Le torrent a échoué.', 'error');
    try {
      client.remove(torrent);
    } catch (e) {
      /* déjà retiré */
    }
  });

  torrent.on('warning', function (err) {
    log('Avertissement torrent : ' + (err && err.message ? err.message : err), 'warning');
  });

  const onReady = function () {
    if (handled) {
      return;
    }
    const pkgFiles = [];
    torrent.files.forEach(function (file, index) {
      if (/\.pkg$/i.test(file.name)) {
        pkgFiles.push({ index: index, name: file.name, length: file.length });
      }
    });
    if (!pkgFiles.length) {
      finishWaiting();
      setTorrentStatus('Aucun fichier .pkg trouvé dans ce torrent.', true);
      log('Aucun fichier .pkg trouvé dans le torrent.', 'error');
      toast('Aucun fichier PKG dans ce torrent.', 'warning');
      try {
        client.remove(torrent);
      } catch (e) {
        /* déjà retiré */
      }
      return;
    }
    finishWaiting();
    pendingTorrent = torrent;
    pendingFiles = pkgFiles;
    setTorrentStatus(pkgFiles.length + ' fichier(s) PKG trouvé(s) dans « ' + (torrent.name || 'torrent') + ' ».', false);
    log('Torrent prêt : ' + pkgFiles.length + ' fichier(s) PKG trouvé(s).', 'success');
    renderPkgModal();
    openModal('ModalPKG');
    updateTorrentProgress(torrent);
  };

  if (torrent.ready) {
    onReady();
  } else {
    torrent.on('ready', onReady);
  }
});

$('Valider').addEventListener('click', function () {
  const btn = this;
  const ip = getPs4Ip();
  if (!isValidIPv4(ip)) {
    toast("Adresse IP de la PS4 invalide.", 'warning');
    return;
  }
  if (!pendingTorrent || !pendingFiles.length) {
    closeModal('ModalPKG');
    return;
  }
  const torrentPort = parseInt($('torrentPortNumber').value, 10);
  if (!(torrentPort >= 1 && torrentPort <= 65535)) {
    toast('Port torrent invalide (1 à 65535).', 'warning');
    return;
  }
  btn.disabled = true;

  if (activeTorrentServer) {
    try {
      activeTorrentServer.close();
    } catch (err) {
      /* serveur déjà fermé */
    }
    activeTorrentServer = null;
  }

  const srv = pendingTorrent.createServer();
  let started = false;
  const onError = function (err) {
    if (started) {
      return;
    }
    started = true;
    btn.disabled = false;
    setTorrentStatus('Impossible de démarrer le serveur torrent sur le port ' + torrentPort + ' : ' + err.message, true);
    log('Erreur serveur torrent : ' + err.message, 'error');
    toast('Port torrent ' + torrentPort + ' indisponible.', 'error');
  };
  srv.once('error', onError);
  srv.listen(torrentPort, function () {
    if (started) {
      return;
    }
    started = true;
    activeTorrentServer = srv;
    activeTorrent = pendingTorrent;
    const localIp = localSelect.value;
    const urls = pendingFiles.map(function (file) {
      return 'http://' + localIp + ':' + torrentPort + '/' + file.index + '/' + encodeURIComponent(file.name);
    });
    const label = pendingFiles.map(function (file) {
      return file.name;
    }).join(', ');
    closeModal('ModalPKG');
    updateTorrentProgress(activeTorrent);
    startInstall({
      type: 'direct',
      packages: urls
    }, 'Torrent', label);
  });
});

/* ------------------------------ Modales ------------------------------ */

document.querySelectorAll('[data-close]').forEach(function (btn) {
  btn.addEventListener('click', function () {
    const id = btn.getAttribute('data-close');
    if (id === 'ModalPKG') {
      cancelPkgModal();
    } else {
      closeModal(id);
    }
  });
});

['ModalPKG', 'ModalTheme'].forEach(function (id) {
  $(id).addEventListener('click', function (ev) {
    if (ev.target === this) {
      if (id === 'ModalPKG') {
        cancelPkgModal();
      } else {
        closeModal(id);
      }
    }
  });
});

document.addEventListener('keydown', function (ev) {
  if (ev.key === 'Escape') {
    if ($('ModalPKG').classList.contains('open')) {
      cancelPkgModal();
    }
    if ($('ModalTheme').classList.contains('open')) {
      closeModal('ModalTheme');
    }
  }
});

ipcRenderer.on('ShowMyModal', openThemeModal);

/* ------------------------------- Démarrage ------------------------------- */

renderFileList();
loadSavedTasks();
renderTasks();
updateActionButtons();
initServer(parseInt($('portNumber').value, 10) || 8080);

checkPs4Status(false);
ps4CheckTimer = setInterval(function () {
  checkPs4Status(false);
}, 15000);

// Découverte automatique au démarrage (comme l'application de référence).
setTimeout(function () {
  discoverConsoles(3000).then(function (list) {
    if (list.length) {
      lastDevices = list;
      renderDevices(list);
      log(list.length + ' PS4 trouvée(s) sur le réseau.', 'success');
    }
  });
}, 800);

// Rafraîchissement automatique des tâches toutes les 2 secondes.
setInterval(refreshAllTasks, 2000);
setTimeout(refreshAllTasks, 1200);
