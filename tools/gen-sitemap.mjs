#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 MwriFlix — https://mwri.app

/**
 * Regenerate `/sitemap.xml` from the live catalogue.
 *
 * Why this exists: the sitemap used to be a hand-written list. It drifted into
 * a graveyard — 91 URLs, ids from the retired `34xxx` range while the live
 * catalogue was already at `36xxx`, plus two spam entries (`34730`, `34731`)
 * that the site itself filters out. A sitemap that advertises dead or spam
 * pages is worse than none: crawlers spend their budget on 404-shaped URLs and
 * the ranking signal goes to pages no visitor can open.
 *
 * So this script asks the same endpoints the site asks (js/api.js), applies the
 * same junk rules the site applies, and emits URLs in exactly the shape the
 * site itself pushes into the address bar (js/app.js `openMovieDetails`):
 *
 *     https://mwri.app/?m=<id>&title=<slug>&type=movie|serie
 *
 * Mirrored rules (this file cannot import js/app.js — it is a browser script
 * that runs against `window`, and the backend is not in this repository — so
 * the rules are copied verbatim and line-referenced instead):
 *
 *   - `isJunkItem()`   js/app.js:62-103   — id blocklist, missing title,
 *     "Open Windows" allow-list, 18 promo keywords matched against title and
 *     description.
 *   - `cleanItems()`   js/app.js:105-121  — dedupe by id (and by a
 *     punctuation-stripped title, reported here but not applied: two distinct
 *     ids are two distinct, openable pages).
 *
 * Deliberately bounded: the catalogue has thousands of titles and a crawler
 * will not read them all. We publish a fixed, honest window — the IMDb Top 250
 * head (3 pages), the newest movies (2 pages) and the best-rated series
 * (2 pages) — 7 requests, ~210 items, deduped. Everything is capped and every
 * degenerate upstream answer fails the run instead of silently writing a thin
 * sitemap.
 *
 * Usage:
 *   node tools/gen-sitemap.mjs              # writes ./sitemap.xml
 *   node tools/gen-sitemap.mjs --dry-run    # prints stats, writes nothing
 *   node tools/gen-sitemap.mjs --out=tmp.xml
 *   node tools/gen-sitemap.mjs --date=2026-12-03   # override lastmod
 *
 * Exit codes: 0 = sitemap written; 1 = nothing written, reason printed.
 */

import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

export const ORIGIN = 'https://mwri.app';

/**
 * The edge proxy rejects requests without a same-site Referer
 * (`403 Access Denied: Hotlinking or scraping not permitted`), so the crawler
 * has to look like the browser it is standing in for.
 */
const REQUEST_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  Referer: `${ORIGIN}/`,
  Accept: 'application/json, text/plain, */*'
};

/**
 * Bounded source window. `32` is the catalogue's "250 برتر تاریخ" genre
 * (js/api.js:112-115), `created` is the newest-first order (js/api.js:98-107).
 */
export const SOURCES = [
  // IMDb Top 250 head — the strongest, most-linked titles.
  { label: 'imdb-movies', type: 'movie', path: 'movie/by/filtres/32/imdb', pages: [0, 1, 2] },
  // Newest movies — the `36xxx` ids the current sitemap never mentions.
  { label: 'newest-movies', type: 'movie', path: 'movie/by/filtres/0/created', pages: [0, 1] },
  // Best-rated series (same "top" genre, series side).
  { label: 'best-series', type: 'serie', path: 'serie/by/filtres/32/imdb', pages: [0, 1] }
];

