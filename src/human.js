const readline = require('readline');

const QUIT_RE = /^(q|quit|salir|abort|abortar|terminar|exit)$/i;

/**
 * Compuerta de intervención humana.
 * Pausa al agente (el navegador sigue abierto) hasta que el usuario responda por la terminal
 * (o por la UI web, que escribe en el stdin del proceso).
 *   Enter            -> continuar
 *   texto libre      -> continuar, y el texto se pasa a la IA como indicación
 *   q / terminar     -> abortar ordenadamente (se guarda sesión, videos y documentación)
 */
function createGate() {
  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  const lines = [];
  const waiters = [];
  let inputClosed = false;
  let aborted = false;
  let waitListener = () => {};

  rl.on('line', (line) => {
    const waiter = waiters.shift();
    if (waiter) waiter(line);
    else lines.push(line);
  });

  rl.on('close', () => {
    inputClosed = true;
    waiters.splice(0).forEach((resolve) => resolve(null));
  });

  function nextLine() {
    if (aborted) return Promise.resolve(null);
    if (lines.length) return Promise.resolve(lines.shift());
    if (inputClosed) return Promise.resolve(null);
    return new Promise((resolve) => waiters.push(resolve));
  }

  async function ask({ reason, kind = 'general', page = null }) {
    lines.length = 0; // descarta Enters accidentales de antes de la pausa
    if (page) await page.bringToFront().catch(() => {});

    const bar = '═'.repeat(64);
    console.log(`\n${bar}`);
    console.log('⏸  SE NECESITA INTERVENCIÓN HUMANA — el agente está en pausa');
    console.log(`   Motivo: ${reason}`);
    console.log('   El navegador sigue abierto. Resuelve lo necesario en la ventana y luego:');
    console.log('     • Enter ............ continuar');
    console.log('     • escribe un texto .. continuar dándole esa indicación a la IA');
    console.log('     • q ................ terminar (guarda sesión, videos y documentación)');
    console.log(bar);
    console.log(`[HUMAN_NEEDED] ${kind}: ${reason}`);
    process.stdout.write('\x07');

    waitListener(true);
    const line = await nextLine();
    waitListener(false);
    if (line === null) {
      const why = aborted ? 'interrumpido por el usuario' : 'no hay entrada interactiva para continuar';
      console.log(`[Human] Se termina la pausa: ${why}.`);
      return { action: 'abort', hint: '' };
    }

    const text = line.trim();
    if (QUIT_RE.test(text)) {
      console.log('[Human] El usuario pidió terminar.');
      return { action: 'abort', hint: '' };
    }

    console.log(`[HUMAN_RESUMED] ${text ? `indicación: ${text}` : 'continuar'}`);
    return { action: 'continue', hint: text };
  }

  async function prompt(question) {
    lines.length = 0;
    process.stdout.write(question);
    const line = await nextLine();
    return line === null ? null : line.trim();
  }

  return {
    ask,
    prompt,
    /** fn(true) al quedar en pausa esperando a la persona; fn(false) al retomar. */
    onHumanWait(fn) {
      waitListener = fn;
    },
    abort() {
      aborted = true;
      waiters.splice(0).forEach((resolve) => resolve(null));
    },
    isAborted: () => aborted,
    close() {
      rl.close();
      process.stdin.pause();
    }
  };
}

module.exports = { createGate, QUIT_RE };
