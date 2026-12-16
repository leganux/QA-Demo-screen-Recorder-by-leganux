const fs = require('fs');
const path = require('path');
const { timestampForFilename } = require('./utils');

async function moveFile(from, to) {
  try {
    await fs.promises.rename(from, to);
  } catch (error) {
    if (error && error.code === 'EXDEV') {
      await fs.promises.copyFile(from, to);
      await fs.promises.unlink(from);
    } else {
      throw error;
    }
  }
}

/**
 * Renombra los videos crudos de Playwright (nombres aleatorios) a nombres legibles
 * dentro de la carpeta de videos del proyecto. Descarta videos vacíos (pestañas en blanco).
 */
async function finalizeVideos(rawPaths, videosDir, prefix = 'sesion') {
  const stamp = timestampForFilename();
  const finals = [];
  let index = 0;

  for (const raw of rawPaths) {
    if (!raw || !fs.existsSync(raw)) continue;
    const { size } = await fs.promises.stat(raw);
    if (size < 2048) {
      await fs.promises.unlink(raw).catch(() => {});
      continue;
    }

    index += 1;
    const suffix = rawPaths.length > 1 ? `-${index}` : '';
    const finalPath = path.join(videosDir, `${prefix}-${stamp}${suffix}.webm`);
    await moveFile(raw, finalPath);
    console.log(`[Recorder] Video guardado: ${finalPath}`);
    finals.push(finalPath);
  }

  return finals;
}

module.exports = { finalizeVideos };