export const LIMITS = {
  /** Hard ceiling for the whole file. Google allows 50k, but we publish a window, not a dump. */
  MAX_XML_URLS: 2000,
  /** More than this share of junk titles means the upstream response shape changed. */
  MAX_JUNK_RATIO: 0.2,
  /** Below this many items on a page, pagination/window changed upstream (warn only). */
  MIN_PAGE_ITEMS: 20,
  /** Upstream page size is fixed at 30 regardless of `count` (observed 2026-12-03). */
  PAGE_COUNT: 30,
  /** Sitemaps.org limit — and a sane cap for a shareable URL in any case. */
  MAX_URL_LENGTH: 2048,
  REQUEST_TIMEOUT_MS: 20000,
  REQUEST_GAP_MS: 200,
  /**
   * The edge proxy answers bursts with `403 Access Denied: Hotlinking or
   * scraping not permitted` for a few minutes, even when the Referer is right
   * (observed 2026-12-03 after ~50 rapid calls). A full run is only 7 requests,
   * so a linear backoff is enough to ride that out instead of failing.
   */
  RATE_LIMIT_BACKOFF_MS: 8000,
  ATTEMPTS: 3
};

// Static entries: the two real, crawlable pages of the site.
export const STATIC_URLS = [
  { loc: `${ORIGIN}/`, changefreq: 'daily', priority: '1.0' },
  { loc: `${ORIGIN}/terms`, changefreq: 'yearly', priority: '0.3' }
];

export const ITEM_CHANGEFREQ = 'weekly';
export const ITEM_PRIORITY = '0.8';

// ---------------------------------------------------------------------------
// Junk filter — verbatim mirror of js/app.js:62-103 (isJunkItem)
// ---------------------------------------------------------------------------

/** js/app.js:65 — upstream app-update notifications and other non-content ids. */
export const JUNK_IDS = [29625, 34646, 34645];

/** js/app.js:78-97 — promo keywords, matched case-insensitively in title or description. */
export const JUNK_KEYWORDS = [
  'بروز رسانی',
  'بروزرسانی',
  'نسخه ویندوز',
  'ویندوز',
  'windows update',
  'کانال تلگرام',
  'اپلیکیشن',
  'نرم افزار',
  'نسخه جدید',
  'ملودی باکس',
  'مووی باکس',
  'آموزش زبان',
  'هورتون',
  'پخش زنده',
  'تست سیستم',
  'صوتی',
  'تبلیغ',
  'melodi'
];

/**
 * js/app.js:62-103, line for line.
 *
 * The false positives are real and intentional: "The Matrix" is dropped because
 * its synopsis says «برنامه‌نویس یک شرکت نرم‌افزاری» and "American Beauty"
 * because it says «مجله تبلیغاتی». The site hides both from its own feeds, so
 * the sitemap must hide them too — mirroring the site's behaviour matters more
 * than second-guessing it.
 */
