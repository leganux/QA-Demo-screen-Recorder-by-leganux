const path = require('path');
const { saveProject, relToRoot, maskSensitiveValue } = require('./project');
const { generateDocs } = require('./docs');
const { truncate, timestampForFilename } = require('./utils');

const NOISE_RE = /favicon\.ico|net::ERR_ABORTED|ERR_BLOCKED_BY_CLIENT/i;
const END_RE = /^(q|quit|salir|exit|terminar|fin)$/i;

/**
 * Script que corre DENTRO de cada página (se inyecta con addInitScript).
 * Observa lo que hace la persona y se lo manda al proceso con window.__qaRecord. No altera la página,
 * salvo un recuadro rojo de ~1s alrededor del elemento usado para que salga marcado en la captura.
 */
function pageRecorder() {
  if (window.__qaRecInstalled) return;
  window.__qaRecInstalled = true;

  const isTop = window.top === window;
  const clean = (t) => String(t || '').replace(/\s+/g, ' ').trim();
  const sensitiveRe = /pass|contrase|pwd|secret|token|cvv|otp|tarjeta|card/i;
  const lastSent = new WeakMap();
  let lastEnterAt = 0;
  let lastUserInputAt = 0;
  let lastFocused = null;

  const send = (ev) => {
    try {
      ev.screen = clean((document.querySelector('h1, h2') || {}).innerText || document.title).slice(0, 80);
      ev.pageTitle = clean(document.title).slice(0, 120);
      ev.top = isTop;
      if (window.__qaRecord) window.__qaRecord(ev);
    } catch {
      // nunca debe romper la página
    }
  };

  const isTextField = (el) =>
    el &&
    ((el.tagName === 'INPUT' && !['button', 'submit', 'reset', 'image', 'checkbox', 'radio', 'file', 'range', 'color'].includes((el.type || '').toLowerCase())) ||
      el.tagName === 'TEXTAREA' ||
      el.isContentEditable);

  const fieldLabel = (el) => {
    const byLabels = el.labels && el.labels[0] ? clean(el.labels[0].innerText) : '';
    const labelledBy = el.getAttribute('aria-labelledby');
    const byAria = labelledBy ? clean(labelledBy.split(' ').map((id) => (document.getElementById(id) || {}).innerText).join(' ')) : '';
    return (
      clean(el.getAttribute('aria-label')) || byLabels || byAria || clean(el.placeholder) || clean(el.title) || clean(el.name) || clean(el.id) || ''
    ).slice(0, 80);
  };

  const selectorOf = (el) => {
    if (el.id) return `#${CSS.escape(el.id)}`;
    const name = el.getAttribute && el.getAttribute('name');
    if (name) return `${el.tagName.toLowerCase()}[name="${name}"]`;
    const cls = [...(el.classList || [])].slice(0, 2).join('.');
    return cls ? `${el.tagName.toLowerCase()}.${cls}` : el.tagName.toLowerCase();
  };

  const flash = (el) => {
    if (!isTop || !el || !el.getBoundingClientRect) return;
    try {
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height) return;
      const box = document.createElement('div');
      box.style.cssText = `position:fixed;z-index:2147483647;pointer-events:none;border:3px solid #e03131;border-radius:6px;box-shadow:0 0 0 4px rgba(224,49,49,.25);left:${r.left - 4}px;top:${r.top - 4}px;width:${r.width + 8}px;height:${r.height + 8}px`;
      document.documentElement.appendChild(box);
      setTimeout(() => box.remove(), 1000);
    } catch {
      // ignore
    }
  };

  function emitField(el) {
    const type = (el.type || '').toLowerCase();
    const label = fieldLabel(el);
    const base = { label, selector: selectorOf(el) };

    if (type === 'checkbox' || type === 'radio') {
      flash(el);
      return send({ ...base, type: 'toggle', checked: el.checked, radio: type === 'radio' });
    }
    if (el.tagName === 'SELECT') {
      flash(el);
      const opt = el.options[el.selectedIndex];
      return send({ ...base, type: 'select', value: clean(opt ? opt.text : el.value).slice(0, 80) });
    }
    if (type === 'file') {
      flash(el);
      return send({ ...base, type: 'upload', value: [...(el.files || [])].map((f) => f.name).join(', ') });
    }

    const value = el.isContentEditable ? clean(el.innerText) : el.value;
    if (lastSent.get(el) === value) return;
    lastSent.set(el, value);
    const sensitive = type === 'password' || sensitiveRe.test(`${label} ${el.name} ${el.id} ${el.autocomplete}`);
    flash(el);
    send({ ...base, type: 'type', sensitive, value: sensitive ? '' : String(value).slice(0, 200), empty: !value });
  }

  // Si la persona escribió en un campo y pasa directo a otra cosa, ese texto se registra primero.
  function flushActive() {
    const el = document.activeElement;
    if (!isTextField(el)) return;
    const value = el.isContentEditable ? clean(el.innerText) : el.value;
    if (lastSent.has(el) ? lastSent.get(el) !== value : value !== '') emitField(el);
  }

  const clickable = (el) =>
    el.closest('button, a, [role="button"], [role="link"], [role="menuitem"], [role="tab"], summary, input[type="submit"], input[type="button"], [onclick], label') || el;

  document.addEventListener(
    'mousedown',
    (e) => {
      if (!e.isTrusted || e.button !== 0 || !(e.target instanceof Element)) return;
      flushActive();
      const field = e.target.closest('input, textarea, select, [contenteditable="true"]');
      if (field) return; // los campos se registran al cambiar su valor
      const el = clickable(e.target);
      if (el.tagName === 'LABEL' && el.control) return; // el cambio del checkbox/radio se registra solo
      const tag = el.tagName.toLowerCase();
      const role = el.getAttribute('role');
      const kind = tag === 'a' || role === 'link' ? 'link' : tag === 'button' || role === 'button' || ['submit', 'button'].includes(el.type) ? 'button' : role === 'tab' ? 'tab' : role === 'menuitem' ? 'menu' : 'other';
      const img = el.querySelector && el.querySelector('img[alt]');
      const text = clean(el.getAttribute('aria-label') || el.innerText || el.value || el.title || (img && img.alt) || '').slice(0, 80);
      flash(el);
      send({ type: 'click', kind, text, selector: selectorOf(el) });
    },
    true
  );

  const markInput = (e) => {
    if (e.isTrusted) lastUserInputAt = Date.now();
  };
  document.addEventListener('pointerdown', markInput, true);
  document.addEventListener('keydown', markInput, true);
  document.addEventListener(
    'focusin',
    (e) => {
      const el = e.target;
      if (!e.isTrusted || !isTextField(el) || el === lastFocused || Date.now() - lastUserInputAt > 800) return;
      lastFocused = el;
      flash(el);
      send({ type: 'focus', label: fieldLabel(el), selector: selectorOf(el) });
    },
    true
  );

  document.addEventListener('change', (e) => e.isTrusted && e.target instanceof Element && emitField(e.target), true);
  document.addEventListener(
    'focusout',
    (e) => {
      const el = e.target;
      if (!e.isTrusted || !isTextField(el)) return;
      if (!lastSent.has(el) && !(el.isContentEditable ? clean(el.innerText) : el.value)) return; // entró y salió sin escribir
      emitField(el);
    },
    true
  );
  document.addEventListener(
    'keydown',
    (e) => {
      if (!e.isTrusted || e.key !== 'Enter') return;
      lastEnterAt = Date.now();
      if (isTextField(e.target) && e.target.tagName !== 'TEXTAREA') {
        const label = fieldLabel(e.target);
        flushActive();
        send({ type: 'enter', label });
      }
    },
    true
  );
  window.addEventListener('pagehide', flushActive, true);
}

