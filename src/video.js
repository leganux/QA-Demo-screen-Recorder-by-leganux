// Grabador de video pausable. El recordVideo de Playwright no se puede pausar, así que se toman
// los cuadros por CDP (screencast) y se codifican con el mismo ffmpeg que instala Playwright:
// mientras está en pausa simplemente no se escriben cuadros.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const FPS = 25;
const IDLE_MS = 5000;

function findFfmpeg() {
  const exe = { darwin: 'ffmpeg-mac', linux: 'ffmpeg-linux', win32: 'ffmpeg-win64.exe' }[process.platform];
  const fallback =
    process.platform === 'darwin'
      ? path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright')
      : process.platform === 'win32'
        ? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'ms-playwright')
        : path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'ms-playwright');
  const root = process.env.PLAYWRIGHT_BROWSERS_PATH || fallback;
  try {
    const dirs = fs.readdirSync(root).filter((d) => /^ffmpeg-\d+$/.test(d)).sort().reverse();
    for (const dir of dirs) {
      for (const name of [exe, process.platform === 'linux' ? 'ffmpeg-linux-arm64' : exe]) {
        const file = name && path.join(root, dir, name);
        if (!file || !fs.existsSync(file)) continue;
        // no todas las versiones traen el mismo encoder (unas VP8, otras solo VP9)
        const out = String(spawnSync(file, ['-hide_banner', '-encoders'], { timeout: 10000 }).stdout || '');
        if (/^\s*V\S*\s+libvpx\s/m.test(out)) return { file, codec: 'libvpx' };
        if (/^\s*V\S*\s+libvpx-vp9\s/m.test(out)) return { file, codec: 'libvpx-vp9' };
      }
    }
  } catch {
    // sin carpeta de navegadores
  }
  return null;
}

/** Función que corre en la página: avisa (máx. 2 veces por segundo) cuando la persona hace algo. */
function activityProbe() {
  if (window.__qaActivityInstalled) return;
  window.__qaActivityInstalled = true;
  let last = 0;
  const ping = (e) => {
    if (!e.isTrusted || Date.now() - last < 500) return;
    last = Date.now();
    if (window.__qaActivity) window.__qaActivity();
  };
  for (const type of ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart', 'input', 'focus', 'focusin']) {
    window.addEventListener(type, ping, { capture: true, passive: true });
  }
}

function createVideoRecorder({ dir, size }) {
  const ffmpeg = findFfmpeg();
  if (!ffmpeg) return null;

  const width = size.width - (size.width % 2);
  const height = size.height - (size.height % 2);
  const tracks = [];
  let idlePause = false;
  let lastActivity = Date.now();
  let paused = false;

  function activity() {
    lastActivity = Date.now();
    if (paused) {
      paused = false;
      console.log('[Video] ▶ Grabación reanudada');
    }
  }

  function isPaused() {
    if (!paused && idlePause && Date.now() - lastActivity >= IDLE_MS) {
      paused = true;
      console.log(`[Video] ⏸ Sin interacción por ${IDLE_MS / 1000}s: grabación en pausa (se retoma al volver a usar el navegador)`);
    }
    return paused;
  }

  async function attachPage(ctx, page) {
    const file = path.join(dir, `raw-${Date.now()}-${tracks.length}.webm`);
    const proc = spawn(
      ffmpeg.file,
      ['-loglevel', 'error', '-f', 'image2pipe', '-avioflags', 'direct', '-fpsprobesize', '0', '-probesize', '32', '-analyzeduration', '0',
        '-c:v', 'mjpeg', '-i', 'pipe:0', '-y', '-an', '-r', String(FPS), '-c:v', ffmpeg.codec, '-qmin', '0', '-qmax', '50', '-crf', '8',
        '-deadline', 'realtime', '-speed', '8', '-b:v', '1M', '-threads', '1',
        '-vf', `pad=${width}:${height}:0:0:gray,crop=${width}:${height}:0:0`, file],
      { stdio: ['pipe', 'ignore', 'ignore'], detached: process.platform !== 'win32' } // que Ctrl+C no lo mate antes de cerrar el archivo
    );
    let frame = null;
    let timer = null;
    let finished = null;
    proc.stdin.on('error', () => {});
    const exited = new Promise((resolve) => {
      proc.once('close', resolve);
      proc.once('error', resolve);
    });

    let last = Date.now();
    let owed = 0;
    const tick = () => {
      const now = Date.now();
      if (frame && !isPaused() && proc.stdin.writable) {
        owed += ((now - last) * FPS) / 1000;
        // si el encoder se atrasa, no se acumulan cuadros en memoria
        for (; owed >= 1 && proc.stdin.writableLength < 32 * 1024 * 1024; owed -= 1) proc.stdin.write(frame);
      }
      last = now;
    };

    const track = {
      file,
      stop() {
        if (!finished) {
          clearInterval(timer);
          if (frame && proc.stdin.writable) proc.stdin.write(frame);
          proc.stdin.end();
          finished = Promise.race([exited, new Promise((r) => setTimeout(r, 15000))]);
        }
        return finished;
      }
    };
    tracks.push(track);
    page.once('close', () => track.stop());

    try {
      const cdp = await ctx.newCDPSession(page);
      cdp.on('Page.screencastFrame', ({ data, sessionId }) => {
        frame = Buffer.from(data, 'base64');
        cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => {});
      });
      await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 80, maxWidth: width, maxHeight: height });
      if (!finished) timer = setInterval(tick, 1000 / FPS);
    } catch (error) {
      console.warn(`[Video] No se pudo grabar esta pestaña: ${error.message}`);
    }
  }

  return {
    async attachContext(ctx) {
      await ctx.exposeBinding('__qaActivity', activity);
      await ctx.addInitScript(activityProbe);
      ctx.on('page', (page) => attachPage(ctx, page));
      for (const page of ctx.pages()) {
        for (const f of page.frames()) await f.evaluate(activityProbe).catch(() => {});
        await attachPage(ctx, page);
      }
    },
    activity,
    setIdlePause(value) {
      idlePause = Boolean(value);
      activity(); // la cuenta de 5s empieza ahora; al desactivar, se reanuda
    },
    async stop() {
      await Promise.all(tracks.map((t) => t.stop()));
      return tracks.map((t) => t.file).filter((f) => fs.existsSync(f));
    }
  };
}

module.exports = { createVideoRecorder };
