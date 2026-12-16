const path = require('path');
const cheerio = require('cheerio');
const { sleep, truncate, normalizeWhitespace, timestampForFilename } = require('./utils');

function buildCandidateSelector($element) {
  const id = ($element.attr('id') || '').trim();
  if (id) return `#${id}`;

  const name = ($element.attr('name') || '').trim();
  if (name) return `${$element[0].tagName}[name='${name.replace(/'/g, "\\'")}']`;

  const dataTestId = ($element.attr('data-testid') || '').trim();
  if (dataTestId) return `[data-testid='${dataTestId.replace(/'/g, "\\'")}']`;

  const classes = ($element.attr('class') || '')
    .split(' ')
    .map((cls) => cls.trim())
    .filter(Boolean)
    .slice(0, 2);

  if (classes.length > 0) {
    return `${$element[0].tagName}.${classes.join('.')}`;
  }

  return $element[0].tagName;
}

function collectElements($, selector, max = 25) {
  const items = [];
  $(selector).each((_, el) => {
    if (items.length >= max) return false;
    const $el = $(el);
    const text = normalizeWhitespace($el.text());

    const visibleLike =
      ($el.attr('type') || '').toLowerCase() !== 'hidden' &&
      !$el.attr('hidden') &&
      !String($el.attr('style') || '').includes('display:none');

    if (!visibleLike) {
      return;
    }

    items.push({
      tag: el.tagName,
      text: truncate(text, 140),
      selectorHint: buildCandidateSelector($el)
    });
  });

  return items;
}

function getMainVisibleText($) {
  const preferred = ['main', '[role="main"]', 'body'];
  for (const sel of preferred) {
    const text = normalizeWhitespace($(sel).first().text());
    if (text) return truncate(text, 3000);
  }
  return '';
}

function getFormSummaries($, maxForms = 10) {
  const forms = [];
  $('form').each((idx, form) => {
    if (idx >= maxForms) return false;
    const $form = $(form);

    const fields = [];
    $form.find('input, select, textarea').each((_, field) => {
      if (fields.length >= 20) return false;
      const $field = $(field);
      const type = ($field.attr('type') || field.tagName || '').toLowerCase();
      const name = ($field.attr('name') || '').trim();
      const id = ($field.attr('id') || '').trim();
      const placeholder = ($field.attr('placeholder') || '').trim();

      fields.push({
        type,
        name,
        id,
        placeholder,
        selectorHint: buildCandidateSelector($field)
      });
    });

    forms.push({
      id: ($form.attr('id') || '').trim(),
      name: ($form.attr('name') || '').trim(),
      action: ($form.attr('action') || '').trim(),
      method: ($form.attr('method') || 'get').toLowerCase(),
      fields
    });
  });

  return forms;
}

function isTransientObservationError(error) {
  const message = String(error?.message || error || '').toLowerCase();
  const patterns = [
    'execution context was destroyed',
    'most likely because of a navigation',
    'frame was detached',
    'navigation',
    'target closed',
    'cannot find context with specified id'
  ];
  return patterns.some((pattern) => message.includes(pattern));
}

/**
 * Lee los elementos interactivos directamente del DOM real, con su visibilidad:
 *  - visible: se ve ahora en pantalla
 *  - fuera_de_pantalla: existe y se ve, pero requiere scroll
 *  - oculto: existe pero no se ve (p.ej. dentro de un menú/desplegable cerrado)
 * Así la IA puede razonar "Cerrar sesión está oculto: abro primero el menú del perfil".
 */
