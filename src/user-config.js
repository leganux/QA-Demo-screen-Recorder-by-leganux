// Configuración de la versión "app" (Electron): se guarda en ~/.documentator/config.json
// en lugar de un .env. Fuera de la app (CLI / npm run web) no hace nada.
const fs = require('fs');
const os = require('os');
const path = require('path');

const HOME_DIR = path.join(os.homedir(), '.documentator');
const CONFIG_PATH = path.join(HOME_DIR, 'config.json');
const isAppMode = () => process.env.DOCUMENTATOR_APP === '1';

// Los mismos valores que pide el .env.
const FIELDS = [
  { key: 'OPENAI_API_KEY', label: 'OpenAI API Key', type: 'password', secret: true, help: 'Necesaria para el modo Agente IA y para redactar la documentación manual.' },
  { key: 'OPENAI_BASE_URL', label: 'OpenAI Base URL (opcional)', type: 'text', help: 'Solo si usas un proxy o un servicio compatible.' },
  { key: 'AI_MODEL', label: 'Modelo de IA', type: 'text', def: 'gpt-4o-mini' },
  { key: 'MAX_STEPS', label: 'Máximo de pasos por actividad', type: 'number', def: '30' },
  { key: 'PROJECTS_DIR', label: 'Carpeta de proyectos', type: 'text', def: path.join(HOME_DIR, 'projects'), help: 'Cambiarla requiere reiniciar la app.' },
  { key: 'HEADLESS', label: 'Navegador oculto (headless)', type: 'boolean', def: 'false' },
  { key: 'AUTO_CLOSE_POPUPS', label: 'Cerrar popups automáticamente', type: 'boolean', def: 'false' },
  { key: 'MAX_CONSECUTIVE_ERRORS', label: 'Errores seguidos antes de pedir ayuda', type: 'number', def: '3' },
  { key: 'VIEWPORT_WIDTH', label: 'Ancho del navegador', type: 'number', def: '1366' },
  { key: 'VIEWPORT_HEIGHT', label: 'Alto del navegador', type: 'number', def: '768' },
  { key: 'AI_STATE_TEXT_LIMIT', label: 'Límite de texto enviado a la IA', type: 'number', def: '3000' },
  { key: 'ENABLE_HUMAN_CURSOR', label: 'Cursor con movimiento humano', type: 'boolean', def: 'true' },
  { key: 'ENABLE_BROWSER_ERROR_LOG', label: 'Guardar log de errores del navegador', type: 'boolean', def: 'true' },
  { key: 'ACTION_MAX_RETRIES', label: 'Reintentos por acción', type: 'number', def: '3' },
  { key: 'OBSERVE_RETRIES', label: 'Reintentos al observar la página', type: 'number', def: '3' },
  { key: 'RETRY_BASE_WAIT_MS', label: 'Espera base entre reintentos (ms)', type: 'number', def: '350' }
];
const KEYS = new Set(FIELDS.map((f) => f.key));

function readFile() {
  try {
    const data = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    return data && typeof data === 'object' ? data : {};
  } catch {
    return {};
  }
}

function applyToEnv(values) {
  for (const [key, value] of Object.entries(values)) {
    if (!KEYS.has(key)) continue;
    if (value == null || value === '') delete process.env[key];
    else process.env[key] = String(value);
  }
}

function loadUserConfig() {
  if (!isAppMode()) return {};
  const values = readFile();
  applyToEnv(values);
  if (!process.env.PROJECTS_DIR) process.env.PROJECTS_DIR = path.join(HOME_DIR, 'projects');
  if (!process.env.PLAYWRIGHT_BROWSERS_PATH) process.env.PLAYWRIGHT_BROWSERS_PATH = path.join(HOME_DIR, 'browsers');
  return values;
}

// Para la UI: nunca devuelve secretos, solo si están definidos.
function getPublicConfig() {
  const values = readFile();
  const out = { path: CONFIG_PATH, fields: [] };
  for (const f of FIELDS) {
    const stored = values[f.key];
    out.fields.push({
      key: f.key,
      label: f.label,
      type: f.type,
      help: f.help || '',
      def: f.def || '',
      secret: Boolean(f.secret),
      isSet: stored != null && stored !== '',
      value: f.secret ? '' : stored == null ? '' : String(stored)
    });
  }
  return out;
}

function saveUserConfig(input) {
  if (!isAppMode()) throw new Error('La configuración solo está disponible en la versión app.');
  const current = readFile();
  for (const f of FIELDS) {
    if (!(f.key in input)) continue;
    const raw = input[f.key];
    const value = raw == null ? '' : String(raw).trim();
    if (f.secret && value === '') continue; // vacío = conservar el valor guardado
    if (f.secret && value === '__CLEAR__') {
      delete current[f.key];
      continue;
    }
    if (f.type === 'number' && value !== '' && !/^\d+$/.test(value)) throw new Error(`${f.label}: debe ser un número.`);
    if (f.type === 'boolean' && value !== '' && !/^(true|false)$/.test(value)) throw new Error(`${f.label}: valor inválido.`);
    if (value === '') delete current[f.key];
    else current[f.key] = value;
  }
  fs.mkdirSync(HOME_DIR, { recursive: true, mode: 0o700 });
  const tmp = `${CONFIG_PATH}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(current, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, CONFIG_PATH);
  for (const f of FIELDS) if (!(f.key in current)) delete process.env[f.key];
  applyToEnv(current);
  return getPublicConfig();
}

module.exports = { HOME_DIR, CONFIG_PATH, FIELDS, isAppMode, loadUserConfig, getPublicConfig, saveUserConfig };
