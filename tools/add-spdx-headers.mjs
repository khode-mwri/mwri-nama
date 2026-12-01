#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 MwriFlix — https://mwri.app

/**
 * Adds the SPDX licence identifier and a copyright line to every source file
 * that ships publicly, so authorship travels with the code even after a fork.
 *
 * Idempotent: files that already carry an SPDX line are left untouched.
 * Never touches generated bundles (js/*.min.js, style.min.css) — those are built
 * from the sources and would lose the header on the next build anyway.
 *
 *   node tools/add-spdx-headers.mjs          # apply
 *   node tools/add-spdx-headers.mjs --check  # report only, exit 1 if any file is missing the header
 */
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');

const SPDX = 'GPL-3.0-only';
const HOLDER = 'Copyright (C) 2026 MwriFlix — https://mwri.app';

/** Directory prefixes (relative, slash-separated) that hold public source. */
const ROOTS = ['js', 'tools', 'app/native-bridge', 'app/scripts', 'app/android/app/src/main/java'];

/** Extensions we annotate, with the comment syntax to use. */
const STYLES = {
  '.js': (body) => `// SPDX-License-Identifier: ${SPDX}\n// ${HOLDER}\n\n${body}`,
  '.mjs': (body) => `// SPDX-License-Identifier: ${SPDX}\n// ${HOLDER}\n\n${body}`,
  '.cjs': (body) => `// SPDX-License-Identifier: ${SPDX}\n// ${HOLDER}\n\n${body}`,
  '.java': (body) => `/*\n * SPDX-License-Identifier: ${SPDX}\n * ${HOLDER}\n */\n\n${body}`,
  '.css': (body) => `/* SPDX-License-Identifier: ${SPDX} — ${HOLDER} */\n\n${body}`
};

const SKIP = /\.min\.(js|css)$/i;

function walk(dirAbs, out = []) {
  let entries;
  try {
    entries = readdirSync(dirAbs, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === 'build' || entry.name === '.gradle') continue;
    const full = path.join(dirAbs, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (STYLES[path.extname(entry.name)] && !SKIP.test(entry.name)) out.push(full);
  }
  return out;
}

const checkOnly = process.argv.includes('--check');

/**
 * Inserts the header while keeping a `#!` shebang on line 1 — a script whose
 * shebang is not the first line cannot be executed, which is exactly the bug
 * this helper had on its first run.
 */
function withHeader(text, style) {
  let shebang = '';
  let body = text;

  if (body.startsWith('#!')) {
    const nl = body.indexOf('\n');
    shebang = body.slice(0, nl);
    body = body.slice(nl + 1);
  } else {
    // Repair files where a previous run pushed the shebang below the header.
    const lines = body.split('\n');
    const limit = Math.min(lines.length, 6);
    for (let i = 0; i < limit; i++) {
      if (lines[i].startsWith('#!')) {
        shebang = lines[i];
        lines.splice(i, 1);
        body = lines.join('\n');
        break;
      }
    }
  }

  const headed = style(body);
  return shebang ? `${shebang}\n${headed}` : headed;
}

const touched = [];
const missing = [];

for (const rel of ROOTS) {
  for (const file of walk(path.join(repoRoot, rel))) {
    const buf = readFileSync(file);
    // A BOM would break Java and look wrong in JS; refuse rather than silently rewrite.
    if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
      console.error(`✗ ${path.relative(repoRoot, file)} starts with a BOM — fix that first`);
      process.exitCode = 1;
      continue;
    }
    const text = buf.toString('utf8');
    const head = text.split('\n').slice(0, 6).join('\n');
    const hasHeader = /SPDX-License-Identifier/.test(head);
    const shebangBroken = text.startsWith('#!') === false && /^#!/.test(text.split('\n').slice(1, 6).join('\n'));

    if (hasHeader && !shebangBroken) continue;

    missing.push(path.relative(repoRoot, file).split(path.sep).join('/'));
    if (checkOnly) continue;

    // Strip an existing header before re-inserting so repair is idempotent.
    const stripped = hasHeader
      ? text.replace(/^(\/\/ SPDX-License-Identifier:[^\n]*\n\/\/ Copyright[^\n]*\n\n|#!.*\n\/\/ SPDX-License-Identifier:[^\n]*\n\/\/ Copyright[^\n]*\n\n|\/\*\n \* SPDX-License-Identifier:[^\n]*\n \* Copyright[^\n]*\n \*\/\n\n)\s*/, '')
      : text;

    writeFileSync(file, withHeader(stripped, STYLES[path.extname(file)]), 'utf8');
    touched.push(path.relative(repoRoot, file).split(path.sep).join('/'));
  }
}

const list = checkOnly ? missing : touched;
console.log(`${checkOnly ? 'missing headers' : 'headers added'}: ${list.length}`);
for (const f of list) console.log(`  ${f}`);

if (checkOnly && missing.length) {
  console.error('\n✗ run `node tools/add-spdx-headers.mjs` to fix');
  process.exit(1);
}
