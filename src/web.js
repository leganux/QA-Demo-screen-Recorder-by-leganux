const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const config = require('./config');
const { slugify } = require('./project');
const userConfig = require('./user-config');

const HOST = process.env.WEB_HOST || '127.0.0.1';
const PORT = Number.parseInt(process.env.WEB_PORT || '8787', 10);

const uiPath = path.join(__dirname, 'web-ui.html');

const state = {
  status: 'idle',
  startedAt: '',
  finishedAt: '',
  pid: null,
  logs: [],
  process: null,
  lastRunArgs: null,
  projectSlug: '',
  humanReason: '',
  mode: 'agent'
};

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webm': 'video/webm',
  '.json': 'application/json; charset=utf-8',
  '.log': 'text/plain; charset=utf-8'
};

function nowIso() {
  return new Date().toISOString();
}

function appendLog(line) {
  const entry = `[${nowIso()}] ${line}`;
  state.logs.push(entry);
  if (state.logs.length > 1500) {
    state.logs = state.logs.slice(-1500);
  }
}

function setStatus(status) {
  state.status = status;
}

function sendJson(res, code, data) {
  const body = JSON.stringify(data);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}

function sendText(res, code, data, contentType = 'text/plain; charset=utf-8') {
  res.writeHead(code, {
    'Content-Type': contentType,
    'Content-Length': Buffer.byteLength(data)
  });
  res.end(data);
}

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 1_000_000) {
        reject(new Error('Payload demasiado grande'));
      }
    });
    req.on('end', () => resolve(raw));
    req.on('error', reject);
  });
}

function parseBoolean(value, fallback = false) {
  if (value == null || value === '') return fallback;
  const normalized = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  return fallback;
}

function isActive() {
  return Boolean(state.process) && (state.status === 'running' || state.status === 'waiting_human');
}

function ensureNotRunning() {
  return !isActive();
}

function buildArgs(payload) {
  const args = [];

  const project = String(payload.project || '').trim();
  const url = String(payload.url || '').trim();
  const prompt = String(payload.prompt || '').trim();

  if (!project) {
    throw new Error('El nombre del proyecto es requerido');
  }

  // Si el proyecto ya existe y no se envía URL, la app retoma la última URL visitada.
  if (!url && !fs.existsSync(path.join(config.projectsDir, slugify(project), 'project.json'))) {
    throw new Error('La URL es requerida para un proyecto nuevo');
  }

  const mode = String(payload.mode || 'agent').toLowerCase() === 'manual' ? 'manual' : 'agent';
  if (mode === 'agent' && !prompt) {
    throw new Error('El prompt es requerido');
  }

  args.push('--project', project);
  if (url) args.push('--url', url);
  args.push(`--mode=${mode}`);
  const session = String(payload.session || '').trim();
  if (!session) throw new Error('El nombre de la sesión es requerido');
  args.push('--session', session);
  args.push(`--view=${payload.view === 'mobile' ? 'mobile' : 'full'}`);
  if (/^\d{3,5}x\d{3,5}$/.test(String(payload.screen || ''))) args.push(`--screen=${payload.screen}`);
  if (prompt) args.push('--prompt', prompt);

  if (parseBoolean(payload.clearCache, false)) {
    args.push('--clear-cache=true');
  }

  if (payload.humanCursor != null && payload.humanCursor !== '') {
    args.push(`--human-cursor=${parseBoolean(payload.humanCursor, true)}`);
  }

  if (payload.browserErrorLog != null && payload.browserErrorLog !== '') {
    args.push(`--browser-error-log=${parseBoolean(payload.browserErrorLog, true)}`);
  }

  return args;
}

