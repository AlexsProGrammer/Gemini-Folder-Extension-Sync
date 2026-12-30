import { readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(scriptDir, '..');

const supportedTargets = ['chrome', 'firefox'];

// Each entry is built on its own, so every output is one classic script without imports.
// The first one empties the output folder and copies public/.
const entries = [
  { name: 'content', source: 'src/content/index.ts', fileName: 'content.js' },
  { name: 'background', source: 'src/background.ts', fileName: 'background.js' },
  { name: 'grantPermission', source: 'src/grantPermission.ts', fileName: 'grant-permission.js' },
  { name: 'settings', source: 'src/settingsPage.ts', fileName: 'settings.js' }
];

function parseRequestedTargets(argv) {
  const requested = [];
  for (const arg of argv) {
    if (!arg.startsWith('--target=')) {
      continue;
    }
    const target = arg.slice('--target='.length);
    if (!supportedTargets.includes(target)) {
      throw new Error(`Unknown build target "${target}". Supported targets: ${supportedTargets.join(', ')}`);
    }
    requested.push(target);
  }
  return requested.length > 0 ? [...new Set(requested)] : supportedTargets;
}

async function patchManifestForTarget(manifestPath, target) {
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));

  if (target === 'chrome') {
    manifest.background = { service_worker: 'background.js' };
    delete manifest.browser_specific_settings;
  } else {
    manifest.background = { scripts: ['background.js'] };
  }

  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 4)}\n`);
}

async function buildEntry({ name, source, fileName }, target, isFirst, watch) {
  const outDir = `dist/${target}`;
  // Every rebuild copies public/manifest.json again, so it is patched after each write.
  const patchManifest = {
    name: 'patch-manifest',
    writeBundle: () => patchManifestForTarget(resolve(rootDir, outDir, 'manifest.json'), target)
  };

  await build({
    configFile: false,
    root: rootDir,
    publicDir: isFirst ? 'public' : false,
    plugins: isFirst ? [patchManifest] : [],
    build: {
      outDir,
      // In watch mode a rebuild of one entry must not delete the others.
      emptyOutDir: isFirst && !watch,
      sourcemap: true,
      watch: watch ? {} : null,
      rolldownOptions: {
        // Vite's helper for dynamic imports reads import.meta, which classic scripts do not have.
        transform: { define: { 'import.meta': '{}' } },
        input: {
          [name]: resolve(rootDir, source)
        },
        output: {
          entryFileNames: fileName,
          format: 'iife',
          codeSplitting: false
        }
      }
    }
  });
}

const args = process.argv.slice(2);
const watch = args.includes('--watch');

for (const target of parseRequestedTargets(args)) {
  for (const [index, entry] of entries.entries()) {
    await buildEntry(entry, target, index === 0, watch);
  }
  console.log(`[build] target=${target} -> dist/${target}${watch ? ' (watching)' : ''}`);
}
