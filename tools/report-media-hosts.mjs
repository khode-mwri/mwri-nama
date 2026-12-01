#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 MwriFlix — https://mwri.app

/**
 * Reports every media host currently used by the live catalog.
 *
 * Why: `isAllowedStreamUrl()` keeps an explicit host allow-list (it is the SSRF
 * boundary for /api/stream). When the content provider migrates to new CDN
 * hostnames, the list goes stale and playback breaks for everyone with a 403 —
 * silently, because it looks like a client bug. This script makes the drift
 * visible in one command:
 *
 *   node tools/report-media-hosts.mjs
 *
 * It prints host -> count and flags every host that the allow-list would reject.
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const BASE = process.env.MWRI_BASE || 'https://mwri.app';

/** Reads the allow-list straight out of src/utils/helpers.js (single source of truth). */
function readAllowList() {
  const helpersPath = path.join(repoRoot, 'src/utils/helpers.js');
  if (!existsSync(helpersPath)) {
    // The allow-list lives in the proprietary backend, which is no longer part of
    // this repository (khode-mwri/mwri-core, README: "Where is the backend?").
    console.error('report-media-hosts: src/utils/helpers.js is not in this checkout.');
    console.error('  The stream allow-list is server-side and private now. Run this from a tree');
    console.error('  that has both halves (mwri-core: ./deploy.sh --dry-run, then cd site).');
    process.exit(1);
  }
  const src = readFileSync(helpersPath, 'utf8');
  const block = /const allowedMediaDomains = \[([\s\S]*?)\];/.exec(src);
  const domains = block ? [...block[1].matchAll(/'([^']+)'/g)].map((m) => m[1]) : [];
  const pattern = /const mediaFamilyPattern = (\/.+\/);/.exec(src);
  return { domains, pattern: pattern ? pattern[1] : null };
}

async function fetchCatalogSources() {
  const endpoints = [
    'movie/by/filtres/32/imdb/0',
    'movie/by/filtres/32/imdb/1',
    'movie/by/filtres/0/created/0',
    'movie/by/filtres/0/created/1',
    'serie/by/filtres/32/imdb/0',
    'serie/by/filtres/0/created/0'
  ];
  const urls = [];
  for (const ep of endpoints) {
    const res = await fetch(`${BASE}/api/proxy?endpoint=${encodeURIComponent(ep)}&count=30`, {
      headers: { Referer: `${BASE}/`, Origin: BASE }
    });
    if (!res.ok) {
      console.warn(`  ! ${ep} -> HTTP ${res.status} (skipped)`);
      continue;
    }
    const list = await res.json().catch(() => null);
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      for (const s of item.sources || []) if (s.url) urls.push(s.url);
    }
  }
  return urls;
}

const { domains, pattern } = readAllowList();
const allowRe = pattern ? new RegExp(pattern.slice(1, pattern.lastIndexOf('/'))) : null;

const urls = await fetchCatalogSources();
const hosts = new Map();
for (const u of urls) {
  try {
    const h = new URL(u).hostname.toLowerCase();
    hosts.set(h, (hosts.get(h) || 0) + 1);
  } catch {}
}

const allowed = (h) => domains.some((d) => h === d || h.endsWith('.' + d)) || (allowRe && allowRe.test(h));

console.log(`catalog sources: ${urls.length}   unique hosts: ${hosts.size}\n`);
let blocked = 0;
for (const [host, count] of [...hosts.entries()].sort((a, b) => b[1] - a[1])) {
  const ok = allowed(host);
  if (!ok) blocked++;
  console.log(`  ${ok ? 'OK  ' : 'BLOCKED'} ${String(count).padStart(4)}  ${host}`);
}

console.log(`\nallow-list: ${domains.length} domains + family pattern ${pattern || '(none)'}`);
if (blocked > 0) {
  console.error(`\n✗ ${blocked} host(s) used by the catalog are NOT allowed by isAllowedStreamUrl().`);
  console.error('  Playback will fail with 403 for those sources. Add them to');
  console.error('  src/utils/helpers.js -> allowedMediaDomains (or extend mediaFamilyPattern).');
  process.exit(1);
}
console.log('\n✓ every catalog host is allowed');
