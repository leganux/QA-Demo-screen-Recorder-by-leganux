const fs = require('fs/promises');
const path = require('path');
const OpenAI = require('openai');
const config = require('./config');
const { saveProject } = require('./project');

const BATCH_SIZE = 5;

const SYSTEM = `Eres redactor de manuales de usuario y documentación QA.
Recibes pasos que una persona hizo en una aplicación web (con captura de pantalla de cada uno) y debes escribir, para cada paso, un título y una descripción claros en español.
Reglas:
- Describe lo que se ve y lo que la persona hace, en lenguaje natural para usuarios finales (ej: "Hacer clic en «Registrarse»", "Escribir el correo electrónico").
- Usa el contexto de los pasos anteriores y posteriores para dar sentido al flujo (ej: "Abrir el menú de usuario para cerrar sesión").
- NUNCA incluyas selectores CSS, nombres de clases, URLs ni código. Nunca muestres contraseñas ni datos confidenciales.
- Título: máximo 8 palabras, empieza con verbo en infinitivo. Descripción: 1 o 2 frases.
- Responde SOLO JSON: {"steps":[{"n":<número>,"title":"...","description":"..."}]} con un elemento por cada paso recibido.`;

function createClient() {
  const options = { apiKey: config.openAIApiKey };
  if (config.openAIBaseUrl) options.baseURL = config.openAIBaseUrl;
  return new OpenAI(options);
}

async function toDataUrl(project, rel) {
  if (!rel) return '';
  try {
    const buf = await fs.readFile(path.join(project.paths.root, rel));
    const mime = /\.png$/i.test(rel) ? 'image/png' : 'image/jpeg';
    return `data:${mime};base64,${buf.toString('base64')}`;
  } catch {
    return '';
  }
}

function describeForAI(step) {
  return {
    n: step.n,
    tipo: step.action || step.type,
    pantalla: step.screen || step.pageTitle || '',
    elemento: step.selector || '',
    valor: step.value || '',
    titulo_actual: step.title,
    descripcion_actual: step.description
  };
}

function parseJson(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    const m = String(raw).match(/\{[\s\S]*\}/);
    if (!m) return null;
    try {
      return JSON.parse(m[0]);
    } catch {
      return null;
    }
  }
}

/**
 * Al terminar una sesión manual, reescribe título y descripción de cada paso con IA
 * (usando la captura y el contexto del flujo). Si falla, se conservan los textos heurísticos.
 */
async function enrichManualSteps({ project, run }) {
  if (!config.openAIApiKey) {
    console.log('[Enrich] Sin OPENAI_API_KEY: se conservan los títulos automáticos básicos.');
    return 0;
  }

  const targets = project.steps.filter(
    (s) => s.run === run.id && s.source === 'manual' && s.type !== 'note' && s.type !== 'error' && !s.aiTitled
  );
  if (!targets.length) return 0;

  console.log(`[Enrich] 🤖 La IA está redactando título y descripción de ${targets.length} pasos...`);
  const client = createClient();
  let done = 0;

  for (let i = 0; i < targets.length; i += BATCH_SIZE) {
    const batch = targets.slice(i, i + BATCH_SIZE);
    // Contexto: un paso previo y uno posterior al lote.
    const first = project.steps.indexOf(batch[0]);
    const last = project.steps.indexOf(batch[batch.length - 1]);
    const prev = project.steps[first - 1];
    const next = project.steps[last + 1];

    const content = [
      {
        type: 'text',
        text:
          `Pasos a redactar:\n${JSON.stringify(batch.map(describeForAI), null, 1)}\n\n` +
          `Contexto previo: ${prev ? prev.title : '(inicio)'}\nContexto siguiente: ${next ? next.title : '(fin)'}`
      }
    ];
    for (const step of batch) {
      const url = await toDataUrl(project, step.screenshot);
      if (url) {
        content.push({ type: 'text', text: `Captura del paso ${step.n}:` });
        content.push({ type: 'image_url', image_url: { url, detail: 'low' } });
      }
    }

    try {
      const completion = await client.chat.completions.create({
        model: config.aiModel,
        temperature: 0.2,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: SYSTEM },
          { role: 'user', content }
        ]
      });
      const parsed = parseJson(completion.choices?.[0]?.message?.content || '');
      for (const item of parsed?.steps || []) {
        const step = batch.find((s) => s.n === Number(item.n));
        const title = String(item.title || '').trim();
        if (!step || !title) continue;
        step.rawTitle = step.title;
        step.rawDescription = step.description;
        step.title = title.slice(0, 120);
        step.description = String(item.description || step.description || '').trim().slice(0, 600);
        step.aiTitled = true;
        done += 1;
      }
    } catch (error) {
      console.warn(`[Enrich] No se pudo redactar un lote (se conservan los textos básicos): ${error.message}`);
    }
    await saveProject(project).catch(() => {});
  }

  console.log(`[Enrich] ✅ ${done}/${targets.length} pasos redactados por la IA.`);
  return done;
}

module.exports = { enrichManualSteps };
