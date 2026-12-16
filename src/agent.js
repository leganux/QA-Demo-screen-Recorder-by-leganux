const fs = require('fs');
const path = require('path');
const OpenAI = require('openai');
const config = require('./config');
const { observePage } = require('./observer');
const { ACTIONS, executeAction, setupDialogHandler, handleTransientUi, detectCaptcha } = require('./actions');
const { actionSignature, extractJsonObject, truncate, timestampForFilename } = require('./utils');
const { saveProject, relToRoot, maskSensitiveValue } = require('./project');
const { generateDocs } = require('./docs');

const ALLOWED_ACTIONS = new Set(Object.values(ACTIONS));
const IGNORE_CAPTCHA_RE = /^(ignorar|ignore|skip|s)$/i;

function actionRequiresSelector(actionName) {
  return [ACTIONS.CLICK, ACTIONS.TYPE, ACTIONS.SELECT, ACTIONS.CHECK, ACTIONS.UNCHECK, ACTIONS.UPLOAD].includes(
    actionName
  );
}

function actionRequiresValue(actionName) {
  return [ACTIONS.SELECT, ACTIONS.UPLOAD].includes(actionName);
}

function createOpenAIClient() {
  if (!config.openAIApiKey) {
    throw new Error('Falta OPENAI_API_KEY en variables de entorno');
  }

  const options = { apiKey: config.openAIApiKey };
  if (config.openAIBaseUrl) options.baseURL = config.openAIBaseUrl;
  return new OpenAI(options);
}

function normalizeAction(rawAction) {
  const mapped = {
    thought: String(rawAction?.thought || '').trim(),
    action: String(rawAction?.action || '').toLowerCase().trim(),
    selector: String(rawAction?.selector || '').trim(),
    value: rawAction?.value == null ? '' : String(rawAction.value),
    reason: String(rawAction?.reason || '').trim(),
    // Campos pensados para la documentación legible por humanos.
    title: String(rawAction?.title || '').trim(),
    description: String(rawAction?.description || '').trim(),
    screen: String(rawAction?.screen || '').trim()
  };

  const aliases = {
    write: ACTIONS.TYPE,
    fill: ACTIONS.TYPE,
    input: ACTIONS.TYPE,
    navigate: ACTIONS.GOTO,
    done: ACTIONS.FINISH,
    complete: ACTIONS.FINISH,
    error: ACTIONS.FAIL,
    human: ACTIONS.ASK_HUMAN,
    askhuman: ACTIONS.ASK_HUMAN,
    'ask-human': ACTIONS.ASK_HUMAN
  };

  if (aliases[mapped.action]) mapped.action = aliases[mapped.action];

  if (!ALLOWED_ACTIONS.has(mapped.action)) {
    throw new Error(`Acción no permitida por el agente: ${mapped.action}`);
  }

  return mapped;
}

/** Historial compacto que ve la IA (incluye pasos de ejecuciones anteriores del mismo proyecto). */
function compactHistory(project) {
  return project.steps.slice(-20).map((s) => ({
    n: s.n,
    actividad: s.run,
    tipo: s.type,
    estado: s.status,
    accion: s.action,
    selector: s.selector,
    valor: s.value,
    titulo: s.title,
    url: s.url,
    error: s.error,
    nota: s.hint || (s.type === 'human' ? s.reason : '')
  }));
}

