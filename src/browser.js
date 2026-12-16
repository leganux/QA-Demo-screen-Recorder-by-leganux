const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');
const { timestampForFilename } = require('./utils');
const { writeJsonAtomic } = require('./project');

const MAX_RELAUNCHES = 3;

function safeSerialize(arg) {
  try {
    if (arg == null) return String(arg);
    if (typeof arg === 'string') return arg;
    return JSON.stringify(arg);
  } catch {
    return '[Unserializable value]';
  }
}

/**
 * Captura errores de consola / página / red de todas las pestañas.
 * Siempre los guarda en memoria (para anotarlos en la documentación de cada paso) y,
 * si está habilitado, también en un archivo de log por ejecución.
 */
function createBrowserErrorLog({ logsDir, enabled = true } = {}) {
  const logFilePath = enabled && logsDir ? path.join(logsDir, `browser-errors-${timestampForFilename()}.log`) : '';
  const stream = logFilePath ? fs.createWriteStream(logFilePath, { flags: 'a' }) : null;
  const buffer = [];

  const write = (line) => {
    buffer.push(line);
    if (buffer.length > 200) buffer.shift();
    if (stream) stream.write(`[${new Date().toISOString()}] ${line}\n`);
  };
  if (stream) stream.write(`[${new Date().toISOString()}] === Browser error log started ===\n`);

  return {
    logFilePath,
    /** Devuelve (y limpia) lo ocurrido desde la última llamada. */
    drain() {
      return buffer.splice(0);
    },
    attach(page) {
      page.on('console', (msg) => {
        if (msg.type() === 'error') write(`[console.error] ${safeSerialize(msg.text())}`);
      });
      page.on('pageerror', (error) => write(`[pageerror] ${error?.message || String(error)}`));
      page.on('requestfailed', (request) => {
        write(`[requestfailed] ${request.method()} ${request.url()} :: ${request.failure()?.errorText || 'unknown'}`);
      });
      page.on('response', (response) => {
        try {
          if (response.status() >= 400) write(`[http ${response.status()}] ${response.request().method()} ${response.url()}`);
        } catch {
          // ignore
        }
      });
    },
    stop: async () => {
      if (!stream) return;
      stream.write(`[${new Date().toISOString()}] === Browser error log finished ===\n`);
      await new Promise((resolve) => stream.end(resolve));
    }
  };
}

