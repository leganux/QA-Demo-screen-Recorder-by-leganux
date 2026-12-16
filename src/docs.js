const fs = require('fs');

function esc(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmtDate(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString('es-MX', { dateStyle: 'medium', timeStyle: 'short' });
}

/** Ruta relativa desde docs/ hacia un archivo guardado como ruta relativa a la raíz del proyecto. */
function fromDocs(rootRelative) {
  return rootRelative ? `../${rootRelative}` : '';
}

function fallbackTitle(step) {
  if (step.type === 'human') return 'Intervención manual';
  if (step.type === 'finish') return 'Resultado final';
  const target = step.selector ? ` en «${step.selector.replace(/^(text|label|role)=/i, '')}»` : '';
  const labels = {
    click: 'Clic',
    type: 'Escribir',
    select: 'Seleccionar opción',
    check: 'Marcar casilla',
    uncheck: 'Desmarcar casilla',
    scroll: 'Desplazar la página',
    goto: 'Abrir página',
    upload: 'Subir archivo',
    wait: 'Esperar'
  };
  return `${labels[step.action] || step.action || 'Paso'}${target}`;
}

function fallbackDescription(step) {
  if (step.description) return step.description;
  if (step.type === 'human') return step.reason || 'Se requirió que una persona completara este paso manualmente.';
  if (step.reason) return step.reason;
  return '';
}

function renderIssueLines(lines = []) {
  if (!lines.length) return '';
  return `<details class="console" open><summary>Consola del navegador (${lines.length})</summary><pre>${esc(lines.join('\n'))}</pre></details>`;
}

/** Paso de manual de usuario: solo lo que se ve y se hace en pantalla, sin selectores ni jerga técnica. */
function renderStep(step, number) {
  const title = step.title || fallbackTitle(step);
  const description = fallbackDescription(step);
  const isHuman = step.type === 'human';
  const isFinish = step.type === 'finish';
  const isNote = step.type === 'note';
  const shot = fromDocs(step.screenshot);

  return `
    <article class="step${isNote ? ' note' : ''}${isHuman ? ' human' : ''}${isFinish ? ' finish' : ''}" id="step-${step.n}">
      <header><span class="num">${isFinish ? '✓' : number}</span><h3>${esc(title)}</h3></header>
      ${isHuman ? '<p class="badge">🙋 Este paso lo realiza la persona usuaria</p>' : ''}
      ${isNote ? '<p class="badge note-badge">📝 Nota</p>' : ''}
      ${description ? `<p class="desc">${esc(description)}</p>` : ''}
      ${step.screen ? `<p class="meta">Pantalla: ${esc(step.screen)}</p>` : ''}
      ${shot ? `<a href="${esc(shot)}" target="_blank" rel="noopener"><img loading="lazy" src="${esc(shot)}" alt="${esc(title)}"></a>` : ''}
      ${step.consoleErrors?.length ? `<p class="warn">⚠ Este paso funcionó, pero el navegador registró errores:</p>${renderIssueLines(step.consoleErrors)}` : ''}
    </article>`;
}

/** Incidencia para QA/desarrollo: aquí sí van elemento, error y consola. */
function renderIncident(group) {
  const e = group.first;
  const shot = fromDocs(e.errorScreenshot || e.screenshot);
  return `
    <article class="incident">
      <h3>⚠ ${esc(e.title || fallbackTitle(e))}${group.count > 1 ? ` <small>(ocurrió ${group.count} veces)</small>` : ''}</h3>
      ${e.description ? `<p class="desc">Se intentaba: ${esc(e.description)}</p>` : ''}
      <dl>
        ${e.url ? `<dt>Página</dt><dd><a href="${esc(e.url)}" target="_blank" rel="noopener">${esc(e.url)}</a></dd>` : ''}
        ${e.action ? `<dt>Acción</dt><dd><code>${esc(e.action)}</code></dd>` : ''}
        ${e.selector ? `<dt>Elemento</dt><dd><code>${esc(e.selector)}</code></dd>` : ''}
        <dt>Tipo</dt><dd><code>${esc(e.status)}</code></dd>
        <dt>Error</dt><dd>${esc(e.error)}</dd>
      </dl>
      ${renderIssueLines(e.consoleErrors)}
      ${shot ? `<a href="${esc(shot)}" target="_blank" rel="noopener"><img loading="lazy" src="${esc(shot)}" alt="Captura del error"></a>` : ''}
    </article>`;
}

function groupIncidents(errors) {
  const groups = [];
  for (const e of errors) {
    const last = groups[groups.length - 1];
    if (last && last.first.selector === e.selector && last.first.error === e.error && last.first.status === e.status) {
      last.count += 1;
    } else {
      groups.push({ first: e, count: 1 });
    }
  }
  return groups;
}

function isDocumentable(step) {
  if (step.type === 'human' && step.outcome !== 'aborted') return true;
  if (step.type === 'finish' || step.type === 'note') return true;
  return step.type === 'action' && step.status === 'executed' && step.action !== 'wait';
}

function renderRun(project, run) {
  const runSteps = project.steps.filter((s) => s.run === run.id);
  // Si el CAPTCHA siguió visible y se pausó varias veces seguidas, se documenta una sola vez.
  const steps = runSteps.filter((s, i) => {
    if (!isDocumentable(s)) return false;
    const next = runSteps[i + 1];
    return !(s.type === 'human' && s.kind === 'captcha' && next?.type === 'human' && next.kind === 'captcha');
  });
  let counter = 0;
  const body = steps.map((s) => renderStep(s, s.type === 'finish' ? '✓' : (counter += 1))).join('\n');

  const statusText = {
    completed: '✅ Completada',
    aborted: '⏹ Detenida por el usuario',
    incomplete: '⚠️ Incompleta',
    running: '⏳ En curso'
  }[run.status] || run.status;

  const errors = project.steps.filter((s) => s.run === run.id && s.type === 'error');
  const errorBlock = errors.length
    ? `<details class="errors"><summary>🔧 Incidencias técnicas para QA / desarrollo (${errors.length})</summary>${groupIncidents(errors)
        .map(renderIncident)
        .join('')}</details>`
    : '';

  return `
  <section class="run" id="run-${run.id}">
    <h2>${run.name ? esc(run.name) : run.mode === 'manual' ? `Sesión de uso ${run.id}` : `Actividad ${run.id}`}</h2>
    ${run.prompt ? `<p class="prompt">${run.mode === 'manual' ? esc(run.prompt) : `«${esc(run.prompt)}»`}</p>` : ''}
    <p class="meta">${statusText} · ${esc(fmtDate(run.startedAt))}${run.reason ? ` · ${esc(run.reason)}` : ''}</p>
    ${body || '<p class="meta">Sin pasos documentados todavía.</p>'}
    ${errorBlock}
  </section>`;
}

function buildHtml(project) {
  const videos = project.videos
    .map(
      (v, i) => `
      <figure>
        <video controls preload="metadata" playsinline src="${esc(fromDocs(v.file))}"></video>
        <figcaption>Grabación ${i + 1} · ${esc(fmtDate(v.createdAt))} · <a href="${esc(fromDocs(v.file))}" download>Descargar .webm</a></figcaption>
      </figure>`
    )
    .join('');

  const toc = project.runs
    .map((r) => `<li><a href="#run-${r.id}">${r.name ? esc(r.name) : `${r.mode === 'manual' ? 'Sesión de uso' : 'Actividad'} ${r.id}`}${r.prompt ? `: ${esc(r.prompt.length > 90 ? `${r.prompt.slice(0, 90)}…` : r.prompt)}` : ''}</a></li>`)
    .join('');

  return `<!doctype html>
<html lang="es">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(project.name)} · Documentación</title>
<style>
  :root { --bg:#f6f7fb; --card:#fff; --text:#1c2333; --muted:#667085; --accent:#3b5bdb; --border:#e3e6ef; --warn:#b54708; --warnbg:#fff4e5; }
  * { box-sizing: border-box; }
  body { margin:0; background:var(--bg); color:var(--text); font:16px/1.55 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif; }
  main { max-width:980px; margin:0 auto; padding:32px 20px 80px; }
  h1 { margin:0 0 4px; font-size:2rem; }
  h2 { margin:40px 0 4px; font-size:1.35rem; border-bottom:2px solid var(--border); padding-bottom:6px; }
  h3 { margin:0; font-size:1.05rem; }
  a { color:var(--accent); }
  code { background:#eef0f7; padding:1px 6px; border-radius:5px; font-size:.85em; word-break:break-all; }
  .meta { color:var(--muted); font-size:.9rem; margin:4px 0 12px; word-break:break-word; }
  .prompt { font-size:1.05rem; margin:8px 0 2px; font-style:italic; }
  nav, .videos { background:var(--card); border:1px solid var(--border); border-radius:12px; padding:14px 20px; margin-top:20px; }
  nav ul { margin:6px 0 0; padding-left:20px; }
  .videos figure { margin:12px 0 0; }
  .videos video { width:100%; border-radius:8px; background:#000; }
  figcaption { color:var(--muted); font-size:.85rem; margin-top:4px; }
  .step { background:var(--card); border:1px solid var(--border); border-radius:12px; padding:16px 20px; margin:16px 0; box-shadow:0 1px 2px rgba(16,24,40,.04); }
  .step header { display:flex; gap:12px; align-items:center; margin-bottom:6px; }
  .num { flex:none; width:30px; height:30px; border-radius:50%; background:var(--accent); color:#fff; display:grid; place-items:center; font-weight:700; font-size:.9rem; }
  .step.human { border-color:#f5c27a; background:var(--warnbg); }
  .step.human .num { background:var(--warn); }
  .step.note { border-left:4px solid var(--accent); }
  .note-badge { background:#e7ecff; color:var(--accent); }
  .step.finish .num { background:#12b76a; }
  .badge { display:inline-block; margin:0 0 6px; padding:2px 10px; border-radius:999px; background:#fde6c4; color:var(--warn); font-size:.8rem; font-weight:600; }
  .desc { margin:6px 0 10px; }
  .note { margin:6px 0; color:var(--warn); font-size:.9rem; }
  .tech { color:var(--muted); font-size:.82rem; margin:10px 0 0; }
  .step img { width:100%; max-height:560px; object-fit:contain; object-position:top; border:1px solid var(--border); border-radius:8px; background:#fafbff; }
  .errors { margin-top:24px; }
  .errors > summary { cursor:pointer; font-weight:600; color:var(--warn); }
  .incident { background:#fff7f5; border:1px solid #f4c7bd; border-radius:12px; padding:14px 18px; margin:12px 0; }
  .incident h3 small { color:var(--muted); font-weight:400; }
  .incident dl { display:grid; grid-template-columns:90px 1fr; gap:4px 12px; margin:8px 0; font-size:.9rem; }
  .incident dt { color:var(--muted); } .incident dd { margin:0; word-break:break-word; }
  .warn { color:var(--warn); font-size:.9rem; margin:10px 0 4px; }
  .console summary { cursor:pointer; color:var(--muted); font-size:.85rem; }
  pre { background:#1c2333; color:#e6e9f5; padding:10px 12px; border-radius:8px; overflow:auto; font-size:.78rem; max-height:200px; }
  footer { margin-top:48px; color:var(--muted); font-size:.8rem; text-align:center; }
  @media print { body { background:#fff; } .step { break-inside:avoid; box-shadow:none; } video { display:none; } }
</style>
</head>
<body>
<main>
  <h1>${esc(project.name)}</h1>
  <p class="meta">Documentación generada automáticamente · ${esc(fmtDate(new Date().toISOString()))}${
    project.startUrl ? ` · Sitio: <a href="${esc(project.startUrl)}" target="_blank" rel="noopener">${esc(project.startUrl)}</a>` : ''
  }</p>
  ${toc ? `<nav><strong>Contenido</strong><ul>${toc}</ul></nav>` : ''}
  <div class="videos"><strong>Videos</strong>${videos || '<p class="meta">El video aparece aquí cuando la sesión termina y el navegador se cierra (Enter vacío o q). Si el proceso sigue en ejecución, aún no existe.</p>'}</div>
  ${project.runs.map((run) => renderRun(project, run)).join('\n')}
  <footer>Browser Agent Recorder · manual generado automáticamente. Los datos técnicos solo aparecen en «Incidencias».</footer>
</main>
</body>
</html>`;
}

async function generateDocs(project) {
  await fs.promises.mkdir(project.paths.docsDir, { recursive: true });
  const tmp = `${project.paths.docsIndex}.tmp`;
  await fs.promises.writeFile(tmp, buildHtml(project), 'utf8');
  await fs.promises.rename(tmp, project.paths.docsIndex);
  return project.paths.docsIndex;
}

module.exports = { generateDocs };
