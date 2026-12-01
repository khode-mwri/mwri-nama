#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 MwriFlix — https://mwri.app

/**
 * One-off repair: restore index.html from the last good commit and re-apply the
 * asset-version bump + free-access tag, writing UTF-8 WITHOUT a BOM.
 *
 * Why this exists: a PowerShell `Get-Content -Raw` + `WriteAllText` round-trip
 * read the Persian HTML as ANSI and wrote it back as UTF-8, which turned every
 * Persian string into mojibake ("Ù…ÙˆØ±ÛŒ" instead of "موری"). All text in this
 * repo is UTF-8, so edits must be done with a UTF-8-aware tool.
 *
 * Run once:  node tools/repair-index-encoding.mjs <good-commit>
 */
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const commit = process.argv[2] || 'e0b3695';

const raw = execFileSync('git', ['show', `${commit}:index.html`], { cwd: repoRoot, maxBuffer: 32 * 1024 * 1024 });
let html = raw.toString('utf8');

const persian = (s) => (s.match(/[\u0600-\u06FF]/g) || []).length;
console.log(`source commit ${commit}`);
console.log(`  persian chars: ${persian(html)}  (must be > 1000)`);
if (persian(html) < 1000) {
  console.error('✗ the source commit does not look like the healthy Persian page');
  process.exit(1);
}

// 1) Version bump for every asset (cache bust after the JS rebuild).
html = html.replace(/\?v=7\.\d+/g, '?v=7.9');

// 2) Free-access campaign script, right after player-compat.
if (!html.includes('js/free-access.js')) {
  const marker = '<script src="js/player-compat.js?v=7.9" defer></script>';
  if (!html.includes(marker)) {
    console.error('✗ player-compat marker not found; aborting so nothing is silently lost');
    process.exit(1);
  }
  html = html.replace(marker, `${marker}\n    <script src="js/free-access.js?v=7.9" defer></script>`);
}

const out = path.join(repoRoot, 'index.html');
writeFileSync(out, html, 'utf8'); // UTF-8, no BOM

const check = execFileSync(process.execPath, ['-e', `
const fs = require('fs');
const b = fs.readFileSync(${JSON.stringify(out)});
const t = b.toString('utf8');
const persian = (t.match(/[\\u0600-\\u06FF]/g) || []).length;
const mojibake = (t.match(/Ù|Ø|Ú|Û/g) || []).length;
const bom = b[0] === 0xEF && b[1] === 0xBB && b[2] === 0xBF;
console.log('written:', 'persian=' + persian, 'mojibake=' + mojibake, 'bom=' + bom);
process.exit(persian > 1000 && mojibake === 0 && !bom ? 0 : 1);
`], { stdio: 'inherit' });

console.log('✓ index.html restored');
