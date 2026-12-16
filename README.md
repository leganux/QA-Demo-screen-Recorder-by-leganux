# Browser Agent Recorder (MVP)

Agente de navegador en **Node.js + Playwright + OpenAI** para ejecutar tareas en sitios web y grabar el flujo completo en video.

Flujo principal:

**ver pantalla → decidir acción (IA) → ejecutar acción → grabar → repetir → terminar**

## Cómo funciona ahora (proyectos, pausa humana y documentación)

1. Das el **nombre del proyecto**, la **URL** y una **instrucción** (ej. «regístrate con estos datos…»).
2. El agente va ejecutando y, en cada paso, **documenta en lenguaje humano** qué hizo y qué pantalla ve (la IA usa el HTML visible + la captura).
3. Todo queda en `projects/<nombre-del-proyecto>/`:

```text
projects/mi-sistema/
├── docs/index.html     # documentación legible: pasos, capturas, videos
├── videos/             # grabaciones .webm
├── screenshots/        # captura de cada paso
├── logs/               # errores del navegador
├── session/            # perfil del navegador (cookies, login)
├── storage-state.json  # cookies + localStorage exportados (privado, permisos 600)
└── project.json        # actividades y pasos (base para retomar)
```

4. **Retomar**: usa el mismo nombre de proyecto. Se restaura la sesión (cookies/login), se abre la última URL y la IA conoce los pasos previos. Sin `--url`, Enter acepta la última URL.
5. **El navegador no se cierra solo.** Cuando el agente necesita a una persona, **se pausa** y espera hasta que pulses continuar:
   - CAPTCHA o verificación anti-bot detectada (si es un falso positivo, escribe `ignorar`).
   - La IA pide ayuda (`ask_human`): OTP/2FA, código por correo, credenciales que no tiene, pagos…
   - La IA se atora (acción repetida, `fail`), hay varios errores seguidos o se agotan los pasos.

   En la terminal: **Enter** = continuar, **texto** = continuar con esa indicación para la IA, **q** = terminar guardando todo. En la UI web aparece un recuadro con botón **Continuar**.
6. Al terminar una actividad, en terminal el agente pregunta por la **siguiente instrucción** sin cerrar el navegador. Con `q`/Enter vacío (o Ctrl+C) se cierra ordenadamente: guarda sesión, videos y documentación.
7. Si el navegador se cierra por su cuenta, se **reabre con la sesión guardada** en la última URL (hasta 3 veces seguidas).
8. Los valores de campos tipo contraseña/token se enmascaran en `project.json` y en la documentación.

```bash
node src/app.js --project="Mi sistema" --url="https://mi-sistema.com" --prompt="Regístrate con estos datos..."
```

## Modo manual (tú usas el sitio, la app documenta)

La forma más rápida de documentar o hacer QA: la app abre el sitio y **tú haces todos los movimientos**. En segundo plano registra cada acción con su captura, anota errores y graba el video. No usa IA ni gasta tokens.

```bash
npm run record -- --project="Mi sistema" --url="https://mi-sistema.com"
# o: node src/app.js --mode=manual --project=... --url=... [--prompt="descripción opcional de la sesión"]
```

También desde la UI web (`npm run web`): elige **Manual** en *Modo de ejecución*.

- Cada clic, texto escrito, casilla, lista, archivo adjunto, Enter y cambio de pantalla se documenta con una **captura** (el elemento usado sale marcado en rojo). Las capturas se toman en segundo plano, así que puedes ir rápido sin perder ninguna.
- Los **errores de consola, fallos de red y respuestas 4xx/5xx** quedan en *Incidencias técnicas* con el paso donde ocurrieron y su captura. Contraseñas y datos confidenciales no se guardan.
- **Notas**: escribe un texto en la terminal + Enter (o en la UI) y se añade a la documentación en ese punto.
- **Terminar**: `q` + Enter, el botón *Terminar y guardar* de la UI, o simplemente cierra la ventana del navegador. Entonces se guarda el video y se genera `docs/index.html`.
- Mismo proyecto = misma sesión (cookies): puedes mezclar sesiones manuales y del agente IA en la misma documentación.

> `projects/` contiene cookies de sesión: está en `.gitignore`; no lo subas ni lo compartas.