function startRun(payload) {
  if (!ensureNotRunning()) {
    throw new Error('Ya hay una ejecución en curso');
  }

  const args = buildArgs(payload);
  state.logs = [];
  state.startedAt = nowIso();
  state.finishedAt = '';
  state.lastRunArgs = args;
  state.projectSlug = slugify(payload.project);
  state.humanReason = '';
  state.mode = args.includes('--mode=manual') ? 'manual' : 'agent';
  setStatus('running');

  appendLog(`[Web] Iniciando ejecución CLI con args: ${args.join(' ')}`);

  const child = spawn(process.execPath, [path.join(__dirname, 'app.js'), ...args], {
    cwd: process.cwd(),
    env: process.env,
    stdio: ['pipe', 'pipe', 'pipe']
  });
  child.stdin.on('error', () => {});

  state.process = child;
  state.pid = child.pid;

  child.stdout.on('data', (chunk) => {
    String(chunk)
      .split(/\r?\n/)
      .map((line) => line.trimEnd())
      .filter(Boolean)
      .forEach((line) => {
        appendLog(`[STDOUT] ${line}`);
        if (line.startsWith('[HUMAN_NEEDED]')) {
          state.humanReason = line.replace('[HUMAN_NEEDED]', '').trim();
          setStatus('waiting_human');
        } else if (line.startsWith('[HUMAN_RESUMED]') && state.status === 'waiting_human') {
          state.humanReason = '';
          setStatus('running');
        }
      });
  });

  child.stderr.on('data', (chunk) => {
    String(chunk)
      .split(/\r?\n/)
      .map((line) => line.trimEnd())
      .filter(Boolean)
      .forEach((line) => appendLog(`[STDERR] ${line}`));
  });

  child.on('error', (error) => {
    appendLog(`[Web] Error en proceso hijo: ${error.message}`);
    setStatus('error');
    state.finishedAt = nowIso();
    state.process = null;
    state.pid = null;
  });

  child.on('close', (code, signal) => {
    if (signal) {
      appendLog(`[Web] Proceso terminado por señal: ${signal}`);
      setStatus('stopped');
    } else if (code === 0) {
      appendLog('[Web] Proceso finalizado correctamente.');
      setStatus('done');
    } else {
      appendLog(`[Web] Proceso finalizó con código ${code}.`);
      setStatus('error');
    }

    state.finishedAt = nowIso();
    state.process = null;
    state.pid = null;
  });

  return {
    ok: true,
    status: state.status,
    pid: state.pid,
    startedAt: state.startedAt
  };
}

function stopRun() {
  if (!isActive()) {
    return { ok: false, message: 'No hay ejecución activa' };
  }

  // SIGTERM = cierre ordenado: la app guarda sesión, videos y documentación antes de salir.
  appendLog('[Web] Solicitud de detención recibida. Enviando SIGTERM (cierre ordenado)...');
  const child = state.process;
  child.kill('SIGTERM');
  setTimeout(() => {
    if (state.process === child) {
      appendLog('[Web] El proceso no terminó a tiempo; forzando cierre.');
      child.kill('SIGKILL');
    }
  }, 30000);
  return { ok: true, message: 'Se solicitó detener la ejecución' };
}

function sendToChild(text) {
  if (!state.process || !state.process.stdin.writable) {
    return { ok: false, message: 'No hay ejecución activa' };
  }
  state.process.stdin.write(`${text.replace(/[\r\n]+/g, ' ')}\n`);
  return { ok: true };
}

function resumeRun(hint) {
  if (state.status !== 'waiting_human') {
    return { ok: false, message: 'El agente no está esperando intervención humana' };
  }
  appendLog(`[Web] Usuario pulsó continuar${hint ? ` con indicación: ${hint}` : ''}.`);
  return sendToChild(hint || '');
}

function addNote(text) {
  if (state.mode !== 'manual' || !isActive()) return { ok: false, message: 'Solo disponible durante una grabación manual' };
  const clean = String(text || '').trim();
  if (!clean) return { ok: false, message: 'La nota está vacía' };
  appendLog(`[Web] Nota agregada: ${clean}`);
  return sendToChild(/^(q|quit|salir|exit|terminar|fin)$/i.test(clean) ? `${clean}.` : clean);
}

function finishRun() {
  if (state.status !== 'waiting_human' && !(state.mode === 'manual' && isActive())) {
    return { ok: false, message: 'No hay nada que terminar en este momento' };
  }
  appendLog('[Web] Usuario pidió terminar y guardar.');
  return sendToChild('q');
}