export function isJunkItem(item) {
  if (!item) return true;
  if (JUNK_IDS.includes(Number(item.id))) return true;
  if (!item.title) return true;

  const titleLower = String(item.title).toLowerCase().trim();
  const descLower = String(item.description || '').toLowerCase();

  // js/app.js:73-76 — the legitimate movie "Open Windows" must survive "ویندوز".
  if (titleLower === 'open windows' || titleLower === 'ویندوز باز') return false;

  for (const kw of JUNK_KEYWORDS) {
    if (titleLower.includes(kw) || descLower.includes(kw)) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Title → URL slug
// ---------------------------------------------------------------------------

/**
 * Make a title safe for a shareable URL and for XML:
 *  - `&`, `"`, `'`, `<`, `>`, backtick and the typographic quote family become
 *    spaces (a space keeps words apart; "Tom & Jerry" must not become "TomJerry");
 *  - control characters and bidi overrides are dropped;
 *  - whitespace is collapsed.
 * Persian is preserved — the slug is percent-encoded afterwards, so the URL
 * stays ASCII-only while the SSR worker can still read a human title.
 */
export function titleSlug(raw) {
  let s = String(raw ?? '');
  s = s.replace(/[&"'`<>]/g, ' ');
  s = s.replace(/[\u2018\u2019\u201a\u201b]/g, ' '); // ‘ ’ ‚ ‛
  s = s.replace(/[\u201c\u201d\u201e\u201f\u00ab\u00bb]/g, ' '); // “ ” „ ‟ « »
  s = s.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' '); // C0/C1 controls
  s = s.replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, ' '); // bidi marks
  return s.replace(/\s+/g, ' ').trim();
}

/** encodeURIComponent plus the four characters it famously leaves behind. */
export function encodeTitle(slug) {
  return encodeURIComponent(slug).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** Build the deep link the site itself generates (js/app.js:2646-2650). */
export function buildItemUrl(item) {
  const id = String(item.id).trim();
  const base = `${ORIGIN}/?m=${id}&title=`;
  const suffix = `&type=${item.type}`;
  let slug = titleSlug(item.title);
  let url = `${base}${encodeTitle(slug)}${suffix}`;

  // Keep the URL under the sitemap limit without ever slicing a %XX escape:
  // trim the *source* characters and re-encode.
  if (url.length > LIMITS.MAX_URL_LENGTH) {
    const chars = Array.from(slug);
    while (chars.length > 1 && url.length > LIMITS.MAX_URL_LENGTH) {
      chars.pop();
      slug = chars.join('').trim();
      url = `${base}${encodeTitle(slug)}${suffix}`;
    }
  }
  return url;
}

function xmlEscape(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

// ---------------------------------------------------------------------------
// Fetching
// ---------------------------------------------------------------------------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * One catalogue page. Mirrors js/api.js:54-57: a first attempt, then the
 * site's own `&retry=1` variant. A 403/429 is the proxy's rate limiter, not a
 * missing endpoint, so it earns a longer, linear backoff before the run fails.
 */
async function fetchPage(sourcePath, page) {
  const endpoint = `${sourcePath}/${page}`;
  const base = `${ORIGIN}/api/proxy?endpoint=${encodeURIComponent(endpoint)}&count=${LIMITS.PAGE_COUNT}`;
  let lastError = null;

  for (let attempt = 0; attempt < LIMITS.ATTEMPTS; attempt++) {
    const url = attempt === 0 ? base : `${base}&retry=1`;
    try {
      const res = await fetch(url, {
        headers: REQUEST_HEADERS,
        signal: AbortSignal.timeout(LIMITS.REQUEST_TIMEOUT_MS)
      });
      if (res.status === 403 || res.status === 429) {
        lastError = new Error(`HTTP ${res.status} (edge rate limit) for ${endpoint}`);
        await sleep(LIMITS.RATE_LIMIT_BACKOFF_MS * (attempt + 1));
        continue;
      }
      if (!res.ok) {
        lastError = new Error(`HTTP ${res.status} for ${endpoint}`);
        await sleep(LIMITS.REQUEST_GAP_MS);
        continue;
      }
      const text = await res.text();
      if (!text.trim()) {
        lastError = new Error(`empty body for ${endpoint}`);
        await sleep(LIMITS.REQUEST_GAP_MS);
        continue;
      }
      let data = JSON.parse(text);
      // js/api.js:72-75 — the worker sometimes wraps the payload.
      if (data && typeof data === 'object' && !Array.isArray(data) && 'contents' in data) {
        data = typeof data.contents === 'string' ? JSON.parse(data.contents) : data.contents;
      }
      if (!Array.isArray(data)) {
        lastError = new Error(`expected a JSON array for ${endpoint}, got ${typeof data}`);
        await sleep(LIMITS.REQUEST_GAP_MS);
        continue;
      }
      return { items: data, attempts: attempt + 1 };
    } catch (err) {
      lastError = err;
      await sleep(LIMITS.REQUEST_GAP_MS);
    }
  }
  throw new Error(`catalogue page ${endpoint} failed after ${LIMITS.ATTEMPTS} attempts: ${lastError && lastError.message}`);
}

// ---------------------------------------------------------------------------
// Build
// ---------------------------------------------------------------------------

function pad2(n) {
  return String(n).padStart(2, '0');
}

/** Local calendar date (the site's audience is in Tehran, so "today" is local). */
function todayIso(now = new Date()) {
  return `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
}

export function renderSitemap(urls) {
  const lines = ['<?xml version="1.0" encoding="UTF-8"?>', '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">'];
  for (const u of urls) {
    lines.push('    <url>');
    lines.push(`        <loc>${xmlEscape(u.loc)}</loc>`);
    lines.push(`        <lastmod>${u.lastmod}</lastmod>`);
    lines.push(`        <changefreq>${u.changefreq}</changefreq>`);
    lines.push(`        <priority>${u.priority}</priority>`);
    lines.push('    </url>');
  }
  lines.push('</urlset>');
  return `${lines.join('\n')}\n`;
}

/**
 * Structural checks on the generated document. Cheap, dependency-free, and it
 * runs before the file is written — a malformed sitemap is a silent SEO outage.
 */
export function selfCheck(xml, urls) {
  const problems = [];
  const locs = [...xml.matchAll(/<loc>([\s\S]*?)<\/loc>/g)].map((m) => m[1]);
  if (locs.length !== urls.length) problems.push(`<loc> count ${locs.length} != ${urls.length} rendered entries`);
  if ((xml.match(/<url>/g) || []).length !== (xml.match(/<\/url>/g) || []).length) {
    problems.push('unbalanced <url> tags');
  }
  const locSet = new Set(locs);
  if (locSet.size !== locs.length) problems.push(`${locs.length - locSet.size} duplicate <loc> value(s)`);
  for (const loc of locs) {
    if (loc.length > LIMITS.MAX_URL_LENGTH) problems.push(`loc longer than ${LIMITS.MAX_URL_LENGTH}: ${loc.slice(0, 80)}…`);
    if (!loc.startsWith(`${ORIGIN}/`)) problems.push(`loc outside ${ORIGIN}: ${loc}`);
  }
  // Every ampersand must already be an entity, or the XML is not well-formed.
  const rawAmp = xml.match(/&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/g) || [];
  if (rawAmp.length) problems.push(`${rawAmp.length} unescaped '&'`);
  if (!xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n')) problems.push('missing XML declaration');
  if (!xml.includes('<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">')) problems.push('missing urlset namespace');
  return problems;
}

async function build({ lastmod }) {
  const urlEntries = STATIC_URLS.map((s) => ({ ...s, lastmod }));
  const seenIds = new Map();
  const seenTitles = new Map(); // diagnostics only — two ids are two pages
  const stats = [];
  const failures = [];

  let rawTotal = 0;
  let junkTotal = 0;
  let noTitleTotal = 0;
  let badIdTotal = 0;
  let dupTotal = 0;

  for (const source of SOURCES) {
    const s = {
      label: source.label,
      type: source.type,
      pages: source.pages.length,
      raw: 0,
      junk: 0,
      noTitle: 0,
      badId: 0,
      duplicate: 0,
      accepted: 0,
      junkExamples: []
    };

    for (const page of source.pages) {
      const { items, attempts } = await fetchPage(source.path, page);
      if (items.length < LIMITS.MIN_PAGE_ITEMS) {
        console.warn(
          `  ! ${source.label} page ${page}: only ${items.length} items (expected ~${LIMITS.PAGE_COUNT}, got on attempt ${attempts}) — pagination window may have changed`
        );
      }

      for (const item of items) {
        s.raw++;
        rawTotal++;
        if (isJunkItem(item)) {
          s.junk++;
          junkTotal++;
          if (s.junkExamples.length < 5) s.junkExamples.push(`${item && item.id}: ${String((item && item.title) || '').slice(0, 48)}`);
          continue;
        }
        const id = String(item.id).trim();
        if (!/^\d+$/.test(id)) {
          s.badId++;
          badIdTotal++;
          continue;
        }
        const slug = titleSlug(item.title);
        if (!slug) {
          // Whitespace-only title: isJunkItem's `!item.title` test cannot see it,
          // but a URL with an empty title= is worthless. Drop it, loudly counted.
          s.noTitle++;
          noTitleTotal++;
          continue;
        }
        if (seenIds.has(id)) {
          s.duplicate++;
          dupTotal++;
          continue;
        }
        const entry = {
          id,
          type: item.type === 'serie' || item.type === 'movie' ? item.type : source.type,
          title: item.title,
          slug,
          url: buildItemUrl({ id, type: item.type === 'serie' || item.type === 'movie' ? item.type : source.type, title: item.title })
        };
        if (entry.url.length > LIMITS.MAX_URL_LENGTH) {
          s.badId++;
          badIdTotal++;
          continue;
        }
        seenIds.set(id, entry);
        const titleKey = slug.toLowerCase().replace(/[^a-z0-9\u0600-\u06FF]/g, '');
        if (titleKey) {
          if (!seenTitles.has(titleKey)) seenTitles.set(titleKey, []);
          seenTitles.get(titleKey).push(id);
        }
        s.accepted++;
        urlEntries.push({ loc: entry.url, lastmod, changefreq: ITEM_CHANGEFREQ, priority: ITEM_PRIORITY });
      }
      await sleep(LIMITS.REQUEST_GAP_MS);
    }

    stats.push(s);
  }

  if (rawTotal === 0) failures.push('the catalogue returned 0 items across every source — refusing to write an empty sitemap');
  if (urlEntries.length === STATIC_URLS.length) {
    failures.push('no catalogue item survived filtering — refusing to write a sitemap with only the static pages');
  }
  const junkRatio = rawTotal ? junkTotal / rawTotal : 1;
  if (junkRatio > LIMITS.MAX_JUNK_RATIO) {
    failures.push(
      `junk ratio ${(100 * junkRatio).toFixed(1)}% exceeds ${(100 * LIMITS.MAX_JUNK_RATIO).toFixed(0)}% — the upstream response shape probably changed`
    );
  }
  for (const s of stats) {
    if (s.raw === 0) failures.push(`${s.label}: every page came back empty — endpoint or pagination changed upstream`);
    if (s.accepted === 0) failures.push(`${s.label}: 0 items survived filtering`);
  }
  if (urlEntries.length > LIMITS.MAX_XML_URLS) {
    failures.push(`${urlEntries.length} URLs exceeds the ${LIMITS.MAX_XML_URLS} cap — trim SOURCES.pages`);
  }

  const titleCollisions = [...seenTitles.entries()].filter(([, ids]) => ids.length > 1);
  const xml = renderSitemap(urlEntries);
  const problems = selfCheck(xml, urlEntries);

  return {
    xml,
    urlEntries,
    stats,
    failures,
    problems,
    totals: { rawTotal, junkTotal, noTitleTotal, badIdTotal, dupTotal, junkRatio, titleCollisions }
  };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const opts = { dryRun: false, out: null, date: process.env.SITEMAP_LASTMOD || null, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run' || a === '-n') opts.dryRun = true;
    else if (a === '--help' || a === '-h') opts.help = true;
    else if (a.startsWith('--out=')) opts.out = a.slice('--out='.length);
    else if (a === '--out') opts.out = argv[++i];
    else if (a.startsWith('--date=')) opts.date = a.slice('--date='.length);
    else if (a === '--date') opts.date = argv[++i];
    else throw new Error(`unknown argument: ${a}`);
  }
  return opts;
}

const USAGE = `usage: node tools/gen-sitemap.mjs [--dry-run] [--out=<path>] [--date=YYYY-MM-DD]

  --dry-run   fetch and print stats, write nothing
  --out=      output path (default: sitemap.xml next to this repo)
  --date=     override <lastmod> (default: today, local calendar)`;

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`✗ ${err.message}\n\n${USAGE}`);
    process.exitCode = 1;
    return;
  }
  if (opts.help) {
    console.log(USAGE);
    return;
  }

  const here = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(here, '..');
  const outPath = opts.out ? path.resolve(process.cwd(), opts.out) : path.join(repoRoot, 'sitemap.xml');
  const lastmod = opts.date || todayIso();

  if (!/^\d{4}-\d{2}-\d{2}$/.test(lastmod)) {
    console.error(`✗ --date must be YYYY-MM-DD, got ${lastmod}`);
    process.exitCode = 1;
    return;
  }

  console.log(`MwriFlix sitemap — source ${ORIGIN}`);
  console.log(
    `plan: ${SOURCES.map((s) => `${s.label} ${s.path}/{${s.pages.join(',')}}`).join(' | ')} (${SOURCES.reduce((n, s) => n + s.pages.length, 0)} requests)`
  );
  console.log(`junk rule: mirrored from js/app.js:62-103 (isJunkItem), dedupe from js/app.js:105-121 (cleanItems)`);
  console.log(`lastmod:   ${lastmod}`);
  console.log('');

  let result;
  try {
    result = await build({ lastmod });
  } catch (err) {
    console.error(`✗ ${err.message}`);
    console.error('\nnothing written.');
    process.exitCode = 1;
    return;
  }

  const { xml, urlEntries, stats, failures, problems, totals } = result;

  console.log('per source');
  for (const s of stats) {
    console.log(
      `  ${s.label.padEnd(14)} type=${s.type.padEnd(5)} pages=${s.pages} raw=${String(s.raw).padStart(3)}` +
        ` junk=${String(s.junk).padStart(2)} noTitle=${String(s.noTitle).padStart(2)} badId=${String(s.badId).padStart(2)}` +
        ` dup=${String(s.duplicate).padStart(2)} -> kept=${String(s.accepted).padStart(3)}`
    );
    if (s.junkExamples.length) console.log(`     junk dropped: ${s.junkExamples.join(' | ')}`);
  }
  const movies = urlEntries.filter((u) => u.loc.includes('&type=movie')).length;
  const series = urlEntries.filter((u) => u.loc.includes('&type=serie')).length;
  console.log(
    `\ntotals: raw=${totals.rawTotal} junk=${totals.junkTotal} (${(100 * totals.junkRatio).toFixed(1)}%) noTitle=${totals.noTitleTotal}` +
      ` badId=${totals.badIdTotal} dupIds=${totals.dupTotal}`
  );
  console.log(`kept: movies=${movies} series=${series} static=${STATIC_URLS.length}`);
  if (totals.titleCollisions.length) {
    console.log(`note: ${totals.titleCollisions.length} title collision(s) kept (distinct ids are distinct pages): ${totals.titleCollisions.slice(0, 5).map(([t, ids]) => `${t}->${ids.join('/')}`).join(' | ')}`);
  }

  const hard = [...failures, ...problems.map((p) => `self-check: ${p}`)];
  if (hard.length) {
    console.error(`\n✗ FAILED — ${hard.length} problem(s):`);
    for (const f of hard) console.error(`  ✗ ${f}`);
    console.error('\nnothing written.');
    process.exitCode = 1;
    return;
  }

  console.log(`\nfinal URL count: ${urlEntries.length} (cap ${LIMITS.MAX_XML_URLS})`);
  console.log('first 5:');
  for (const u of urlEntries.slice(0, 5)) console.log(`  ${u.loc}`);
  console.log('last 3:');
  for (const u of urlEntries.slice(-3)) console.log(`  ${u.loc}`);

  if (opts.dryRun) {
    console.log('\n--dry-run: sitemap.xml NOT written');
    return;
  }

  writeFileSync(outPath, xml, 'utf8'); // UTF-8, no BOM, LF line endings
  console.log(`\nwrote ${path.relative(process.cwd(), outPath) || outPath} (${Buffer.byteLength(xml, 'utf8')} bytes, ${xml.split('\n').length - 1} lines)`);
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (invokedDirectly) {
  await main();
}