async function readStorageState(file) {
  try {
    return JSON.parse(await fs.promises.readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Sesión de navegador de un proyecto.
 * - Perfil persistente en <proyecto>/session (cookies, localStorage, etc.).
 * - Además exporta storage-state.json en cada paso, para recuperar también las cookies de sesión
 *   (las que no tienen caducidad y Chrome descarta al cerrarse) y retomar en la siguiente ejecución.
 * - Si el navegador se cierra solo, se vuelve a abrir con la sesión y en la última URL.
 */
async function createBrowserSession({ project, viewport, headless = false, clearCache = false, enableBrowserErrorLog = true }) {
  const { paths } = project;

  if (clearCache) {
    console.log('[Browser] Borrando sesión guardada del proyecto (--clear-cache)...');
    await fs.promises.rm(paths.sessionDir, { recursive: true, force: true }).catch(() => {});
    await fs.promises.rm(paths.storageStatePath, { force: true }).catch(() => {});
  }

  const errorLog = createBrowserErrorLog({ logsDir: paths.logsDir, enabled: enableBrowserErrorLog });
  if (errorLog.logFilePath) console.log(`[Browser] Log de errores del navegador: ${errorLog.logFilePath}`);

  const videos = [];
  let context = null;
  let activePage = null;
  let closed = true;
  let relaunches = 0;
  let closing = false;
  const contextHooks = []; // se re-aplican si el navegador se reabre
  const closeListeners = [];

  function trackPage(page) {
    errorLog.attach(page);
    const video = page.video();
    if (video && !videos.includes(video)) videos.push(video);
    activePage = page; // una pestaña nueva (popup / target=_blank) pasa a ser la activa
    page.once('close', () => {
      if (activePage === page) activePage = null;
    });
  }

  async function restoreStorage(ctx) {
    const saved = await readStorageState(paths.storageStatePath);
    if (!saved) return;

    const nowSec = Date.now() / 1000;
    const cookies = (saved.cookies || []).filter((c) => c.expires === -1 || c.expires > nowSec);
    if (cookies.length) {
      await ctx.addCookies(cookies).catch((error) => console.warn(`[Browser] No se pudieron restaurar cookies: ${error.message}`));
    }

    const origins = (saved.origins || []).filter((o) => o.localStorage?.length);
    if (origins.length) {
      await ctx.addInitScript((list) => {
        try {
          const found = list.find((o) => o.origin === window.location.origin);
          if (!found) return;
          for (const { name, value } of found.localStorage) {
            if (window.localStorage.getItem(name) === null) window.localStorage.setItem(name, value);
          }
        } catch {
          // ignore
        }
      }, origins);
    }

    console.log(`[Browser] Sesión restaurada: ${cookies.length} cookies, ${origins.length} orígenes con localStorage.`);
  }

  async function launch() {
    console.log(`[Browser] Abriendo navegador (perfil persistente: ${paths.sessionDir})...`);
    let ctx;
    try {
      ctx = await chromium.launchPersistentContext(paths.sessionDir, {
        headless,
        // Las señales (Ctrl+C / SIGTERM) las maneja app.js para cerrar ordenadamente:
        // si Playwright cerrara el navegador por su cuenta se perdería la sesión y el video.
        handleSIGINT: false,
        handleSIGTERM: false,
        handleSIGHUP: false,
        slowMo: 50,
        viewport,
        recordVideo: { dir: paths.videosDir, size: viewport }
      });
    } catch (error) {
      throw new Error(
        `No se pudo abrir el navegador: ${error.message}. ` +
          'Si hay otra ventana de este proyecto abierta (de una ejecución anterior), ciérrala e inténtalo de nuevo.'
      );
    }

    context = ctx;
    closed = false;
    ctx.on('close', () => {
      if (context !== ctx) return;
      closed = true;
      if (!closing) closeListeners.forEach((fn) => fn());
    });
    ctx.on('page', trackPage);

    await restoreStorage(ctx);
    for (const hook of contextHooks) await hook(ctx);
    ctx.pages().forEach(trackPage);
    if (!ctx.pages().length) trackPage(await ctx.newPage());
  }

  async function saveSession() {
    if (!context || closed) return;
    try {
      const state = await context.storageState();
      await writeJsonAtomic(paths.storageStatePath, state, 0o600);
    } catch (error) {
      console.warn(`[Browser] No se pudo guardar la sesión: ${error.message}`);
    }
  }

  async function getPage() {
    if (closed || !context) {
      if (closing) throw new Error('El navegador se está cerrando');
      if (relaunches >= MAX_RELAUNCHES) {
        relaunches = 0; // permite reintentar cuando el usuario decida continuar
        throw new Error('El navegador se cerró varias veces seguidas');
      }
      relaunches += 1;
      console.warn(
        `[Browser] El navegador se cerró inesperadamente. Reabriendo con la sesión guardada (${relaunches}/${MAX_RELAUNCHES})...`
      );
      await launch();
      const target = project.lastUrl || project.startUrl;
      if (target) await goto(target);
      return activePage;
    }

    if (activePage && !activePage.isClosed()) return activePage;

    const open = context.pages().filter((p) => !p.isClosed());
    if (open.length) {
      activePage = open[open.length - 1];
      return activePage;
    }

    console.warn('[Browser] No quedan pestañas abiertas. Abriendo una nueva en la última URL...');
    const page = await context.newPage();
    activePage = page;
    const target = project.lastUrl || project.startUrl;
    if (target) await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
    return page;
  }

  async function goto(url) {
    const page = await getPage();
    console.log(`[Browser] Abriendo URL: ${url}`);
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {});
    return page;
  }

  /** Cierra todo y devuelve las rutas (temporales) de los videos grabados. */
  async function close() {
    closing = true;
    await saveSession();
    await errorLog.stop().catch(() => {});

    if (context && !closed) {
      console.log('[Browser] Cerrando navegador...');
      await context.close().catch(() => {});
    }

    const files = [];
    for (const video of videos) {
      const file = await video.path().catch(() => '');
      if (file && fs.existsSync(file)) files.push(file);
    }
    return files;
  }

  await launch();
  /** Registra algo que debe aplicarse al contexto actual y a los que se abran después. */
  async function addContextHook(fn) {
    contextHooks.push(fn);
    if (context && !closed) await fn(context);
  }

  return { getPage, goto, saveSession, close, addContextHook, onClose: (fn) => closeListeners.push(fn), drainIssues: () => errorLog.drain(), isOpen: () => !closed };
}

module.exports = { createBrowserSession };