function buildUserPromptText({ prompt, step, maxSteps, state, lastError, project, humanHint, runId, avoid = [] }) {
  const previousObjectives = project.runs
    .filter((r) => r.id !== runId)
    .slice(-5)
    .map((r) => `Actividad ${r.id} (${r.status}): ${truncate(r.prompt, 200)}`);

  const pageSummary = {
    url: state.url,
    title: state.title,
    visibleText: truncate(state.visibleText, config.aiStateTextLimit),
    forms: state.forms.slice(0, 8),
    buttons: state.buttons.slice(0, 30),
    links: state.links.slice(0, 30),
    fields: state.fields.slice(0, 40),
    scroll: state.scroll
  };

  return [
    `Proyecto: ${project.name}`,
    previousObjectives.length ? `Actividades anteriores del proyecto:\n${previousObjectives.join('\n')}` : '',
    `Objetivo de esta actividad: ${prompt}`,
    `Paso actual: ${step}`,
    humanHint ? `INDICACIÓN DEL USUARIO (prioritaria, acaba de intervenir): ${humanHint}` : '',
    `Último error: ${lastError || 'ninguno'}`,
    avoid.length
      ? `ACCIONES QUE NO DEBES REPETIR en esta página (ya fallaron o ya las hiciste sin avanzar). Elige una RUTA ALTERNATIVA:\n- ${avoid.join('\n- ')}`
      : '',
    'Pasos ya ejecutados (JSON):',
    JSON.stringify(compactHistory(project), null, 2),
    'Estado actual de la página (JSON):',
    JSON.stringify(pageSummary, null, 2),
    'Con base en el objetivo, los pasos ya ejecutados y el estado actual, devuelve SOLO la siguiente acción en JSON estricto.'
  ]
    .filter(Boolean)
    .join('\n');
}

async function loadScreenshotAsDataUrl(screenshotPath) {
  if (!screenshotPath) return '';
  try {
    const imageBuffer = await fs.promises.readFile(screenshotPath);
    return `data:image/png;base64,${imageBuffer.toString('base64')}`;
  } catch (error) {
    console.warn(`[Agent] No se pudo adjuntar screenshot para visión: ${error.message}`);
    return '';
  }
}

const SYSTEM_INSTRUCTION = [
  'Eres un agente de automatización de navegador que además DOCUMENTA lo que hace para que lo lea una persona.',
  'Debes elegir SOLO la siguiente acción para avanzar el objetivo de la actividad actual.',
  'Considera los pasos ya ejecutados (incluidos los de actividades anteriores) para no perder contexto ni repetir trabajo.',
  'Si hay screenshot adjunta, úsala para inferir qué botón/campo corresponde; no dependas solo del selector textual.',
  'Responde únicamente JSON válido, sin markdown ni texto extra.',
  'Formato exacto:',
  '{"thought":"razonamiento interno breve","action":"click|type|select|check|uncheck|scroll|wait|goto|upload|ask_human|finish|fail","selector":"...","value":"...","reason":"...","title":"...","description":"...","screen":"..."}',
  'Campos de documentación (en español, lenguaje natural, SIN selectores ni términos técnicos):',
  '"title": título corto del paso, p.ej. "Llenar el formulario de registro".',
  '"description": 1-2 frases dirigidas a un usuario final que explican qué hace este paso y por qué, apoyándote en lo que se ve en pantalla (etiquetas, botones, mensajes).',
  '"screen": en pocas palabras qué pantalla/sección es y para qué sirve, p.ej. "Formulario de registro de cuenta".',
  'Usa action="ask_human" (con la explicación en "value") cuando se necesite a una persona: CAPTCHA o verificación anti-bot, códigos OTP/2FA, verificación por correo o SMS, contraseñas o datos que NO te dieron, pagos, selector de archivos del sistema, o cualquier cosa que no puedas hacer. NUNCA inventes credenciales ni intentes saltarte un CAPTCHA.',
  'Cada elemento trae "state": "visible" (se ve ahora), "fuera_de_pantalla" (existe, haz scroll antes) u "oculto" (existe pero no se ve: casi siempre está dentro de un menú/desplegable cerrado, p.ej. el avatar o nombre de usuario, un botón de hamburguesa o "Más"; ábrelo primero con click y luego usa el elemento). No intentes hacer click en elementos "oculto" directamente.',
  'Prefiere selectores por texto visible (role=button:Texto, role=link:Texto, text=Texto) o por id/name. No uses pseudo-selectores jQuery como :contains().',
  'Si una acción falló o se repitió sin cambiar la pantalla, NO la repitas: razona por qué (¿está oculto?, ¿falta scroll?, ¿hay un modal encima?, ¿faltan datos?) y prueba otra ruta (scroll, abrir menú, otro selector, goto a la URL directa). Si ya probaste varias rutas y nada funciona, usa ask_human.',
  'No hagas pasos extra que el objetivo no pide; si el objetivo ya se cumplió, usa finish.',
  'Si no puedes avanzar por otra causa, usa action="fail" y explica en reason.',
  'Usa action="finish" SOLO cuando compruebes en pantalla que el objetivo se cumplió (p.ej. mensaje de éxito o la página esperada).'
].join(' ');