---

## 1) Instalación

```bash
npm install
```

Instala navegadores de Playwright (si es primera vez):

```bash
npx playwright install chromium
```

---

## 2) Configuración de variables de entorno

1. Copia el archivo de ejemplo:

```bash
cp .env.example .env
```

2. Edita `.env` y configura al menos:

```env
OPENAI_API_KEY=tu_api_key
AI_MODEL=gpt-4o-mini
MAX_STEPS=30
PROJECTS_DIR=./projects
```

Variables disponibles:

- `OPENAI_API_KEY`: API key de OpenAI.
- `OPENAI_BASE_URL`: opcional, para proveedor compatible.
- `AI_MODEL`: modelo de chat para decidir acciones.
- `MAX_STEPS`: máximo de iteraciones para evitar loops.
- `MAX_STEPS`: pasos por tanda; al agotarse, el agente **pausa y pregunta** si dar otra tanda (no se cierra).
- `PROJECTS_DIR`: carpeta raíz de los proyectos (sesión, videos, capturas, logs y documentación de cada uno).
- `HEADLESS`: `true` para correr sin ventana (por defecto `false`).
- `AUTO_CLOSE_POPUPS`: `true` intenta cerrar popups/modales antes de cada paso (por defecto `false`, puede cerrar el modal que se necesita).
- `MAX_CONSECUTIVE_ERRORS`: errores seguidos antes de pausar y pedir ayuda humana (por defecto 3).
- `VIEWPORT_WIDTH` / `VIEWPORT_HEIGHT`: viewport (ej. 1366x768 o 1920x1080).
- `AI_STATE_TEXT_LIMIT`: límite de texto visible enviado a IA.
- `ENABLE_HUMAN_CURSOR`: activa/desactiva movimiento visual de cursor tipo humano.
- `ENABLE_BROWSER_ERROR_LOG`: activa/desactiva archivo de log de errores de navegador.
- `ACTION_MAX_RETRIES`: reintentos de una acción cuando el DOM cambia por navegación/refresh.
- `OBSERVE_RETRIES`: reintentos al capturar estado de página en transición.
- `RETRY_BASE_WAIT_MS`: espera base incremental entre reintentos.

Los pasos ejecutados se guardan de forma incremental en `projects/<proyecto>/project.json` (sirven de contexto histórico para la IA y para retomar).

---

## 3) Ejecución

### Opción directa

```bash
node src/app.js --project="Mi sistema" --url="https://mi-sistema.com" --prompt="Registra una persona nueva con nombre Juan Pérez, correo juan.demo@example.com y teléfono 7711234567"
```

También puedes ejecutarlo sin `--url` y/o sin `--prompt`; el programa te los pedirá en consola:

```bash
node src/app.js
```

Para forzar borrado de sesión/caché guardada en esa ejecución:

```bash
node src/app.js --project="Mi sistema" --url="https://mi-sistema.com" --prompt="Registra una persona demo" --clear-cache=true
```

Para controlar cursor humano en una ejecución:

```bash
node src/app.js --project="Mi sistema" --url="https://mi-sistema.com" --prompt="Registra una persona demo" --human-cursor=true
```

Para activar/desactivar log de errores de navegador en una ejecución:

```bash
node src/app.js --project="Mi sistema" --url="https://mi-sistema.com" --prompt="Registra una persona demo" --browser-error-log=true
```

### Con script npm

```bash
npm run start -- --project="Mi sistema" --url="https://mi-sistema.com" --prompt="Crea un evento de boda demo"
```

### Interfaz web (URL provisional local)

Si prefieres capturar URL/prompt/configuración en una UI web, puedes levantar una interfaz local (sin quitar la versión de consola):

```bash
npm run web
```

Al iniciar, verás en consola una URL provisional como:

```text
http://127.0.0.1:8787
```

Opcionalmente puedes cambiar host/puerto:

```bash
WEB_HOST=127.0.0.1 WEB_PORT=8787 npm run web
```

Desde la interfaz web puedes:

- capturar `url` y `prompt`
- activar/desactivar `clear-cache`
- activar/desactivar `human-cursor`
- activar/desactivar `browser-error-log`
- ejecutar y ver logs en vivo
- detener la ejecución actual

