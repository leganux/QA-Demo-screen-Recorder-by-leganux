// Versión app (Mac / Linux / Windows): envuelve la interfaz web en una ventana,
// guarda la configuración en ~/.documentator/config.json y prepara Chromium de Playwright.
const { app, BrowserWindow, Menu, shell } = require('electron');
const { spawn } = require('child_process');
const fs = require('fs');
const net = require('net');
const path = require('path');
const os = require('os');

const ROOT = path.join(__dirname, '..');
const HOME_DIR = path.join(os.homedir(), '.documentator');
const BROWSERS_DIR = path.join(HOME_DIR, 'browsers');

// En Linux (AppImage) el sandbox de Chromium suele fallar sin permisos de root; la app solo carga su propia interfaz local.
if (process.platform === 'linux') {
  app.commandLine.appendSwitch('no-sandbox');
  // En varias distros/drivers (p. ej. Zorin) la composición por GPU deja la ventana en blanco o transparente.
  if (process.env.DOCUMENTATOR_GPU !== '1') app.disableHardwareAcceleration();
}

process.env.DOCUMENTATOR_APP = '1';
process.env.PLAYWRIGHT_BROWSERS_PATH = BROWSERS_DIR;
fs.mkdirSync(HOME_DIR, { recursive: true, mode: 0o700 });

let splash = null;
let win = null;
let webChild = null;
let quitting = false;

function splashLog(text) {
  console.log(text);
  if (splash && !splash.isDestroyed()) {
    splash.webContents.executeJavaScript(`window.__log(${JSON.stringify(String(text).slice(0, 300))})`).catch(() => {});
  }
}

function createSplash() {
  splash = new BrowserWindow({ width: 520, height: 260, frame: false, resizable: false, show: true, backgroundColor: '#0b1020' });
  const html = `<body style="margin:0;background:#0b1020;color:#e8ecff;font-family:-apple-system,Segoe UI,sans-serif;padding:28px">
    <h2 style="margin:0 0 6px">Documentator</h2>
    <p style="margin:0 0 14px;color:#9aa6d6">Preparando todo para el primer uso…</p>
    <pre id="l" style="font-size:12px;color:#9aa6d6;white-space:pre-wrap;height:130px;overflow:hidden;margin:0"></pre>
    <script>window.__log=t=>{const e=document.getElementById('l');e.textContent+=t+'\\n';e.scrollTop=e.scrollHeight}</script></body>`;
  splash.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
}

// Ejecuta un script de Node usando el propio binario de la app como Node.
function runNode(args, { onLine } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: HOME_DIR,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    const feed = (chunk) =>
      String(chunk)
        .split(/\r?\n/)
        .filter(Boolean)
        .forEach((l) => onLine && onLine(l));
    child.stdout.on('data', feed);
    child.stderr.on('data', feed);
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`salió con código ${code}`))));
  });
}

function chromiumInstalled() {
  try {
    const { chromium } = require('playwright');
    const exe = chromium.executablePath();
    return Boolean(exe) && fs.existsSync(exe);
  } catch {
    return false;
  }
}

async function ensureChromium() {
  if (chromiumInstalled()) return;
  splashLog('Descargando Chromium para Playwright (solo la primera vez, ~150 MB)…');
  const cli = path.join(path.dirname(require.resolve('playwright/package.json')), 'cli.js');
  await runNode([cli, 'install', 'chromium'], { onLine: splashLog });
  if (!chromiumInstalled()) throw new Error('Chromium no quedó instalado');
  splashLog('Chromium listo ✔');
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function startWebServer(port) {
  return new Promise((resolve, reject) => {
    webChild = spawn(process.execPath, [path.join(ROOT, 'src', 'web.js')], {
      cwd: HOME_DIR,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', WEB_PORT: String(port), WEB_HOST: '127.0.0.1' },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let ready = false;
    const onData = (chunk) => {
      const text = String(chunk);
      process.stdout.write(text);
      if (!ready && text.includes('Interfaz lista')) {
        ready = true;
        resolve();
      }
    };
    webChild.stdout.on('data', onData);
    webChild.stderr.on('data', (c) => process.stderr.write(c));
    webChild.on('error', reject);
    webChild.on('close', (code) => {
      webChild = null;
      if (!ready) reject(new Error(`El servidor interno terminó (código ${code})`));
      else if (!quitting) app.quit();
    });
  });
}

function stopWebServer() {
  if (webChild) {
    try {
      webChild.kill('SIGTERM'); // web.js detiene la grabación en curso y guarda todo
    } catch {}
  }
}

function createMainWindow(url) {
  win = new BrowserWindow({ width: 1180, height: 860, title: 'Documentator', icon: path.join(ROOT, 'build', 'icon.png'), backgroundColor: '#0b1020', webPreferences: { contextIsolation: true } });
  win.loadURL(url);
  win.webContents.setWindowOpenHandler(({ url: target }) => {
    if (target.startsWith(url)) return { action: 'allow' }; // documentación/video local, en ventana propia
    shell.openExternal(target);
    return { action: 'deny' };
  });
  win.on('closed', () => (win = null));
}

app.whenReady().then(async () => {
  if (process.platform === 'darwin' && app.dock) app.dock.setIcon(path.join(ROOT, 'build', 'icon.png'));
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(process.platform === 'darwin' ? [{ role: 'appMenu' }] : []),
    { role: 'fileMenu' },
    { role: 'editMenu' },
    { role: 'viewMenu' },
    { role: 'windowMenu' }
  ]));
  createSplash();
  try {
    await ensureChromium();
    splashLog('Iniciando interfaz…');
    const port = await freePort();
    await startWebServer(port);
    createMainWindow(`http://127.0.0.1:${port}`);
    if (splash && !splash.isDestroyed()) splash.close();
  } catch (error) {
    splashLog(`❌ ${error.message}`);
    const { dialog } = require('electron');
    await dialog.showMessageBox({ type: 'error', title: 'Documentator', message: 'No se pudo iniciar la app', detail: error.message });
    app.quit();
  }
});

app.on('before-quit', () => {
  quitting = true;
  stopWebServer();
});
app.on('window-all-closed', () => app.quit());