async function askAIForNextAction(client, promptText, { step, screenshotDataUrl = '' } = {}) {
  console.log(`[Agent][Paso ${step}] Consultando a la IA para siguiente acción...`);
  let includeImage = Boolean(screenshotDataUrl);

  for (let attempt = 1; attempt <= config.aiMaxRetries + 1; attempt += 1) {
    try {
      const userContent = [{ type: 'text', text: promptText }];
      if (includeImage) userContent.push({ type: 'image_url', image_url: { url: screenshotDataUrl } });

      const completion = await client.chat.completions.create({
        model: config.aiModel,
        temperature: 0.1,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: SYSTEM_INSTRUCTION },
          { role: 'user', content: userContent }
        ]
      });

      const raw = completion.choices?.[0]?.message?.content || '';
      const parsed = extractJsonObject(raw);
      if (!parsed) throw new Error('No se pudo parsear JSON de la IA');

      const normalized = normalizeAction(parsed);
      console.log(
        `[Agent][Paso ${step}] IA -> acción=${normalized.action}, selector=${normalized.selector || 'n/a'}, value=${normalized.value ? '[con valor]' : 'n/a'}`
      );
      return normalized;
    } catch (error) {
      const message = String(error?.message || error || 'Error desconocido');

      if (includeImage && /image|vision|multimodal|content/i.test(message)) {
        includeImage = false;
        console.warn(`[Agent][Paso ${step}] Falló la llamada multimodal, reintentando sin imagen: ${message}`);
        continue;
      }

      console.warn(`[Agent][Paso ${step}] Falló intento IA ${attempt}: ${message}`);
      if (attempt > config.aiMaxRetries) throw error;
    }
  }

  throw new Error('La IA no devolvió una respuesta válida');
}

async function takeErrorScreenshot(page, screenshotDir, step) {
  const errorShotPath = path.join(
    screenshotDir,
    `step-${String(step).padStart(2, '0')}-error-${timestampForFilename()}.png`
  );
  await page.screenshot({ path: errorShotPath, fullPage: true }).catch(() => {});
  return errorShotPath;
}

/**
 * Ejecuta una actividad (un prompt) sobre un proyecto.
 * Nunca cierra el navegador: cuando se atora o necesita a una persona, pausa y espera.
 */
