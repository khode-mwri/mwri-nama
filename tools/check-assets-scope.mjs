#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 MwriFlix — https://mwri.app

/**
 * Asset-scope guard for the Cloudflare Workers `assets` binding.
 *
 * Why this exists: `wrangler.json` publishes the repository root as static
 * assets. Until 2026-11-30 that meant `https://mwri.app/src/payments/routes.js`
 * served the whole backend — including API keys — to anyone who asked, because
 * `.assetsignore` only listed a handful of files. AI scrapers harvested it.
 *
 * The backend (`src/`, `_worker.js`, `migrations/`) no longer lives in this
 * repository: it is proprietary and private (khode-mwri/mwri-core, see README
 * "Where is the backend?"). This guard stays anyway, for two reasons: a stray
 * copy of the server code appearing here must fail the check instead of leaking,
 * and the same guard runs inside the private deploy flow (mwri-core/deploy.sh)
 * against the assembled deploy tree, where src/ does exist again.
 *
 * This script refuses to let that happen again: it reproduces the ignore rules,
 * computes the exact set of files that would be uploaded, and requires every one
 * of them to match an explicit allow-list. A new file in the repo therefore
 * cannot silently become public — the check fails and a human has to decide.
 *
 * Run before any deploy:   node tools/check-assets-scope.mjs
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');

/** Files that are allowed to be public. Anything else is a failure. */
const ALLOWED = [
  /^js\/config\.js$/, // runtime config + the app transport shim (no secrets)
  /^js\/back-button\.js$/, // hardware back handler (app only) // runtime config + the app transport shim (no secrets)
  /^js\/posters\.js$/, // TMDB poster upgrader (no secrets)
  /^js\/search-rank\.js$/, // search relevance ranking (no secrets) // TMDB poster upgrader (no secrets)

  /^index\.html$/,
  /^style(\.min)?\.css$/,
  /^manifest\.json$/,
  /^robots\.txt$/,
  /^sitemap\.xml$/,
  /^21615998\.txt$/, // Enamad verification file
  /^favicon\.svg$/,
  /^icon\.svg$/,
  /^logo(-sm)?\.(jpg|webp)$/,
  /^enamad-logo\.png$/,
  /^og-image\.(jpg|svg)$/,
  /^js\/(api|app|auth|comments|player|trailer)\.min\.js$/,
  /^js\/player-compat\.js$/,
  /^js\/posters\.js$/, // catalogue->TMDB poster upgrade (loaded raw by index.html, no secrets)
  /^js\/hero-curated\.js$/, // curated "most famous" hero list (titles only, no secrets)
  /^js\/free-access\.js$/, // temporary «رایگان تا ۳۰ دی» campaign (loaded by index.html, no secrets)
  /^terms\.html$/, // public terms-of-use page (static, no secrets)
  /^LICENSE$/, // the GPL text is intentionally public here as well
  // Asset-layer configuration, not a servable file: Workers parse `_headers`
  // and apply it to static-asset responses instead of uploading it as a route
  // (https://developers.cloudflare.com/workers/static-assets/headers/). It has
  // to sit in the published root all the same, exactly like `.assetsignore`,
  // because that root is the only directory wrangler uploads.
  /^_headers$/,
  /^fonts\/[A-Za-z0-9._-]+\.woff2$/
];

/** Hard denials, independent of the allow-list (defence in depth). */
const FORBIDDEN = [
  /^src\//,
  /^migrations\//,
  /^app\//,
  /^tools\//,
  /^scripts\//,
  /^\.github\//,
  /^node_modules\//,
  /^_worker\.js$/,
  /^wrangler\.(json|jsonc|toml)$/,
  /^package(-lock)?\.json$/,
  /\.(sql|md|py|mjs|ya?ml|toml|jks|keystore|apk|aab|map|env)$/i
];

/** Secret-shaped content that must never be publishable, even in an allowed file. */
const SECRET_PATTERNS = [
  { name: 'BitPay-style key', re: /\b0c012-[0-9a-f-]{20,}/i },
  { name: 'Telegram bot token', re: /\b\d{8,10}:AA[A-Za-z0-9_-]{30,}/ },
  { name: 'Google API key', re: /\bAIza[0-9A-Za-z_-]{30,}/ },
  { name: 'Gemini key', re: /\bAQ\.[A-Za-z0-9_-]{30,}/ },
  { name: 'GitHub token', re: /\bgh[pousr]_[A-Za-z0-9]{30,}/ },
  { name: 'OpenAI-style key', re: /\bsk-[A-Za-z0-9]{32,}/ },
  { name: 'private key block', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: 'JWT', re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/ }
];

