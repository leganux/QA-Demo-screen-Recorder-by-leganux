// Detecta el sistema operativo actual y empaqueta solo para ese sistema.
const { spawnSync } = require('child_process');
const path = require('path');

const targets = { darwin: ['--mac', 'macOS'], linux: ['--linux', 'Linux'], win32: ['--win', 'Windows'] };
const t = targets[process.platform];
if (!t) {
  console.error(`Sistema no soportado: ${process.platform}`);
  process.exit(1);
}
console.log(`[release] Sistema detectado: ${t[1]} (${process.platform}/${process.arch}) → empaquetando solo para este sistema`);

const bin = path.join(__dirname, '..', 'node_modules', '.bin', process.platform === 'win32' ? 'electron-builder.cmd' : 'electron-builder');
const result = spawnSync(bin, [t[0], `--${process.arch}`, '--publish', 'never', ...process.argv.slice(2)], { stdio: 'inherit', shell: process.platform === 'win32' });
if (result.status === 0) console.log('[release] ✅ Listo. Archivos en la carpeta release/');
process.exit(result.status ?? 1);