async function runAgent({ session, project, gate, run, prompt, maxSteps = config.maxSteps, enableHumanCursor = config.enableHumanCursor }) {
  const client = createOpenAIClient();
  const screenshotDir = project.paths.screenshotsDir;

  let lastError = '';
  let humanHint = '';
  let consecutiveErrors = 0;
  let lastSignature = '';
  let repeatCount = 0;
  let stepsUsed = 0;
  let budget = maxSteps;
  const ignoredCaptchaPages = new Set();
  const failedBySig = new Map(); // `${ruta}|${firma}` -> veces que falló
  let recent = []; // últimas acciones `${ruta}|${firma}`
  const pathOf = (url) => {
    try {
      const u = new URL(url);
      return `${u.origin}${u.pathname}`;
    } catch {
      return url || '';
    }
  };

  async function record(entry) {
    const n = (project.steps[project.steps.length - 1]?.n || 0) + 1;
    project.steps.push({ n, run: run.id, timestamp: new Date().toISOString(), ...entry });
    await saveProject(project);
    await generateDocs(project).catch((error) => console.warn(`[Docs] No se pudo generar la documentación: ${error.message}`));
  }

  const result = (ok, reason, extra = {}) => ({ ok, reason, steps: stepsUsed, ...extra });

  /** Pausa y espera al usuario. Devuelve true si hay que abortar. */
  async function intervene({ kind, reason, page, state, step, title, description, action }) {
    const outcome = await gate.ask({ kind, reason, page });
    await session.saveSession();

    await record({
      type: 'human',
      status: kind,
      kind,
      reason,
      url: state?.url || '',
      screenshot: state?.screenshotPath ? relToRoot(project, state.screenshotPath) : '',
      title: title || '',
      description: description || '',
      action: action || '',
      hint: outcome.hint,
      outcome: outcome.action === 'abort' ? 'aborted' : 'continued'
    });

    if (outcome.action === 'abort') return true;

    humanHint = outcome.hint || '';
    lastError = '';
    consecutiveErrors = 0;
    lastSignature = '';
    repeatCount = 0;
    recent = [];
    failedBySig.clear();
    return false;
  }

  /** Registra un fallo; si hay demasiados seguidos, pide ayuda en vez de seguir a ciegas. Devuelve true si hay que abortar. */
  async function failure({ status, message, page, state, step, extra = {} }) {
    lastError = message;
    consecutiveErrors += 1;
    console.error(`[Agent][Paso ${step}] ${status}: ${message}`);

    await record({ type: 'error', status, error: truncate(message, 400), url: state?.url || '', ...extra });

    if (consecutiveErrors >= config.maxConsecutiveErrors) {
      return intervene({
        kind: 'errors',
        reason: `Van ${consecutiveErrors} errores seguidos. Último: ${truncate(message, 300)}`,
        page,
        state,
        step
      });
    }
    return false;
  }

  while (true) {
    if (gate.isAborted()) return result(false, 'Interrumpido por el usuario', { aborted: true });

    if (stepsUsed >= budget) {
      const abort = await intervene({
        kind: 'max_steps',
        reason: `Se usaron ${budget} pasos y la actividad aún no termina. Enter para dar ${maxSteps} pasos más.`,
        step: stepsUsed
      });
      if (abort) return result(false, `Se detuvo tras ${budget} pasos`, { aborted: true });
      budget += maxSteps;
    }

    stepsUsed += 1;
    const step = stepsUsed;

    let page;
    try {
      page = await session.getPage();
      await setupDialogHandler(page);
      await handleTransientUi(page);
    } catch (error) {
      const abort = await failure({ status: 'browser_error', message: `Navegador no disponible: ${error.message}`, step });
      if (abort) return result(false, 'Detenido por el usuario tras fallos del navegador', { aborted: true });
      continue;
    }

    // CAPTCHA: se pausa hasta que el usuario lo resuelva y pulse continuar. No avanza sola.
    try {
      const pageKey = (() => {
        try {
          const u = new URL(page.url());
          return `${u.origin}${u.pathname}`;
        } catch {
          return page.url();
        }
      })();

      while (!ignoredCaptchaPages.has(pageKey) && (await detectCaptcha(page))) {
        console.warn(`[Agent][Paso ${step}] Se detectó un CAPTCHA.`);
        const captchaShot = await takeErrorScreenshot(page, screenshotDir, step);
        const abort = await intervene({
          kind: 'captcha',
          reason: 'Hay un CAPTCHA / verificación anti-bot. Resuélvelo en el navegador (si es un falso positivo escribe "ignorar").',
          page,
          step,
          title: 'Resolver verificación CAPTCHA',
          description: 'El sitio pidió comprobar que quien navega es una persona, así que este paso lo resolvió el usuario manualmente.',
          state: { url: page.url(), screenshotPath: captchaShot }
        });
        if (abort) return result(false, 'Detenido por el usuario (CAPTCHA)', { aborted: true });
        if (IGNORE_CAPTCHA_RE.test(humanHint)) {
          ignoredCaptchaPages.add(pageKey);
          humanHint = '';
        }
      }
    } catch (error) {
      console.warn(`[Agent][Paso ${step}] No se pudo evaluar CAPTCHA: ${error.message}`);
    }

    // Observación
    let state;
    try {
      state = await observePage(page, {
        screenshotDir,
        step,
        retries: config.observeRetries,
        retryBaseWaitMs: config.retryBaseWaitMs
      });
    } catch (error) {
      const screenshotPath = await takeErrorScreenshot(page, screenshotDir, step);
      const abort = await failure({
        status: 'observe_error',
        message: `Error observando la página: ${error.message}`,
        page,
        step,
        extra: { screenshot: relToRoot(project, screenshotPath) }
      });
      if (abort) return result(false, 'Detenido por el usuario', { aborted: true });
      continue;
    }

    if (/^https?:/i.test(state.url)) project.lastUrl = state.url;

    // Decisión de la IA
    let nextAction;
    try {
      const here = pathOf(state.url);
      const avoid = new Set();
      failedBySig.forEach((count, key) => {
        if (key.startsWith(`${here}|`)) avoid.add(`${key.slice(here.length + 1)} (falló ${count} vez/veces)`);
      });
      const seen = new Map();
      recent.filter((k) => k.startsWith(`${here}|`)).forEach((k) => seen.set(k, (seen.get(k) || 0) + 1));
      seen.forEach((count, key) => {
        if (count >= 2) avoid.add(`${key.slice(here.length + 1)} (ya hecha ${count} veces aquí)`);
      });
      const promptText = buildUserPromptText({ prompt, step, maxSteps, state, lastError, project, humanHint, runId: run.id, avoid: [...avoid] });
      const screenshotDataUrl = await loadScreenshotAsDataUrl(state.screenshotPath);
      nextAction = await askAIForNextAction(client, promptText, { step, screenshotDataUrl });
      humanHint = '';
    } catch (error) {
      const abort = await failure({
        status: 'ai_error',
        message: `Error obteniendo acción de la IA: ${error.message}`,
        page,
        state,
        step
      });
      if (abort) return result(false, 'Detenido por el usuario tras errores de la IA', { aborted: true });
      continue;
    }

    const safeValue = maskSensitiveValue(nextAction);
    const docFields = {
      url: state.url,
      pageTitle: state.title,
      action: nextAction.action,
      selector: nextAction.selector,
      value: truncate(safeValue, 200),
      thought: truncate(nextAction.thought, 200),
      reason: truncate(nextAction.reason, 300),
      title: nextAction.title,
      description: nextAction.description,
      screen: nextAction.screen,
      screenshot: relToRoot(project, state.screenshotPath)
    };

    // Acciones de control
    if (nextAction.action === ACTIONS.FINISH) {
      await record({ type: 'finish', status: 'finish', ...docFields });
      return result(true, nextAction.reason || 'La IA reportó objetivo cumplido.', { lastState: state });
    }

    if (nextAction.action === ACTIONS.ASK_HUMAN) {
      const message = nextAction.value || nextAction.reason || 'La IA necesita que intervengas.';
      const abort = await intervene({
        kind: 'ask_human',
        reason: message,
        page,
        state,
        step,
        title: nextAction.title || 'Paso manual',
        description: nextAction.description || `Este paso lo completó el usuario manualmente: ${message}`,
        action: ACTIONS.ASK_HUMAN
      });
      if (abort) return result(false, 'Detenido por el usuario', { aborted: true });
      continue;
    }

    if (nextAction.action === ACTIONS.FAIL) {
      const abort = await intervene({
        kind: 'stuck',
        reason: `La IA indica que no puede continuar: ${nextAction.reason || 'sin detalle'}. Ayúdala en el navegador o dale una indicación.`,
        page,
        state,
        step
      });
      if (abort) return result(false, nextAction.reason || 'La IA no pudo continuar y el usuario terminó.', { aborted: true });
      continue;
    }

    // Detección de bucles: la misma acción exacta, varias veces seguidas.
    const signature = actionSignature(nextAction);
    repeatCount = signature === lastSignature ? repeatCount + 1 : 1;
    lastSignature = signature;

    const recentKey = `${pathOf(state.url)}|${signature}`;
    recent.push(recentKey);
    if (recent.length > 14) recent.shift();
    const cycleCount = recent.filter((k) => k === recentKey).length;

    if (repeatCount > config.maxRepeatedAction || cycleCount >= 5) {
      const abort = await intervene({
        kind: 'stuck',
        reason: `La IA lleva ${Math.max(repeatCount, cycleCount)} veces con la misma acción (${signature}) sin avanzar; probablemente está en un ciclo. Ayúdala o dale una indicación.`,
        page,
        state,
        step
      });
      if (abort) return result(false, 'Detenido por el usuario (acción repetida)', { aborted: true });
      continue;
    }

    if (actionRequiresSelector(nextAction.action) && !nextAction.selector) {
      const abort = await failure({
        status: 'invalid_action',
        message: `La acción ${nextAction.action} no trae selector.`,
        page,
        state,
        step
      });
      if (abort) return result(false, 'Detenido por el usuario', { aborted: true });
      continue;
    }

    if (actionRequiresValue(nextAction.action) && !String(nextAction.value || '').trim()) {
      const abort = await failure({
        status: 'invalid_action',
        message: `La acción ${nextAction.action} no trae value.`,
        page,
        state,
        step
      });
      if (abort) return result(false, 'Detenido por el usuario', { aborted: true });
      continue;
    }

    // Ejecución (se descartan los errores de consola previos: los que lleguen serán de este paso)
    session.drainIssues();
    try {
      console.log(`[Agent][Paso ${step}] Ejecutando ${nextAction.action}${nextAction.selector ? ` en "${nextAction.selector}"` : ''}...`);
      await executeAction(page, nextAction, {
        defaultWaitMs: config.defaultWaitMs,
        enableHumanCursor,
        maxRetries: config.actionMaxRetries,
        retryBaseWaitMs: config.retryBaseWaitMs
      });

      lastError = '';
      consecutiveErrors = 0;
      try {
        if (/^https?:/i.test(page.url())) project.lastUrl = page.url();
      } catch {
        // la página pudo cerrarse tras la acción
      }
      const issues = session.drainIssues();
      await record({ type: 'action', status: 'executed', ...docFields, ...(issues.length ? { consoleErrors: issues.slice(-10) } : {}) });
      await session.saveSession();
    } catch (error) {
      const screenshotPath = await takeErrorScreenshot(page, screenshotDir, step);
      const failKey = `${pathOf(state.url)}|${signature}`;
      failedBySig.set(failKey, (failedBySig.get(failKey) || 0) + 1);
      const abort = await failure({
        status: 'execution_error',
        message: `Error ejecutando ${nextAction.action} (${nextAction.selector}): ${error.message}. Si el elemento existe pero está oculto o fuera de pantalla, haz scroll o abre el menú que lo contiene.`,
        page,
        state,
        step,
        extra: {
          action: nextAction.action,
          selector: nextAction.selector,
          title: nextAction.title,
          description: nextAction.description,
          screenshot: relToRoot(project, state.screenshotPath || screenshotPath),
          errorScreenshot: relToRoot(project, screenshotPath),
          consoleErrors: session.drainIssues().slice(-10)
        }
      });
      if (abort) return result(false, 'Detenido por el usuario tras errores de ejecución', { aborted: true });
      await handleTransientUi(page).catch(() => {});
    }
  }
}

module.exports = { runAgent };