> La ejecución de consola se mantiene intacta (`npm run start`).

### Logs de proceso en consola

Durante la ejecución se imprimen logs de trazabilidad para saber qué está ocurriendo y qué artefactos se van generando (screenshots/video).

Ejemplo de salida:

```text
[App] Iniciando Browser Agent Recorder...
[Recorder] Asegurando directorio de screenshots: /.../screenshots
[Browser] Lanzando contexto persistente de Playwright con grabación de video...
[Agent][Paso 1] Observando pantalla...
[Observer][Paso 1] Capturando screenshot de observación (intento 1/3): /.../screenshots/step-01-try-01-....png
[Agent][Paso 1] Estado observado -> url=https://..., screenshot=/.../screenshots/step-01-try-01-....png, botones=5, links=12, campos=4
[Agent][Paso 1] Screenshot adjuntada a la petición multimodal del LLM.
[Agent][Paso 1] IA respondió acción=click, selector=text=Guardar, value=n/a
[Agent][Paso 1] Ejecutando acción click...
[Agent][Paso 1] Acción click ejecutada correctamente.
[App] Log JSON de pasos del agente: /.../logs/agent-steps-2026-05-25-153500.json
[Recorder] Video final listo: /.../videos/tutorial-2026-05-25-151000.webm
[App] Video generado en: /.../videos/tutorial-2026-05-25-151000.webm
```

Con esto puedes identificar claramente:

- la ruta de cada screenshot por paso
- cuándo falla un paso y se genera screenshot de error
- cuándo la screenshot se adjunta al modelo para decidir la siguiente acción
- dónde quedó el log JSON incremental de pasos ejecutados
- cuándo el video temporal se finaliza y dónde quedó el video final
- cuándo se detecta un CAPTCHA y se abre una ventana manual de 10s para resolverlo

---

## 4) ¿Dónde quedan los videos y la documentación?

Dentro de la carpeta del proyecto (ver estructura arriba):

```text
projects/mi-sistema/videos/sesion-2026-05-15-143000.webm
projects/mi-sistema/docs/index.html
```

`docs/index.html` se regenera después de cada paso (si algo falla, lo ya hecho queda documentado). Si `ENABLE_BROWSER_ERROR_LOG=true`, `logs/` incluye `console.error`, errores runtime (`pageerror`), requests fallidos y respuestas 4xx/5xx.

---

## 5) Arquitectura del MVP

```text
/browser-agent-recorder
├── src
│   ├── app.js        # Entrada CLI y orquestación
│   ├── browser.js    # Sesión persistente por proyecto, reapertura, grabación de video
│   ├── agent.js      # Loop principal observar→IA→actuar (+ pausas humanas y documentación)
│   ├── human.js      # Compuerta de intervención humana (terminal / UI web)
│   ├── project.js    # Estado del proyecto (pasos, actividades, rutas)
│   ├── docs.js       # Generador de la documentación HTML
│   ├── actions.js    # resolverSelector + ejecución de acciones
│   ├── observer.js   # Estado de página + screenshot + análisis con Cheerio
│   ├── recorder.js   # nombre final de los videos
│   ├── config.js     # variables de entorno y defaults
│   └── utils.js      # utilidades generales
├── projects          # generado: un directorio por proyecto
├── .env.example
├── package.json
└── README.md
```

---

## 6) Cómo decide y actúa

En cada iteración el observador extrae:

- URL actual
- título
- texto visible principal
- formularios detectados
- botones visibles
- enlaces visibles
- campos `input/select/textarea`
- ruta de screenshot

La IA recibe el objetivo original + estado actual y responde **JSON estricto** con la siguiente acción:

En cada petición al modelo, además del estado estructurado, el agente envía:

- el **objetivo general** (recordatorio explícito)
- el historial reciente de **pasos ya ejecutados**
- la **ruta del log JSON** incremental de pasos
- la **screenshot actual** (entrada multimodal) para mejorar decisiones sobre qué botón/campo usar

```json
{
  "thought": "explicación breve",
  "action": "click | type | select | check | uncheck | scroll | wait | goto | finish | fail | upload",
  "selector": "selector CSS o texto localizable",
  "value": "valor opcional",
  "reason": "por qué ayuda"
}
```