// ---------------------------------------------------------------------------
// .assetsignore parsing (gitignore-style subset: comments, dirs, *, ?, **)
// ---------------------------------------------------------------------------
const ignoreRaw = readFileSync(path.join(repoRoot, '.assetsignore'), 'utf8');

function globToRegExp(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') {
      re += '.*';
      i++;
    } else if (c === '*') {
      re += '[^/]*';
    } else if (c === '?') {
      re += '[^/]';
    } else if ('\\^$.|+()[]{}'.includes(c)) {
      re += '\\' + c;
    } else {
      re += c;
    }
  }
  return new RegExp(`^${re}$`);
}

const ignoreRules = ignoreRaw
  .split(/\r?\n/)
  .map((l) => l.trim())
  .filter((l) => l && !l.startsWith('#'))
  .map((raw) => {
    const dirOnly = raw.endsWith('/');
    const body = dirOnly ? raw.slice(0, -1) : raw;
    return { raw, dirOnly, re: globToRegExp(body) };
  });

function isIgnored(relPath, isDir) {
  const parts = relPath.split('/');
  const base = parts[parts.length - 1];

  for (const rule of ignoreRules) {
    if (rule.dirOnly && !isDir) continue;
    // match either the full relative path or just the basename (gitignore semantics)
    if (rule.re.test(relPath) || rule.re.test(base)) return true;
  }
  // a parent directory being ignored also ignores the child
  for (let i = 1; i < parts.length; i++) {
    const ancestor = parts.slice(0, i).join('/');
    for (const rule of ignoreRules) {
      if (!rule.dirOnly) continue;
      if (rule.re.test(ancestor) || rule.re.test(parts[i - 1])) return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// Walk the tree the same way wrangler does (repo root, minus ignored paths)
// ---------------------------------------------------------------------------
const published = [];

function walk(dirAbs, dirRel) {
  for (const entry of readdirSync(dirAbs, { withFileTypes: true })) {
    const rel = dirRel ? `${dirRel}/${entry.name}` : entry.name;
    const abs = path.join(dirAbs, entry.name);
    const isDir = entry.isDirectory();

    // wrangler reads .assetsignore as configuration and never uploads it
    // (verified: https://mwri.app/.assetsignore is a 404, asset count matches
    // this list minus that file).
    if (rel === '.assetsignore') continue;

    if (isIgnored(rel, isDir)) continue;
    if (isDir) {
      walk(abs, rel);
    } else {
      published.push(rel);
    }
  }
}

walk(repoRoot, '');
published.sort();

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------
const failures = [];

for (const rel of published) {
  const forbidden = FORBIDDEN.find((re) => re.test(rel));
  if (forbidden) {
    failures.push(`${rel}: matches the FORBIDDEN pattern ${forbidden} — it would be served publicly at https://mwri.app/${rel}`);
    continue;
  }
  if (!ALLOWED.some((re) => re.test(rel))) {
    failures.push(`${rel}: is not in the ALLOWED public-asset list (repo root is published verbatim)`);
    continue;
  }

  if (/\.(js|html|css|json|txt|svg)$/i.test(rel)) {
    const text = readFileSync(path.join(repoRoot, rel), 'utf8');
    for (const { name, re } of SECRET_PATTERNS) {
      if (re.test(text)) {
        failures.push(`${rel}: contains something that looks like a ${name}`);
      }
    }
  }
}

// Keep the public surface stable: shout when a known asset disappears.
const expected = ['index.html', 'style.min.css', 'js/app.min.js', 'js/api.min.js', 'js/player.min.js', 'js/player-compat.js'];
for (const must of expected) {
  if (!published.includes(must)) {
    failures.push(`${must}: expected to be published but is missing (broken .assetsignore rule?)`);
  }
}

console.log(`public assets that would be uploaded: ${published.length}`);
for (const rel of published) console.log(`  + /${rel}`);

if (failures.length) {
  console.error(`\nFAILED — ${failures.length} problem(s):`);
  for (const f of failures) console.error(`  ✗ ${f}`);
  console.error('\nFix .assetsignore or the ALLOWED list in tools/check-assets-scope.mjs before deploying.');
  process.exit(1);
}

console.log('\n✓ asset scope OK — no server code, no secrets, nothing unexpected is published');
