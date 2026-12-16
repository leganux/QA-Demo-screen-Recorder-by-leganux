const fs = require('fs');
const path = require('path');
const config = require('./config');
const { ensureDir } = require('./utils');

function slugify(name) {
  return (
    String(name || '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60) || 'proyecto'
  );
}

function getPaths(slug) {
  const root = path.join(config.projectsDir, slug);
  const docsDir = path.join(root, 'docs');
  return {
    root,
    sessionDir: path.join(root, 'session'),
    storageStatePath: path.join(root, 'storage-state.json'),
    stateFile: path.join(root, 'project.json'),
    videosDir: path.join(root, 'videos'),
    screenshotsDir: path.join(root, 'screenshots'),
    logsDir: path.join(root, 'logs'),
    docsDir,
    docsIndex: path.join(docsDir, 'index.html')
  };
}

async function writeJsonAtomic(file, data, mode) {
  const tmp = `${file}.tmp`;
  await fs.promises.writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode });
  await fs.promises.rename(tmp, file);
}

async function loadProject(name) {
  const slug = slugify(name);
  const paths = getPaths(slug);
  for (const dir of [paths.root, paths.videosDir, paths.screenshotsDir, paths.logsDir, paths.docsDir]) {
    await ensureDir(dir);
  }

  let data = null;
  try {
    data = JSON.parse(await fs.promises.readFile(paths.stateFile, 'utf8'));
  } catch {
    data = null;
  }

  const videos = data?.videos || [];
  const known = new Set(videos.map((v) => v.file));
  for (const file of await fs.promises.readdir(paths.videosDir).catch(() => [])) {
    const rel = `videos/${file}`;
    if (!file.endsWith('.webm') || known.has(rel)) continue;
    const { size, mtime } = await fs.promises.stat(path.join(paths.videosDir, file));
    if (size > 2048) videos.push({ file: rel, createdAt: mtime.toISOString(), runIds: [] });
  }

  return {
    name: data?.name || String(name).trim(),
    slug,
    paths,
    isNew: !data,
    createdAt: data?.createdAt || new Date().toISOString(),
    startUrl: data?.startUrl || '',
    lastUrl: data?.lastUrl || '',
    runs: data?.runs || [],
    steps: data?.steps || [],
    videos
  };
}

async function saveProject(project) {
  const { paths, isNew, ...data } = project;
  data.updatedAt = new Date().toISOString();
  await writeJsonAtomic(paths.stateFile, data);
}

function relToRoot(project, absPath) {
  if (!absPath) return '';
  return path.relative(project.paths.root, absPath).split(path.sep).join('/');
}

// Los valores de campos tipo contraseña nunca se guardan ni se documentan en claro.
function maskSensitiveValue({ selector = '', value = '', thought = '', title = '' }) {
  if (!value) return value;
  const hay = `${selector} ${thought} ${title}`;
  return /pass|contrase|pwd|secret|token|cvv|otp|c[oó]digo de verif/i.test(hay) ? '••••••••' : value;
}

module.exports = { slugify, getPaths, loadProject, saveProject, relToRoot, maskSensitiveValue, writeJsonAtomic };
