const config = require('./config');
const { parseCliArgs } = require('./utils');
const { createBrowserSession } = require('./browser');
const { finalizeVideos } = require('./recorder');
const { runAgent } = require('./agent');
const { createGate } = require('./human');
const { loadProject, saveProject, relToRoot } = require('./project');
const { generateDocs } = require('./docs');
const { runManualSession } = require('./manual');
const { enrichManualSteps } = require('./enrich');

function printUsage() {
  console.log('Uso:');
  console.log('node src/app.js --project="Mi sistema" --url="https://mi-sistema.com" --prompt="Regístrate con estos datos..."');
  console.log('Si no envías --project, --url o --prompt, el programa te los pedirá en consola.');
  console.log('Retomar un proyecto: usa el mismo --project; se restaura la sesión (cookies) y la última URL.');
  console.log('Modo manual (tú usas el sitio, la app documenta): --mode=manual  (--prompt es opcional: describe la sesión)');
  console.log('Opcional: --clear-cache=true borra la sesión guardada del proyecto antes de iniciar');
  console.log('Opcional: --human-cursor=true|false  --browser-error-log=true|false');
}

function truthy(...values) {
  return values.some((v) => v === true || String(v || '').toLowerCase() === 'true');
}

function isValidUrl(value) {
  try {
    // eslint-disable-next-line no-new
    new URL(value);
    return true;
  } catch {
    return false;
  }
}

