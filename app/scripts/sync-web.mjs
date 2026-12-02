// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 MwriFlix — https://mwri.app

/**
 * Copies the website bundle from the repo root into app/www (the Capacitor webDir),
 * then builds and injects the native bridge shims.
 *
 * Why a whitelist instead of "copy everything":
 *  - the repo root is also the Cloudflare Workers assets directory, so it contains
 *    backend/worker files that must never end up inside the APK;
 *  - it keeps the APK small (only minified JS ships).
 *
 * Bridge order matters: index.js defines window.MwriNative, client.js patches
 * window.fetch so the app attestation header (X-Mwri-App) is attached to the
 * same-origin /api/* calls, the feature shims attach to MwriNative, and the
 * whole bundle is injected BEFORE js/api.min.js so that the fetch patch, the
 * secure-token restore and the player patch land before the site code runs.
 * (client.js must stay after index.js — it reads window.MwriNative /
 * window.MwriNativeReady — and before secure.js, which does not care but keeps
 * the pre-network patch as early as possible.)
 *
 * Run: npm run sync:web   (before `cap sync android`)
 */
import { cp, mkdir, rm, stat, readFile, writeFile, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(here, '..');
const repoRoot = path.resolve(appDir, '..');
const outDir = path.join(appDir, 'www');
const bridgeDir = path.join(appDir, 'native-bridge');

// Files copied as-is if present.
const FILES = [
  'index.html',
  'style.min.css',
  'manifest.json',
  'favicon.svg',
  'icon.svg',
  'logo-sm.jpg',
  'logo.jpg',
  'logo.webp',
  'enamad-logo.png',
  'og-image.jpg',
  'og-image.svg'
];

// Directories copied (js/ is filtered, see copyJsDir).
const DIRS = ['js', 'fonts'];

// Inside js/, only ship the minified bundles used by index.html, plus the
// unminified patches loaded directly by index.html (player-compat.js, the
// download manager downloads.js, the temporary «رایگان تا ۳۰ دی» campaign file
// free-access.js and the curated hero list hero-curated.js — index.html loads it
// before app.min.js).
const JS_KEEP = /(\.min\.js|^player-compat\.js|^downloads\.js|^free-access\.js|^hero-curated\.js)$/;

// Files that must never be shipped even if present.
const NEVER = [/\.map$/, /\.ts$/, /^_worker\.js$/, /\.sql$/];

// Concatenation order of the native shims.
//   index.js   defines window.MwriNative + the readiness flag
//   client.js  patches window.fetch (X-Mwri-App attestation header)
//   secure.js  encrypted-token mirror / biometric gate
//   player.js  /api/stream interception for the native player
//   download.js download interception
// Each file is an independent IIFE that no-ops when Capacitor is absent, so a
// missing or reordered entry degrades the corresponding feature only.
const BRIDGE_ORDER = ['index.js', 'client.js', 'secure.js', 'player.js', 'download.js'];

const blocked = (name) => NEVER.some((re) => re.test(name));
const kb = (n) => `${(n / 1024).toFixed(1)} KB`;

async function copyFile(rel) {
  const src = path.join(repoRoot, rel);
  if (!existsSync(src)) {
    console.warn(`  ! missing (skipped): ${rel}`);
    return 0;
  }
  const dst = path.join(outDir, rel);
  await mkdir(path.dirname(dst), { recursive: true });
  await cp(src, dst);
  return (await stat(dst)).size;
}

async function copyJsDir() {
  const srcDir = path.join(repoRoot, 'js');
  if (!existsSync(srcDir)) return 0;
  const dstDir = path.join(outDir, 'js');
  await mkdir(dstDir, { recursive: true });

  let total = 0;
  for (const entry of await readdir(srcDir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    if (!JS_KEEP.test(entry.name) || blocked(entry.name)) continue;
    const dst = path.join(dstDir, entry.name);
    await cp(path.join(srcDir, entry.name), dst);
    total += (await stat(dst)).size;
  }
  return total;
}

async function copyDir(rel) {
  const src = path.join(repoRoot, rel);
  if (!existsSync(src)) {
    console.warn(`  ! missing (skipped): ${rel}/`);
    return 0;
  }
  if (rel === 'js') return copyJsDir();

  await cp(src, path.join(outDir, rel), {
    recursive: true,
    filter: (s) => !blocked(path.basename(s))
  });
  return 0;
}

/**
 * Concatenates the native shims into www/native-bridge.js.
 * Missing shims are skipped with a warning so partial work still builds.
 */
async function buildBridgeBundle() {
  const parts = [];
  for (const name of BRIDGE_ORDER) {
    const file = path.join(bridgeDir, name);
    if (!existsSync(file)) {
      console.warn(`  ! bridge shim missing (skipped): native-bridge/${name}`);
      continue;
    }
    parts.push(`/* ===== native-bridge/${name} ===== */\n${await readFile(file, 'utf8')}`);
  }
  if (parts.length === 0) {
    console.warn('  ! no native bridge shims found; the app will run as a plain web wrapper');
    return 0;
  }
  const out = path.join(outDir, 'native-bridge.js');
  await writeFile(out, `${parts.join('\n\n')}\n`, 'utf8');
  return (await stat(out)).size;
}

/** Injects the bridge <script> before the site bundles (all of which are defer). */
async function injectBridgeTag() {
  const indexPath = path.join(outDir, 'index.html');
  let html = await readFile(indexPath, 'utf8');
  if (html.includes('native-bridge.js')) return false;

  const tag = '<script src="native-bridge.js" defer></script>\n    ';
  const marker = '<script src="js/api.min.js';
  const marker2 = '<script type="module" src="js/api.min.js';

  if (html.includes(marker)) {
    html = html.replace(marker, tag + marker);
  } else if (html.includes(marker2)) {
    html = html.replace(marker2, tag + marker2);
  } else if (html.includes('</head>')) {
    html = html.replace('</head>', `    ${tag}</head>`);
  } else {
    html = html.replace('</body>', `${tag}</body>`);
  }

  await writeFile(indexPath, html, 'utf8');
  return true;
}

async function main() {
  console.log(`repo root : ${repoRoot}`);
  console.log(`web dir   : ${outDir}\n`);

  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });

  let total = 0;
  for (const f of FILES) total += await copyFile(f);
  for (const d of DIRS) total += await copyDir(d);

  console.log(`\n• site bundle: ${kb(total)} of top-level files copied`);

  const bridgeSize = await buildBridgeBundle();
  if (bridgeSize > 0) console.log(`• native bridge: ${kb(bridgeSize)}`);

  const injected = await injectBridgeTag();
  console.log(`• bridge tag: ${injected ? 'injected' : 'already present'}`);

  if (!existsSync(path.join(outDir, 'index.html'))) {
    console.error('\n✗ index.html missing — refusing to continue.');
    process.exit(1);
  }

  console.log('\n✓ web bundle ready');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