function quote(text) {
  return `«${text}»`;
}

/** Convierte un evento crudo en título y descripción de manual de usuario (sin IA, instantáneo). */
function describeEvent(ev) {
  const name = ev.label || 'sin nombre';
  switch (ev.type) {
    case 'click': {
      const noun = { button: 'el botón', link: 'el enlace', tab: 'la pestaña', menu: 'la opción del menú', other: 'el elemento' }[ev.kind] || 'el elemento';
      if (!ev.text) return { title: 'Hacer clic', description: `Hacemos clic en ${noun === 'el elemento' ? 'un elemento de la pantalla' : `${noun} (sin texto visible)`}.` };
      return { title: `Pulsar ${quote(ev.text)}`, description: `Pulsamos ${noun} ${quote(ev.text)}.` };
    }
    case 'type':
      if (ev.sensitive) return { title: `Escribir ${quote(name)}`, description: `Escribimos el dato confidencial en el campo ${quote(name)} (no se muestra aquí).` };
      if (ev.empty) return { title: `Vaciar ${quote(name)}`, description: `Dejamos vacío el campo ${quote(name)}.` };
      return { title: `Escribir en ${quote(name)}`, description: `Escribimos ${quote(truncate(ev.value, 80))} en el campo ${quote(name)}.` };
    case 'toggle':
      return ev.radio
        ? { title: `Elegir ${quote(name)}`, description: `Seleccionamos la opción ${quote(name)}.` }
        : { title: `${ev.checked ? 'Marcar' : 'Desmarcar'} ${quote(name)}`, description: `${ev.checked ? 'Marcamos' : 'Desmarcamos'} la casilla ${quote(name)}.` };
    case 'select':
      return { title: `Elegir ${quote(ev.value)}`, description: `En la lista ${quote(name)} elegimos ${quote(ev.value)}.` };
    case 'upload':
      return { title: 'Adjuntar archivo', description: `Seleccionamos el archivo ${quote(ev.value)} en ${quote(name)}.` };
    case 'focus':
      return { title: `Ir al campo ${quote(name)}`, description: `Nos situamos en el campo ${quote(name)}.` };
    case 'enter':
      return { title: 'Confirmar con Enter', description: `Pulsamos Enter en el campo ${quote(name)} para continuar.` };
    default:
      return { title: 'Acción', description: '' };
  }
}