---

## 7) Selectores soportados

`resolverSelector` soporta:

- CSS normal (`input[name='email']`)
- `text=Guardar`
- `role=button:Guardar`
- `label=Correo electrónico`
- fallback por texto similar en botones/links/inputs
- fallback adicional usando **Cheerio** (análisis DOM tipo jQuery) para sugerir/selectores alternativos

---

## 8) Protección contra errores

- Si un elemento no se encuentra: captura screenshot y reintenta con nueva decisión de IA.
- Si la IA propone una acción con selector faltante o inválido, el agente la omite y continúa intentando.
- Si la IA propone una acción que requiere valor y no lo trae, el agente la omite y continúa intentando.
- Si se detecta CAPTCHA visible, el flujo pausa **10 segundos** para intervención humana (click/resolución manual) y luego continúa automáticamente.
- Reintenta acciones cuando la página está cambiando (navegación/DOM refresh) para no detenerse por errores transitorios.
- Reintenta observación del estado de página cuando el contenido está en transición.
- Si la IA repite la misma acción más de 3 veces: detiene ejecución.
- Si supera `MAX_STEPS` (por defecto 30): finaliza con error controlado.
- Manejo básico de modales y `dialog` (alert/confirm/prompt).
- Esperas con `waitForLoadState` tras acciones relevantes.

---

## 9) Limitaciones del agente (MVP)

- Puede fallar en interfaces muy dinámicas sin buenos selectores.
- Captchas, MFA/2FA, SSO corporativo y políticas anti-bot pueden bloquearlo.
- No incluye visión por OCR; se basa en DOM y texto de elementos.
- El fallback de Cheerio ayuda a decidir selectores, pero no reemplaza buenas etiquetas accesibles en tu UI.

---

## 10) Recomendaciones (sitios propios)

Para mejores resultados en ERPs, CRMs, dashboards y sistemas admin:

- Agrega `id`, `name` o `data-testid` consistentes.
- Usa labels claros en formularios.
- Evita textos ambiguos en botones (ej. múltiples “Guardar”).
- Mantén patrones estables en menús, modales, tabs y tablas.

---

## 11) Advertencia importante

Úsalo preferentemente en sistemas propios o ambientes de prueba.

En sitios de terceros puede fallar por captchas, autenticación, permisos, layouts dinámicos o restricciones anti-automatización.

No uses datos reales sensibles: trabaja con datos demo.


Dirigete a dreamevent y espera a que cargue puede tardar unos segundos, espera 3 segundos y despues y pulsa el boton crear cuenta, espera a que cargue y llena los datos nombre erick_co, correo correo@ejemplo.com y contraseña <contraseña> la misma en confirmar contraseña  y pulsa el boton registrarse 

**Redacción con IA al final:** al terminar una sesión manual, la IA (con `OPENAI_API_KEY`) reescribe el título y la descripción de cada paso usando su captura y el contexto del flujo. Si no hay clave o falla, se conservan los textos básicos (el original queda en `rawTitle`/`rawDescription` de `project.json`). Se envían las capturas a OpenAI; las contraseñas ya van enmascaradas.


## App de escritorio (Mac / Linux / Windows)

```bash
npm run app       # abre la app en modo desarrollo
npm run release   # empaqueta para el sistema donde lo ejecutes → carpeta release/
```

- `npm run release` genera `.dmg`/`.zip` en Mac, `.AppImage`/`.deb` en Linux y instalador `.exe` en Windows. Cada sistema se empaqueta en su propio sistema; `.github/workflows/release.yml` construye los tres en GitHub Actions y publica el Release: `npm version patch && git push --follow-tags` (el tag `vX.Y.Z` debe coincidir con la versión de `package.json`).
- En el primer arranque la app descarga sola Chromium de Playwright (~100 MB) en `~/.documentator/browsers`.
- Botón **⚙ Configuración** (solo en la app): guarda lo mismo que pide el `.env` en `~/.documentator/config.json` (permisos 600). La API key no se vuelve a mostrar; vacía = conservar. Los proyectos se guardan en `~/.documentator/projects`.
- Sin firmar: en Mac, clic derecho → Abrir la primera vez; en Windows puede salir el aviso de SmartScreen.