async function collectLiveElements(page) {
  return page.evaluate(() => {
    const vh = window.innerHeight;
    const vw = window.innerWidth;
    const clean = (t) => String(t || '').replace(/\s+/g, ' ').trim();
    const q = (v) => v.replace(/"/g, '\\"');

    const hint = (el, text) => {
      if (el.id) return `#${CSS.escape(el.id)}`;
      const name = el.getAttribute('name');
      if (name) return `${el.tagName.toLowerCase()}[name="${q(name)}"]`;
      const testId = el.getAttribute('data-testid');
      if (testId) return `[data-testid="${q(testId)}"]`;
      const tag = el.tagName.toLowerCase();
      const isButton = tag === 'button' || el.getAttribute('role') === 'button' || (tag === 'input' && ['submit', 'button'].includes(el.type));
      if (text && text.length < 60) {
        if (isButton) return `role=button:${text}`;
        if (tag === 'a') return `role=link:${text}`;
        return `text=${text}`;
      }
      const cls = [...el.classList].slice(0, 2).join('.');
      return cls ? `${tag}.${cls}` : tag;
    };

    const nodes = document.querySelectorAll(
      'button, a, input, select, textarea, summary, [role="button"], [role="menuitem"], [role="link"], [role="tab"], [onclick]'
    );
    const buttons = [];
    const links = [];
    const fields = [];

    nodes.forEach((el) => {
      const tag = el.tagName.toLowerCase();
      const type = (el.getAttribute('type') || '').toLowerCase();
      if (tag === 'input' && type === 'hidden') return;

      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      const rendered = r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none' && cs.opacity !== '0';
      const inView = rendered && r.bottom > 0 && r.top < vh && r.right > 0 && r.left < vw;
      const isField = ['input', 'select', 'textarea'].includes(tag) && !['submit', 'button', 'image', 'reset'].includes(type);
      const label = el.labels && el.labels[0] ? clean(el.labels[0].innerText) : '';
      const text = clean(el.innerText || el.value || el.getAttribute('aria-label') || el.title || el.placeholder || label).slice(0, 100);

      const item = {
        tag,
        type: type || undefined,
        text,
        label: isField ? label || clean(el.placeholder) : undefined,
        selectorHint: hint(el, text),
        state: !rendered ? 'oculto' : inView ? 'visible' : 'fuera_de_pantalla',
        disabled: el.disabled || undefined
      };

      if (isField) fields.push(item);
      else if (tag === 'a') links.push(item);
      else buttons.push(item);
    });

    // Lo visible primero; los ocultos sin texto no aportan nada.
    const rank = { visible: 0, fuera_de_pantalla: 1, oculto: 2 };
    const sort = (list, max) =>
      list
        .filter((i) => i.state !== 'oculto' || i.text)
        .sort((a, b) => rank[a.state] - rank[b.state])
        .slice(0, max);

    const doc = document.documentElement;
    return {
      buttons: sort(buttons, 40),
      links: sort(links, 40),
      fields: sort(fields, 40),
      scroll: { y: Math.round(window.scrollY), max: Math.max(0, Math.round(doc.scrollHeight - vh)) }
    };
  });
}

async function observePage(page, { screenshotDir, step, retries = 3, retryBaseWaitMs = 350 }) {
  let lastError;

  for (let attempt = 1; attempt <= retries; attempt += 1) {
    const screenshotPath = path.join(
      screenshotDir,
      `step-${String(step).padStart(2, '0')}-try-${String(attempt).padStart(2, '0')}-${timestampForFilename()}.png`
    );

    try {
      console.log(
        `[Observer][Paso ${step}] Capturando screenshot de observación (intento ${attempt}/${retries}): ${screenshotPath}`
      );
      await page.screenshot({ path: screenshotPath, fullPage: true }).catch(() => {});

      const [url, title, content] = await Promise.all([
        page.url(),
        page.title().catch(() => ''),
        page.content()
      ]);

      const $ = cheerio.load(content || '<html><body></body></html>');

      const live = await collectLiveElements(page).catch((error) => {
        console.warn(`[Observer][Paso ${step}] No se pudo leer el DOM en vivo (uso HTML estático): ${error.message}`);
        return null;
      });

      const state = {
        url,
        scroll: live?.scroll,
        title,
        visibleText: getMainVisibleText($),
        forms: getFormSummaries($),
        buttons: live?.buttons || collectElements($, 'button, input[type="submit"], input[type="button"]', 40),
        links: live?.links || collectElements($, 'a', 40),
        fields: live?.fields || collectElements($, 'input, select, textarea', 70),
        screenshotPath
      };

      console.log(
        `[Observer][Paso ${step}] Estado capturado correctamente: url=${url}, botones=${state.buttons.length}, links=${state.links.length}, campos=${state.fields.length}`
      );

      return state;
    } catch (error) {
      lastError = error;
      const retryable = isTransientObservationError(error);
      console.warn(
        `[Observer][Paso ${step}] Fallo de observación en intento ${attempt}/${retries}: ${error.message}`
      );
      if (!retryable || attempt >= retries) {
        break;
      }

      const waitMs = retryBaseWaitMs * attempt;
      console.warn(
        `[Observe retry ${attempt}/${retries}] Estado de página en transición, reintentando en ${waitMs}ms...`
      );
      await sleep(waitMs);
    }
  }

  throw lastError || new Error('No fue posible observar la página');
}

module.exports = {
  observePage
};