async function serveProjectFile(req, res, pathname) {
  const root = path.resolve(config.projectsDir);
  const target = path.resolve(root, decodeURIComponent(pathname.replace(/^\/projects\//, '')));
  if (target !== root && !target.startsWith(root + path.sep)) {
    return sendJson(res, 403, { ok: false, error: 'Forbidden' });
  }
  // La sesión contiene cookies: nunca se sirve.
  if (/(^|[\\/])(session|storage-state\.json)([\\/]|$)/.test(path.relative(root, target))) {
    return sendJson(res, 403, { ok: false, error: 'Forbidden' });
  }
  try {
    const stat = await fs.promises.stat(target);
    const type = MIME[path.extname(target).toLowerCase()] || 'application/octet-stream';
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    if (range && stat.size) {
      // Los navegadores necesitan Range para reproducir/buscar en video.
      let start = range[1] === '' ? Math.max(stat.size - Number(range[2]), 0) : Number(range[1]);
      let end = range[1] === '' || range[2] === '' ? stat.size - 1 : Math.min(Number(range[2]), stat.size - 1);
      if (start > end || start >= stat.size) {
        res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
        return res.end();
      }
      res.writeHead(206, {
        'Content-Type': type,
        'Accept-Ranges': 'bytes',
        'Content-Range': `bytes ${start}-${end}/${stat.size}`,
        'Content-Length': end - start + 1
      });
      return fs.createReadStream(target, { start, end }).pipe(res);
    }
    res.writeHead(200, { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Content-Length': stat.size });
    return fs.createReadStream(target).pipe(res);
  } catch {
    return sendJson(res, 404, { ok: false, error: 'Not found' });
  }
}

function getPublicState() {
  return {
    status: state.status,
    startedAt: state.startedAt,
    finishedAt: state.finishedAt,
    pid: state.pid,
    logs: state.logs,
    lastRunArgs: state.lastRunArgs || [],
    mode: state.mode,
    appMode: userConfig.isAppMode(),
    projectSlug: state.projectSlug,
    humanReason: state.humanReason,
    docsUrl: state.projectSlug ? `/projects/${state.projectSlug}/docs/index.html` : ''
  };
}

// Solo lo compartible: documentación, capturas y videos. Nunca la sesión ni las cookies.
function sendProjectZip(res, name) {
  const slug = name.trim() ? slugify(name) : state.projectSlug;
  const root = slug ? path.join(config.projectsDir, slug) : '';
  if (!root || !fs.existsSync(path.join(root, 'project.json'))) {
    return sendJson(res, 404, { ok: false, error: 'No se encontró ese proyecto' });
  }
  const zip = new (require('yazl').ZipFile)();
  const add = (rel) => {
    const abs = path.join(root, rel);
    if (!fs.existsSync(abs)) return;
    for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
      const child = path.join(rel, entry.name);
      if (entry.isDirectory()) add(child);
      else if (entry.isFile() && !entry.name.startsWith('.') && !entry.name.endsWith('.tmp')) zip.addFile(path.join(root, child), `${slug}/${child.split(path.sep).join('/')}`);
    }
  };
  ['docs', 'screenshots', 'videos'].forEach(add);
  res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="${slug}.zip"` });
  zip.outputStream.pipe(res);
  zip.end();
  return undefined;
}

const server = http.createServer(async (req, res) => {
  const method = req.method || 'GET';
  const requestUrl = new URL(req.url || '/', `http://${HOST}:${PORT}`);

  if (method === 'GET' && requestUrl.pathname === '/') {
    const html = await fs.promises.readFile(uiPath, 'utf8');
    return sendText(res, 200, html, 'text/html; charset=utf-8');
  }

  if (method === 'GET' && requestUrl.pathname === '/api/status') {
    return sendJson(res, 200, getPublicState());
  }

  if (requestUrl.pathname === '/api/app-config') {
    if (!userConfig.isAppMode()) return sendJson(res, 404, { ok: false, error: 'Solo disponible en la versión app' });
    if (method === 'GET') return sendJson(res, 200, { ok: true, ...userConfig.getPublicConfig() });
    if (method === 'POST') {
      try {
        const raw = await readRequestBody(req);
        return sendJson(res, 200, { ok: true, ...userConfig.saveUserConfig(raw ? JSON.parse(raw) : {}) });
      } catch (error) {
        return sendJson(res, 400, { ok: false, error: error.message });
      }
    }
  }

  if (method === 'POST' && requestUrl.pathname === '/api/run') {
    try {
      const raw = await readRequestBody(req);
      const payload = raw ? JSON.parse(raw) : {};
      const result = startRun(payload);
      return sendJson(res, 200, result);
    } catch (error) {
      return sendJson(res, 400, { ok: false, error: error.message });
    }
  }

  if (method === 'GET' && requestUrl.pathname.startsWith('/projects/')) {
    return serveProjectFile(req, res, requestUrl.pathname);
  }

  if (method === 'POST' && requestUrl.pathname === '/api/continue') {
    const raw = await readRequestBody(req).catch(() => '');
    let hint = '';
    try {
      hint = String(JSON.parse(raw || '{}').hint || '').trim();
    } catch {
      hint = '';
    }
    const result = resumeRun(hint);
    return sendJson(res, result.ok ? 200 : 409, result);
  }

  if (method === 'POST' && requestUrl.pathname === '/api/note') {
    const raw = await readRequestBody(req).catch(() => '');
    let text = '';
    try {
      text = String(JSON.parse(raw || '{}').text || '');
    } catch {
      text = '';
    }
    const result = addNote(text);
    return sendJson(res, result.ok ? 200 : 409, result);
  }

  if (method === 'POST' && requestUrl.pathname === '/api/screenshot') {
    const child = state.process;
    if (!child || state.mode !== 'manual' || state.status !== 'running') {
      return sendJson(res, 409, { ok: false, error: 'No hay una grabación manual en curso' });
    }
    child.stdin.write('__SHOT__\n');
    return sendJson(res, 200, { ok: true });
  }

  if (method === 'POST' && requestUrl.pathname === '/api/open-folder') {
    fs.mkdirSync(config.projectsDir, { recursive: true });
    const cmd = { darwin: 'open', win32: 'explorer' }[process.platform] || 'xdg-open';
    const opener = spawn(cmd, [config.projectsDir], { detached: true, stdio: 'ignore' });
    opener.once('error', (error) => sendJson(res, 500, { ok: false, error: error.message }));
    opener.once('spawn', () => {
      opener.unref();
      sendJson(res, 200, { ok: true });
    });
    return undefined;
  }

  if (method === 'GET' && requestUrl.pathname === '/api/zip') {
    return sendProjectZip(res, requestUrl.searchParams.get('project') || '');
  }

  if (method === 'POST' && requestUrl.pathname === '/api/finish') {
    const result = finishRun();
    return sendJson(res, result.ok ? 200 : 409, result);
  }

  if (method === 'POST' && requestUrl.pathname === '/api/stop') {
    const result = stopRun();
    const code = result.ok ? 200 : 409;
    return sendJson(res, code, result);
  }

  return sendJson(res, 404, { ok: false, error: 'Not found' });
});

server.listen(PORT, HOST, () => {
  console.log(`[WebUI] Interfaz lista en: http://${HOST}:${PORT}`);
  console.log('[WebUI] Esta interfaz NO reemplaza la consola; puedes seguir usando npm run start');
});

// Cierre ordenado del servidor: si hay una grabación/ejecución en curso se le pide que
// guarde sesión, video y documentación antes de salir (útil al cerrar la app de escritorio).
let shuttingDown = false;
function shutdown() {
  if (shuttingDown) return process.exit(130);
  shuttingDown = true;
  const child = state.process;
  server.close();
  if (!child) return process.exit(0);
  console.log('[WebUI] Cerrando: guardando la ejecución en curso...');
  child.once('close', () => process.exit(0));
  try {
    child.kill('SIGTERM');
  } catch {
    process.exit(0);
  }
  setTimeout(() => {
    try {
      child.kill('SIGKILL');
    } catch {}
    process.exit(0);
  }, 30000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
