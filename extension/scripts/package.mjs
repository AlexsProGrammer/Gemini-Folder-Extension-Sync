import { spawnSync } from 'node:child_process';
import { mkdir, readFile, writeFile, lstat, realpath, copyFile } from 'node:fs/promises';
import { dirname, resolve, relative, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const FIREFOX_ID = 'gemini-folder-sync@pro-grammer.de';
const REQUIRED_PAGES = ['grant-permission.html', 'grant-permission.js', 'settings.html', 'settings.js'];

const target = process.argv.slice(2).find((arg) => arg.startsWith('--target='))?.slice('--target='.length);
if (target !== 'chrome' && target !== 'firefox') {
  throw new Error('Usage: node scripts/package.mjs --target=chrome|firefox');
}

function run(command, args, cwd = root) {
  const result = spawnSync(command, args, { cwd, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} exited with status ${result.status}`);
}

run(process.execPath, [resolve(root, 'scripts/build.mjs'), `--target=${target}`]);
const dist = resolve(root, 'dist', target);
const manifest = JSON.parse(await readFile(resolve(dist, 'manifest.json'), 'utf8'));
if (!/^\d+(?:\.\d+){0,3}$/.test(manifest.version)) throw new Error('Invalid extension version');
if (target === 'chrome') {
  if (manifest.background?.service_worker !== 'background.js') {
    throw new Error('Expected Chrome manifest background.service_worker to be "background.js"');
  }
  if (manifest.browser_specific_settings) {
    throw new Error('Unexpected browser_specific_settings in Chrome manifest');
  }
} else {
  if (manifest.browser_specific_settings?.gecko?.id !== FIREFOX_ID) {
    throw new Error(`Unexpected browser_specific_settings.gecko.id: ${manifest.browser_specific_settings?.gecko?.id}`);
  }
  if (!manifest.background?.scripts?.length) {
    throw new Error('Expected Firefox manifest background.scripts to be populated');
  }
}

const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
const prefix = target === 'chrome' ? 'store-upload' : 'firefox-upload';
const suffix = target === 'chrome' ? 'webstore' : 'firefox';
const output = resolve(root, `release/${prefix}-${manifest.version}-${stamp}`);
const unpacked = resolve(output, 'unpacked');
const archive = resolve(output, `gemini-projects-${manifest.version}-${suffix}-${stamp}.zip`);

// Package only manifest-referenced resources and dynamic extension pages, excluding source maps and dev files.
const files = new Set(['manifest.json', ...REQUIRED_PAGES]);
if (manifest.background?.service_worker) files.add(manifest.background.service_worker);
for (const script of manifest.background?.scripts ?? []) files.add(script);
for (const script of manifest.content_scripts ?? []) {
  for (const file of [...(script.js ?? []), ...(script.css ?? [])]) files.add(file);
}
for (const icons of [manifest.icons, manifest.action?.default_icon]) {
  for (const file of typeof icons === 'string' ? [icons] : Object.values(icons ?? {})) files.add(file);
}
for (const file of files) {
  const source = resolve(dist, file);
  const path = relative(dist, source);
  const stat = await lstat(source);
  const resolvedPath = relative(dist, await realpath(source));
  if (!path || path.startsWith('..') || isAbsolute(path) || !stat.isFile()
      || stat.isSymbolicLink() || resolvedPath.startsWith('..') || isAbsolute(resolvedPath)) {
    throw new Error(`Invalid package resource: ${file}`);
  }
  const destination = resolve(unpacked, path);
  await mkdir(dirname(destination), { recursive: true });
  if (file.endsWith('.js')) {
    const text = await readFile(source, 'utf8');
    await writeFile(destination, text.replace(/^\/\/# sourceMappingURL=.*(?:\r?\n|$)/gm, ''));
  } else {
    await copyFile(source, destination);
  }
}

if (process.platform === 'win32') {
  const quote = (value) => `'${value.replace(/'/g, "''")}'`;
  run('powershell', ['-NoProfile', '-Command',
    `$ErrorActionPreference = 'Stop'; Compress-Archive -Path ${quote(resolve(unpacked, '*'))} -DestinationPath ${quote(archive)}`]);
} else {
  run('zip', ['-q', '-r', archive, '.'], unpacked);
}
console.log(`Package: ${archive}`);
console.log(`Runtime resources (${files.size}): ${[...files].join(', ')}`);
