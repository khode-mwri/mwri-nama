#!/usr/bin/env node
/**
 * Builds the minified frontend bundles from the readable sources.
 *
 * History: `js/*.min.js` used to be maintained by hand next to `js/*.js`, which
 * made every fix a two-file edit and drifted the pair apart. index.html loads the
 * .min.js files, so a fix applied only to the readable file never reached users.
 *
 * Run:  npm run build:frontend     (writes js/<name>.min.js)
 *
 * `js/player-compat.js` and `js/free-access.js` are referenced directly (not
 * minified) because they are injected as campaign/patch layers.
 */
import { build } from 'esbuild';
import { readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const jsDir = path.join(repoRoot, 'js');

/** Readable source -> minified output. */
const TARGETS = ['api', 'app', 'auth', 'comments', 'player', 'trailer'];

const kb = (n) => `${(n / 1024).toFixed(1)} KB`;

let totalIn = 0;
let totalOut = 0;

for (const name of TARGETS) {
  const source = path.join(jsDir, `${name}.js`);
  const outfile = path.join(jsDir, `${name}.min.js`);

  const result = await build({
    entryPoints: [source],
    outfile,
    bundle: false,
    minify: true,
    target: ['chrome90', 'safari15', 'firefox90'],
    format: 'iife',
    charset: 'utf8',
    legalComments: 'none',
    write: true
  });

  const inSize = statSync(source).size;
  const outSize = statSync(outfile).size;
  totalIn += inSize;
  totalOut += outSize;

  console.log(`${name.padEnd(10)} ${kb(inSize).padStart(9)}  ->  ${kb(outSize).padStart(9)}${result.errors.length ? '  ERRORS' : ''}`);
}

// Fail loudly if a minified bundle is suspiciously small (minifier or source broken).
for (const name of TARGETS) {
  const outfile = path.join(jsDir, `${name}.min.js`);
  const source = path.join(jsDir, `${name}.js`);
  const ratio = statSync(outfile).size / statSync(source).size;
  if (ratio < 0.25 || ratio > 0.95) {
    console.error(`\n✗ ${name}.min.js has an implausible size ratio (${ratio.toFixed(2)}) — inspect before deploying.`);
    process.exit(1);
  }
}

const stray = readdirSync(jsDir).filter((f) => f.endsWith('.min.js') && !TARGETS.includes(f.replace('.min.js', '')));
if (stray.length) console.log(`\nnote: untouched minified bundles: ${stray.join(', ')}`);

console.log(`\n✓ frontend bundles built: ${kb(totalIn)} -> ${kb(totalOut)}`);