async function askUntil(gate, question, { validate = () => true, errorText = 'Valor inválido.', defaultValue = '' } = {}) {
  while (true) {
    const answer = await gate.prompt(question);
    if (answer === null) throw new Error('No hay entrada interactiva para pedir los datos faltantes');
    const value = answer || defaultValue;
    if (value && validate(value)) return value;
    console.log(errorText);
  }
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2));
  const clearCache = truthy(args['clear-cache'], args.clearCache);
  const humanCursor =
    args['human-cursor'] == null && args.humanCursor == null
      ? config.enableHumanCursor
      : truthy(args['human-cursor'], args.humanCursor);
  const browserErrorLog =
    args['browser-error-log'] == null && args.browserErrorLog == null
      ? config.enableBrowserErrorLog
      : truthy(args['browser-error-log'], args.browserErrorLog);

  const gate = createGate();
  const interactive = Boolean(process.stdin.isTTY);

  // Un error suelto nunca debe tumbar el proceso ni cerrar el navegador.
  process.on('unhandledRejection', (reason) => console.error(`[App] Promesa rechazada sin manejar: ${reason?.message || reason}`));
  process.on('uncaughtException', (error) => console.error(`[App] Excepción sin manejar: ${error?.stack || error}`));

  const onSignal = (signal) => {
    if (gate.isAborted()) {
      console.log(`\n[App] ${signal} otra vez: salida inmediata.`);
      process.exit(130);
    }
    console.log(`\n[App] ${signal} recibido: cerrando ordenadamente y guardando sesión y documentación...`);
    gate.abort();
  };
  process.on('SIGINT', () => onSignal('SIGINT'));
  process.on('SIGTERM', () => onSignal('SIGTERM'));

  console.log('[App] Browser Agent Recorder');

  let project;
  let session;
  let currentRun = null;
  let exitCode = 0;

  try {
    // 1) Proyecto
    const projectName =
      (typeof args.project === 'string' && args.project.trim()) ||
      (await askUntil(gate, 'Nombre del proyecto: ', { errorText: 'El nombre no puede estar vacío.' }));

    project = await loadProject(projectName);
    if (project.isNew) {
      console.log(`[App] Proyecto nuevo "${project.name}" -> ${project.paths.root}`);
    } else {
      const done = project.steps.filter((s) => s.type === 'action' && s.status === 'executed').length;
      console.log(`[App] Retomando proyecto "${project.name}": ${project.runs.length} actividad(es), ${done} paso(s) documentados.`);
      if (project.lastUrl) console.log(`[App] Última URL visitada: ${project.lastUrl}`);
    }

    // 2) URL (si el proyecto ya existe, Enter acepta la última URL visitada)
    const suggestedUrl = project.lastUrl || project.startUrl;
    let url = typeof args.url === 'string' ? args.url.trim() : '';
    if (!url) {
      url = suggestedUrl && !interactive
        ? suggestedUrl
        : await askUntil(gate, `URL${suggestedUrl ? ` [Enter = ${suggestedUrl}]` : ''}: `, {
            validate: isValidUrl,
            errorText: 'URL inválida (incluye https://).',
            defaultValue: suggestedUrl
          });
    }
    if (!isValidUrl(url)) {
      printUsage();
      throw new Error(`URL inválida: ${url}`);
    }
    if (!project.startUrl) project.startUrl = url;

    // 3) Modo y prompt
    let mode = String(args.mode || '').toLowerCase();
    if (!['agent', 'manual'].includes(mode)) {
      mode = 'agent';
      if (!args.mode && !args.prompt && interactive) {
        const choice = await gate.prompt('Modo: [1] Agente IA (la IA maneja el sitio)  [2] Manual (tú lo usas, la app documenta)  [1]: ');
        if (choice === '2' || /^man/i.test(choice || '')) mode = 'manual';
      }
    }

    let prompt =
      (typeof args.prompt === 'string' && args.prompt.trim()) ||
      (mode === 'manual'
        ? ''
        : await askUntil(gate, 'Instrucción para el agente (qué debe hacer y documentar): ', { errorText: 'La instrucción no puede estar vacía.' }));

    let sessionName = typeof args.session === 'string' ? args.session.trim() : '';
    if (!sessionName && interactive) sessionName = (await gate.prompt('Nombre de la sesión (Enter para omitir): ')) || '';
    const view = String(args.view || '').toLowerCase() === 'mobile' ? 'mobile' : 'full';
    const screenMatch = /^(\d{3,5})x(\d{3,5})$/.exec(String(args.screen || ''));
    const screen = screenMatch ? { width: Number(screenMatch[1]), height: Number(screenMatch[2]) } : null;

    await saveProject(project);

    // 4) Navegador con la sesión del proyecto
    session = await createBrowserSession({
      project,
      viewport: config.viewport,
      view,
      screen,
      headless: config.headless,
      clearCache,
      enableBrowserErrorLog: browserErrorLog
    });
    gate.onHumanWait((waiting) => session.setIdlePause(waiting));
    await session.goto(url);

    // 5) Actividades: tras cada una, si hay terminal, se puede dar la siguiente sin cerrar nada.
    while (prompt || mode === 'manual') {
      currentRun = { id: (project.runs[project.runs.length - 1]?.id || 0) + 1, name: sessionName, prompt, mode, startedAt: new Date().toISOString(), status: 'running' };
      project.runs.push(currentRun);
      await saveProject(project);
      await generateDocs(project);
      console.log(`\n[App] ▶ ${mode === 'manual' ? 'Sesión manual' : 'Actividad'} ${currentRun.id}${prompt ? `: ${prompt}` : ''}`);

      // Manual: el video se pausa tras 5s sin interacción. Agente: solo mientras espera a la persona.
      session.setIdlePause(mode === 'manual');
      let result;
      try {
        result =
          mode === 'manual'
            ? await runManualSession({ session, project, gate, run: currentRun })
            : await runAgent({ session, project, gate, run: currentRun, prompt, maxSteps: config.maxSteps, enableHumanCursor: humanCursor });
      } catch (error) {
        console.error(`[App] Error en la actividad (el navegador sigue abierto): ${error.message}`);
        result = { ok: false, reason: error.message, steps: 0 };
      }

      if (mode === 'manual') {
        try {
          await enrichManualSteps({ project, run: currentRun });
        } catch (error) {
          console.warn(`[App] No se pudo mejorar la redacción con IA: ${error.message}`);
        }
      }

      currentRun.status = result.ok ? 'completed' : result.aborted ? 'aborted' : 'incomplete';
      currentRun.reason = result.reason || '';
      currentRun.finishedAt = new Date().toISOString();
      await saveProject(project);
      await generateDocs(project);
      await session.saveSession();

      console.log(
        result.ok
          ? `[App] ✅ Actividad ${currentRun.id} completada en ${result.steps} pasos. ${result.reason}`
          : `[App] ⚠️ Actividad ${currentRun.id} terminó sin completarse: ${result.reason}`
      );
      currentRun = null;

      if (mode === 'manual' || gate.isAborted() || !interactive) break;

      session.setIdlePause(true);
      const next = await gate.prompt('\nSiguiente instrucción para este proyecto (Enter o q para terminar y guardar): ');
      if (!next || /^(q|quit|salir|exit|terminar)$/i.test(next)) break;
      prompt = next;
      sessionName = (await gate.prompt('Nombre de la sesión (Enter para omitir): ')) || '';
    }
  } catch (error) {
    console.error(`[App] Error general: ${error.message}`);
    exitCode = 1;
  } finally {
    if (currentRun) {
      currentRun.status = 'aborted';
      currentRun.finishedAt = new Date().toISOString();
    }

    if (session) {
      try {
        const rawVideos = await session.close();
        const finals = await finalizeVideos(rawVideos, project.paths.videosDir, 'sesion');
        const createdAt = new Date().toISOString();
        const runIds = project.runs.filter((r) => r.startedAt).map((r) => r.id);
        for (const file of finals) project.videos.push({ file: relToRoot(project, file), createdAt, runIds });
      } catch (error) {
        console.error(`[App] No fue posible cerrar/guardar los videos: ${error.message}`);
        exitCode = 1;
      }
    }

    if (project) {
      try {
        await saveProject(project);
        const docsPath = await generateDocs(project);
        console.log(`\n[App] 📄 Documentación: ${docsPath}`);
        console.log(`[App] 📁 Proyecto (sesión, videos, capturas, logs): ${project.paths.root}`);
        console.log('[App] La próxima vez usa el mismo nombre de proyecto para retomar con la sesión guardada.');
      } catch (error) {
        console.error(`[App] No se pudo guardar el proyecto/documentación: ${error.message}`);
        exitCode = 1;
      }
    }

    gate.close();
    console.log('[App] Proceso finalizado.');
    process.exitCode = exitCode;
  }
}

main();
