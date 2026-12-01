#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 MwriFlix — https://mwri.app

/**
 * Rewrites the whole git history, replacing leaked credential values with
 * placeholders, so the repository can be published safely.
 *
 * Why this exists: credentials used to be hardcoded in `src/**`. A later commit
 * moved them into Worker secrets, but `git log -p` still contained the old
 * literals — a public repo republishes them through history.
 *
 * Design note (important): this file must NOT contain any real credential value.
 * It only knows *shapes* (provider prefixes, lengths, character classes). The
 * exact values are supplied at run time through a patterns file that is never
 * committed:
 *
 *   # one-off, values not committed:
 *   cat > /tmp/patterns.json <<'JSON'
 *   [["0c012-XXXXXXXXXXXX", "REDACTED_BITPAY_KEY"], ["<telegram token>", "REDACTED_TELEGRAM_TOKEN"]]
 *   JSON
 *
 *   node tools/purge-history-secrets.mjs --patterns /tmp/patterns.json --dry-run
 *   node tools/purge-history-secrets.mjs --patterns /tmp/patterns.json
 *   rm /tmp/patterns.json
 *
 * Afterwards: force-push main, delete the old tags on the remote, re-push the new
 * ones, then re-run with --dry-run to prove zero occurrences.
 *
 * Shape patterns below catch the common providers without embedding any value.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');

/** Provider shapes -> placeholder. Order: most specific first. */
const SHAPES = [
  [/\b0c012-[0-9a-f]{8,}\b/g, 'REDACTED_BITPAY_KEY'],
  [/\b\d{9,10}:AA[A-Za-z0-9_-]{33}\b/g, 'REDACTED_TELEGRAM_BOT_TOKEN'],
  [/\bAQ\.[A-Za-z0-9_-]{40,}\b/g, 'REDACTED_GEMINI_KEY'],
  [/\bre_[A-Za-z0-9_]{20,}\b/g, 'REDACTED_RESEND_KEY'],
  [/\bqp[A-Za-z0-9]{20,}\b/g, 'REDACTED_SMSIR_KEY'],
  [/\bghp_[A-Za-z0-9]{30,}\b/g, 'REDACTED_GITHUB_TOKEN'],
  [/\bcfut_[A-Za-z0-9]{20,}\b/g, 'REDACTED_CLOUDFLARE_TOKEN'],
  [/\bsk-[A-Za-z0-9]{32,}\b/g, 'REDACTED_OPENAI_KEY'],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, 'REDACTED_SLACK_TOKEN'],
  [/\bAIza[0-9A-Za-z_-]{35}\b/g, 'REDACTED_GOOGLE_API_KEY']
];

const TEXT_EXT = /\.(js|mjs|cjs|json|html|css|md|txt|xml|ya?ml|java|gradle|sql|svg|py|toml|sh|properties)$/i;
const SKIP_DIRS = new Set(['node_modules', '.git', 'build', 'www', '.gradle', '.wrangler', '.tmp']);

/** Exact values from an external file: [["literal", "TOKEN"], ...] */
function loadExactPatterns(file) {
  if (!file) return [];
  if (!existsSync(file)) {
    console.error(`✗ patterns file not found: ${file}`);
    process.exit(2);
  }
  const pairs = JSON.parse(readFileSync(file, 'utf8'));
  return pairs.map(([literal, token]) => [new RegExp(literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'), token]);
}

const patternsFileIndex = process.argv.indexOf('--patterns');
const patternsFile = patternsFileIndex !== -1 ? process.argv[patternsFileIndex + 1] : null;
const replacements = [...loadExactPatterns(patternsFile), ...SHAPES];

// --- tree rewrite (invoked by git filter-branch for each commit) ------------
if (process.argv.includes('--rewrite-tree')) {
  const target = process.argv[process.argv.indexOf('--rewrite-tree') + 1] || process.cwd();
  const envPatterns = process.env.MWRI_PURGE_PATTERNS;
  const active = envPatterns ? [...loadExactPatterns(envPatterns), ...SHAPES] : SHAPES;

  let changed = 0;
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '.git') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) walk(full);
        continue;
      }
      if (!TEXT_EXT.test(entry.name)) continue;
      let text;
      try {
        text = readFileSync(full, 'utf8');
      } catch {
        continue;
      }
      let next = text;
      for (const [re, token] of active) next = next.replace(re, token);
      if (next !== text) {
        writeFileSync(full, next, 'utf8');
        changed++;
      }
    }
  };
  walk(target);
  if (changed) process.stderr.write(`  rewrote ${changed} file(s)\n`);
  process.exit(0);
}

// --- driver ----------------------------------------------------------------
const dryRun = process.argv.includes('--dry-run');
const scan = () =>
  execFileSync('git', ['log', '--all', '-p', '--no-color'], {
    cwd: repoRoot,
    maxBuffer: 512 * 1024 * 1024,
    encoding: 'utf8'
  });

console.log(`repo: ${repoRoot}`);
console.log(`exact patterns: ${patternsFile ? path.basename(patternsFile) : '(none — shape matching only)'}`);
console.log(`mode: ${dryRun ? 'dry-run' : 'rewrite history'}\n`);

const before = scan();
let total = 0;
for (const [re, token] of replacements) {
  const hits = (before.match(new RegExp(re.source, 'g')) || []).length;
  if (hits) {
    total += hits;
    console.log(`  ${token.padEnd(30)} ${hits}`);
  }
}
console.log(`\ntotal leaked literals: ${total}`);
if (total === 0) {
  console.log('\n✓ history is clean');
  process.exit(0);
}
if (dryRun) process.exit(0);

// filter-branch needs a helper outside the tree it rewrites.
const helper = path.join(repoRoot, '..', '.mwri-purge-helper.cjs');
writeFileSync(
  helper,
  `const { execFileSync } = require('child_process');
execFileSync(process.execPath, [${JSON.stringify(path.join(repoRoot, 'tools', 'purge-history-secrets.mjs'))}, '--rewrite-tree', process.cwd()], { stdio: 'inherit' });
`,
  'utf8'
);

try {
  execFileSync(
    'git',
    ['filter-branch', '--force', '--tree-filter', `node "${helper}"`, '--tag-name-filter', 'cat', '--', '--all'],
    { cwd: repoRoot, stdio: 'inherit', env: { ...process.env, MWRI_PURGE_PATTERNS: patternsFile || '' } }
  );
} finally {
  try {
    execFileSync('git', ['for-each-ref', '--format=%(refname)', 'refs/original/'], { cwd: repoRoot })
      .toString()
      .split('\n')
      .filter(Boolean)
      .forEach((ref) => execFileSync('git', ['update-ref', '-d', ref], { cwd: repoRoot }));
  } catch {}
}

const after = scan();
const remaining = replacements.reduce((sum, [re]) => sum + ((after.match(new RegExp(re.source, 'g')) || []).length), 0);
console.log(`\nremaining: ${remaining}`);
process.exit(remaining === 0 ? 0 : 1);
