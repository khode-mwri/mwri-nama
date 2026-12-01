#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 MwriFlix — https://mwri.app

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

// CSS is built too: index.html loads style.min.css, so editing style.css alone
// would never reach users. (This bit us with the hero overlay.)
const CSS_SOURCE = path.join(repoRoot, 'style.css');
const CSS_OUTPUT = path.join(repoRoot, 'style.min.css');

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

// --- CSS: style.css -> style.min.css -----------------------------------------
const cssIn = statSync(CSS_SOURCE).size;
const cssResult = await build({
  entryPoints: [CSS_SOURCE],
  outfile: CSS_OUTPUT,
  minify: true,
  charset: 'utf8',
  legalComments: 'none',
  write: true
});
const cssOut = statSync(CSS_OUTPUT).size;
const cssRatio = cssOut / cssIn;
console.log(`${'style.css'.padEnd(10)} ${kb(cssIn).padStart(9)}  ->  ${kb(cssOut).padStart(9)}${cssResult.errors.length ? '  ERRORS' : ''}`);
if (cssRatio < 0.4 || cssRatio > 0.98) {
  console.error(`\n✗ style.min.css has an implausible size ratio (${cssRatio.toFixed(2)}) — inspect before deploying.`);
  process.exit(1);
}

const stray = readdirSync(jsDir).filter((f) => f.endsWith('.min.js') && !TARGETS.includes(f.replace('.min.js', '')));
if (stray.length) console.log(`\nnote: untouched minified bundles: ${stray.join(', ')}`);

console.log(`\n✓ frontend bundles built: ${kb(totalIn)} -> ${kb(totalOut)}  (+ css ${kb(cssIn)} -> ${kb(cssOut)})`);