/**
 * Modo manual: la persona usa el sitio; la app solo documenta.
 * Por cada acción guarda captura (en segundo plano), descripción legible y, aparte, errores de consola/red.
 * Termina con "q" en la terminal / botón de la UI, o al cerrar la ventana del navegador.
 */
async function runManualSession({ session, project, gate, run }) {
  const shotsDir = project.paths.screenshotsDir;
  let counter = 0;
  let lastStep = null;
  let lastNavigation = { url: '', at: 0 };
  let ending = false;
  let lastInteractionAt = 0;
  const seenIssues = new Set();
  const pendingShots = new Set();
  let active = 0;
  const waiting = [];

  // --- guardado con debounce: la persona puede ir más rápido que el disco ---
  let saveTimer = null;
  const flush = async () => {
    clearTimeout(saveTimer);
    saveTimer = null;
    await saveProject(project).catch(() => {});
    await generateDocs(project).catch((error) => console.warn(`[Docs] ${error.message}`));
  };
  const scheduleSave = () => {
    if (!saveTimer) saveTimer = setTimeout(flush, 800);
  };

  function addStep(entry) {
    const n = (project.steps[project.steps.length - 1]?.n || 0) + 1;
    const step = { n, run: run.id, timestamp: new Date().toISOString(), source: 'manual', ...entry };
    project.steps.push(step);
    counter += 1;
    scheduleSave();
    return step;
  }

  // --- capturas en segundo plano, hasta 3 a la vez ---
  async function withSlot(fn) {
    if (active >= 3) await new Promise((resolve) => waiting.push(resolve));
    active += 1;
    try {
      return await fn();
    } finally {
      active -= 1;
      waiting.shift()?.();
    }
  }

  function snap(page, step) {
    if (!page || page.isClosed()) return;
    const file = path.join(shotsDir, `manual-${String(step.n).padStart(3, '0')}-${timestampForFilename()}.jpg`);
    const job = withSlot(() => page.screenshot({ path: file, type: 'jpeg', quality: 75, timeout: 8000 }))
      .then(() => {
        step.screenshot = relToRoot(project, file);
        scheduleSave();
      })
      .catch(() => {})
      .finally(() => pendingShots.delete(job));
    pendingShots.add(job);
  }

  // --- eventos de la página ---
  async function onEvent(source, ev) {
    if (ending || !ev || !ev.type) return;
    const page = source.page;
    const { title, description } = describeEvent(ev);
    const value = ev.type === 'type' || ev.type === 'select' ? maskSensitiveValue({ selector: ev.selector, value: ev.value, title: ev.label }) : ev.value || '';

    const step = addStep({
      type: 'action',
      status: 'executed',
      action: ev.type,
      selector: ev.selector || '',
      value: truncate(value || '', 200),
      title,
      description,
      screen: ev.screen,
      pageTitle: ev.pageTitle,
      url: (() => {
        try {
          return page.url();
        } catch {
          return '';
        }
      })()
    });
    lastStep = step;
    lastInteractionAt = Date.now();
    snap(page, step);
    console.log(`[Manual] #${counter} ${title}`);
  }

  async function recordNavigation(page, url) {
    if (ending || !/^https?:/i.test(url)) return;
    const now = Date.now();
    // Misma URL: solo cuenta si la persona hizo algo (las recargas automáticas no se documentan).
    if (url === lastNavigation.url && (now - lastInteractionAt > 5000 || now - lastNavigation.at < 2000)) return;
    lastNavigation = { url, at: now };
    project.lastUrl = url;

    // El paso se crea ya (para conservar el orden real) y se completa cuando carga la pantalla.
    const step = addStep({ type: 'action', status: 'executed', action: 'navigate', title: 'Abrir una pantalla', description: '', url });
    lastStep = step;

    await page.waitForLoadState('load', { timeout: 15000 }).catch(() => {});
    if (page.isClosed()) return;
    const heading = await page
      .evaluate(() => (document.querySelector('h1, h2') || {}).innerText || document.title || '')
      .catch(() => '');
    const name = truncate(String(heading).replace(/\s+/g, ' ').trim() || (await page.title().catch(() => '')) || url, 70);
    step.title = `Abrir «${name}»`;
    step.description = `La aplicación muestra la pantalla «${name}».`;
    step.screen = name;
    scheduleSave();
    await page.waitForTimeout(350).catch(() => {}); // deja terminar de pintar
    snap(page, step);
    console.log(`[Manual] ${step.title}`);
  }

  function watchNavigation(page) {
    page.on('framenavigated', (frame) => {
      if (frame === page.mainFrame()) recordNavigation(page, frame.url()).catch(() => {});
    });
  }

  // --- errores de consola / red como incidencias de QA ---
  async function collectIssues() {
    // Cada error distinto se anota una vez, y sin captura: las capturas son solo por acciones de la persona.
    const lines = session.drainIssues().filter((l) => {
      if (NOISE_RE.test(l)) return false;
      const key = l.replace(/\?\S*/g, '').replace(/\d+/g, '#');
      if (seenIssues.has(key)) return false;
      seenIssues.add(key);
      return true;
    });
    if (!lines.length) return;
    const page = browserClosed ? null : await session.getPage().catch(() => null);
    const step = addStep({
      type: 'error',
      status: 'console_error',
      error: `${lines.length} error(es) en el navegador. Primero: ${truncate(lines[0], 220)}`,
      consoleErrors: lines.slice(-12),
      title: lastStep ? `Ocurrió después de: ${lastStep.title}` : 'Error del navegador',
      description: lastStep?.description || '',
      selector: lastStep?.selector || '',
      url: page && !page.isClosed() ? page.url() : lastStep?.url || ''
    });
    console.warn(`[Manual] ⚠ Incidencia: ${step.error}`);
  }

  // --- enganche al contexto (también cuando el navegador se reabre) ---
  await session.addContextHook(async (ctx) => {
    await ctx.exposeBinding('__qaRecord', (source, ev) => onEvent(source, ev));
    await ctx.addInitScript(pageRecorder);
    ctx.on('page', watchNavigation);
    // Páginas que ya estaban abiertas: no pasan por addInitScript, así que se inyecta a mano
    // y se documenta la pantalla en la que se empieza.
    for (const page of ctx.pages()) {
      watchNavigation(page);
      for (const frame of page.frames()) await frame.evaluate(pageRecorder).catch(() => {});
      recordNavigation(page, page.url()).catch(() => {});
    }
  });

  const issuesTimer = setInterval(() => collectIssues().catch(() => {}), 1000);
  const sessionTimer = setInterval(() => session.saveSession().catch(() => {}), 5000);

  let browserClosed = false;
  const closedPromise = new Promise((resolve) =>
    session.onClose(() => {
      browserClosed = true;
      resolve('browser_closed');
    })
  );

  console.log('\n[Manual] 🎥 Grabando. Usa el sitio con normalidad: cada acción se documenta con captura.');
  console.log('[Manual]    • Escribe un texto aquí y Enter → se agrega como nota a la documentación');
  console.log('[Manual]    • q + Enter (o cierra la ventana del navegador) → terminar y guardar todo');
  console.log('[Manual-RECORDING] activo');

  // Espera el fin: línea "q", cierre del navegador, o interrupción.
  const reason = await Promise.race([
    closedPromise,
    (async () => {
      while (!gate.isAborted()) {
        const line = await gate.prompt('');
        if (line === null) return 'input_closed';
        if (END_RE.test(line)) return 'user_finished';
        if (line) session.activity?.();
        if (line === '__SHOT__') {
          const page = browserClosed ? null : await session.getPage().catch(() => null);
          const shot = addStep({ type: 'action', status: 'executed', action: 'screenshot', title: 'Captura de pantalla', description: 'Captura tomada manualmente.', screen: lastStep?.screen || '' });
          snap(page, shot);
          console.log('[Manual] 📸 Captura manual');
        } else if (line) {
          const page = browserClosed ? null : await session.getPage().catch(() => null);
          const note = addStep({ type: 'note', status: 'note', title: 'Nota', description: line, screen: lastStep?.screen || '' });
          snap(page, note);
          console.log(`[Manual] 📝 Nota agregada: ${truncate(line, 80)}`);
        }
      }
      return 'aborted';
    })()
  ]);

  ending = true;
  clearInterval(issuesTimer);
  clearInterval(sessionTimer);
  if (!browserClosed) await collectIssues().catch(() => {});
  await Promise.race([Promise.allSettled([...pendingShots]), new Promise((r) => setTimeout(r, 10000))]);
  await flush();

  const total = project.steps.filter((s) => s.run === run.id && s.source === 'manual' && s.type !== 'error').length;
  return {
    ok: true,
    reason: `Grabación manual finalizada (${reason === 'browser_closed' ? 'se cerró el navegador' : 'terminada por el usuario'}): ${total} acciones documentadas.`,
    steps: total
  };
}

module.exports = { runManualSession, describeEvent };
