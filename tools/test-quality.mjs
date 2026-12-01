#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 MwriFlix — https://mwri.app

/**
 * Quality-label regression test — `node tools/test-quality.mjs`
 *
 * Proves the cam/screener detection added to src/utils/helpers.js:
 *   - cam/screener tokens (CAM, TS, HDTS, TC, SCR, DVDScr, «پرده») are detected
 *     only when they are a separate token in the filename (case-insensitive,
 *     delimiter-separated), so `Camila`, `Scrubs`, `TCB` and `hdtv` do not match;
 *   - percent-encoded filenames are decoded before matching;
 *   - `parseF2MQuality` keeps the historical labels for clean files byte-for-byte
 *     (other code compares those strings) and appends the «نسخه پردهای» suffix for
 *     cam/screener copies;
 *   - null/undefined/empty input is safe.
 *
 * Dependency-free: only Node built-ins, no network, no DOM. Run from the
 * repository root with Node 22+ (ESM). Exit code 0 = all PASS, 1 = at least one FAIL.
 */

import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/*
 * The server half (src/, _worker.js) is proprietary and lives in the private
 * repository `khode-mwri/mwri-core`; this repository publishes the site only, so
 * a plain clone has no src/ and this suite has nothing to import. Skip (exit 0)
 * instead of failing `npm run check`. To run it for real, use a tree that holds
 * both halves — `./deploy.sh --dry-run` in mwri-core builds one in `site/` — and
 * run `node tools/test-quality.mjs` from there.
 */
if (!existsSync(fileURLToPath(new URL('../src/', import.meta.url)))) {
    console.log('SKIP  test-quality: no src/ in this checkout — the backend is private (khode-mwri/mwri-core).');
    process.exit(0);
}

const { detectScreenerSource, parseF2MQuality } = await import('../src/utils/helpers.js');

/* -------------------------------------------------------------------------- */
/* Tiny harness (PASS/FAIL lines, no thrown assertion escapes)                */
/* -------------------------------------------------------------------------- */

let passed = 0;
const failures = [];

function test(name, fn) {
    try {
        fn();
        passed += 1;
        console.log(`PASS  ${name}`);
    } catch (err) {
        failures.push({ name, message: err && err.message ? err.message : String(err) });
        console.log(`FAIL  ${name}`);
        console.log(`      ${failures[failures.length - 1].message}`);
    }
}

function assert(condition, message) {
    if (!condition) throw new Error(message);
}

function assertEqual(actual, expected, message) {
    if (actual !== expected) {
        throw new Error(`${message} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`);
    }
}

function assertDeepEqual(actual, expected, message) {
    assertEqual(JSON.stringify(actual), JSON.stringify(expected), message);
}

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

const BASE_URL = 'https://dl150m.info/Movies/2023/';
const STANDARD = 'کیفیت استاندارد';
const SUFFIX = ' • 🎥 نسخه پرده\u200cای';

/** [input, expectedKind] — expectedKind === null means "not a screener". */
const DETECTION_CASES = [
    // Clean releases: no screener token anywhere.
    ['Movie.2023.1080p.WEB-DL.x264-GRP.mkv', null],
    ['Movie.2023.1080p.HC.mkv', null], // HC = hardcoded subs, not a cam token
    ['Movie.2023.1080p.hdtv.x264.mkv', null],
    ['Movie.2023.2160p.UHD.BluRay.mkv', null],
    // Positive tokens.
    ['Movie.2023.1080p.HDTS.x264.mkv', 'hdts'],
    ['Movie.2023.1080p.CAM.x264.mkv', 'cam'],
    ['Movie.2023.1080p.x264-TS.mkv', 'ts'],
    ['Movie.2023.1080p.TS.HEVC.mkv', 'ts'],
    ['Movie.2023.DVDScr.XviD.mkv', 'dvdscr'],
    ['Movie.2023.720p.SCR.mkv', 'scr'],
    ['Movie.2023.TC.x264.mkv', 'tc'],
    // Delimiter variants: dots, underscores, spaces, brackets, parentheses.
    ['Movie.2023.1080p_CAM_GRP.mkv', 'cam'],
    ['Movie 2023 1080p CAM GRP.mkv', 'cam'],
    ['Movie.2023.[HDTS].1080p.mkv', 'hdts'],
    ['Movie.2023.(DVDScr).mkv', 'dvdscr'],
    // False positives named in the task.
    ['Camila.2023.1080p.mkv', null],
    ['Scrubs.S01E01.1080p.mkv', null],
    ['Movie.2023.TCB.1080p.mkv', null],
    ['Movie.2023.1080p.hdtv.HDTV.mkv', null],
    // Persian «پرده» / «پردهای» (screener copy).
    ['فیلم.1080p.پرده‌ای.mkv', 'scr'],
    ['فیلم.1080p.پردهای.mkv', 'scr'], // no ZWNJ variant
    ['فیلم.1080p.پرده ای.mkv', 'scr'], // space variant
    ['فیلم.1080p.نسخه.پردهای.mkv', 'scr'],
    ['فیلم.پرده‌برداری.1080p.mkv', null] // different Persian word, must not match
];

/* -------------------------------------------------------------------------- */
/* 1. detectScreenerSource — token rules                                      */
/* -------------------------------------------------------------------------- */

for (const [input, expectedKind] of DETECTION_CASES) {
    test(`detectScreenerSource(${JSON.stringify(input)}) -> ${expectedKind === null ? 'clean' : expectedKind}`, () => {
        const result = detectScreenerSource(input);
        assertDeepEqual(
            result,
            { isScreener: expectedKind !== null, kind: expectedKind },
            'detection result'
        );
    });
}

test('detectScreenerSource works on full URLs, not only bare filenames', () => {
    const result = detectScreenerSource(`${BASE_URL}Movie.2023.1080p.CAM.x264.mkv`);
    assertDeepEqual(result, { isScreener: true, kind: 'cam' }, 'URL detection');
});

test('detectScreenerSource decodes percent-encoded filenames', () => {
    assertDeepEqual(
        detectScreenerSource('https://x.test/Movie.2023.1080p.%43AM.x264.mkv'),
        { isScreener: true, kind: 'cam' },
        'encoded CAM'
    );
    assertDeepEqual(
        detectScreenerSource('https://x.test/Movie%202023%20HDTS%20x264.mkv'),
        { isScreener: true, kind: 'hdts' },
        'encoded spaces + HDTS'
    );
    assertDeepEqual(
        detectScreenerSource('https://x.test/Movie.2023.1080p.%E2%80%8C%DB%8C.mkv'),
        { isScreener: false, kind: null },
        'encoded clean name'
    );
});

test('detectScreenerSource tolerates a malformed percent escape', () => {
    // A lone `%` must not throw; the token is still found around it.
    assertDeepEqual(
        detectScreenerSource('Movie.2023.1080p.%C3.CAM.mkv'),
        { isScreener: true, kind: 'cam' },
        'malformed escape'
    );
});

test('detectScreenerSource ignores the query string', () => {
    // `ts` only appears in the query, so the file itself stays clean.
    assertDeepEqual(
        detectScreenerSource('https://x.test/Movie.2023.1080p.mkv?download=ts'),
        { isScreener: false, kind: null },
        'query string token'
    );
});

test('detectScreenerSource is safe on empty input', () => {
    for (const input of [null, undefined, '', '   ']) {
        assertDeepEqual(
            detectScreenerSource(input),
            { isScreener: false, kind: null },
            `input ${JSON.stringify(input)}`
        );
    }
    assertDeepEqual(detectScreenerSource(12345), { isScreener: false, kind: null }, 'non-string input');
});

/* -------------------------------------------------------------------------- */
/* 2. parseF2MQuality — labels                                                */
/* -------------------------------------------------------------------------- */

test('clean 1080p label is unchanged', () => {
    assertEqual(
        parseF2MQuality(`${BASE_URL}Movie.2023.1080p.WEB-DL.x264-GRP.mkv`),
        '1080p Full HD',
        '1080p Full HD label'
    );
});

test('clean 2160p/720p/480p labels are unchanged', () => {
    assertEqual(parseF2MQuality(`${BASE_URL}Movie.2023.2160p.mkv`), '4K 2160p', '4K label');
    assertEqual(parseF2MQuality(`${BASE_URL}Movie.2023.720p.mkv`), '720p HD', '720p label');
    assertEqual(parseF2MQuality(`${BASE_URL}Movie.2023.480p.mkv`), '480p SD', '480p label');
});

test('clean file without a resolution token keeps the standard label', () => {
    assertEqual(parseF2MQuality(`${BASE_URL}Movie.2023.WEB-DL.mkv`), STANDARD, 'standard label');
});

test('...1080p.HC.mkv keeps the clean 1080p label (HC is not a screener token)', () => {
    assertEqual(
        parseF2MQuality(`${BASE_URL}Movie.2023.1080p.HC.mkv`),
        '1080p Full HD',
        'HC stays clean'
    );
});

test('HDTS copy gets the screener suffix', () => {
    assertEqual(
        parseF2MQuality(`${BASE_URL}Movie.2023.1080p.HDTS.x264.mkv`),
        `1080p Full HD${SUFFIX}`,
        'HDTS label'
    );
});

test('CAM copy gets the screener suffix', () => {
    assertEqual(
        parseF2MQuality(`${BASE_URL}Movie.2023.1080p.CAM.x264.mkv`),
        `1080p Full HD${SUFFIX}`,
        'CAM label'
    );
});

test('x264-TS copy gets the screener suffix', () => {
    assertEqual(
        parseF2MQuality(`${BASE_URL}Movie.2023.1080p.x264-TS.mkv`),
        `1080p Full HD${SUFFIX}`,
        'x264-TS label'
    );
});

test('DVDScr copy gets the screener suffix on top of the standard label', () => {
    assertEqual(
        parseF2MQuality(`${BASE_URL}Movie.2023.DVDScr.XviD.mkv`),
        `${STANDARD}${SUFFIX}`,
        'DVDScr label'
    );
});

test('Persian «پرده» filename gets the screener suffix', () => {
    assertEqual(
        parseF2MQuality('https://dl150m.info/Movies/2023/فیلم.1080p.پرده‌ای.mkv'),
        `1080p Full HD${SUFFIX}`,
        'Persian screener label'
    );
});

test('false positives keep the clean label', () => {
    assertEqual(parseF2MQuality(`${BASE_URL}Camila.2023.1080p.mkv`), '1080p Full HD', 'Camila label');
    assertEqual(parseF2MQuality(`${BASE_URL}Scrubs.S01E01.1080p.mkv`), '1080p Full HD', 'Scrubs label');
    assertEqual(parseF2MQuality(`${BASE_URL}Movie.2023.1080p.hdtv.x264.mkv`), '1080p Full HD', 'hdtv label');
});

test('parseF2MQuality is safe on empty/null input', () => {
    assertEqual(parseF2MQuality(null), STANDARD, 'null input');
    assertEqual(parseF2MQuality(undefined), STANDARD, 'undefined input');
    assertEqual(parseF2MQuality(''), STANDARD, 'empty input');
});

test('parseF2MQuality still accepts a bare filename', () => {
    assertEqual(parseF2MQuality('Movie.2023.1080p.CAM.mkv'), `1080p Full HD${SUFFIX}`, 'bare filename');
});

/* -------------------------------------------------------------------------- */
/* Summary                                                                    */
/* -------------------------------------------------------------------------- */

console.log('');
console.log(`${passed} passed, ${failures.length} failed`);
if (failures.length > 0) {
    console.log('Failures:');
    for (const failure of failures) {
        console.log(`  - ${failure.name}: ${failure.message}`);
    }
    process.exitCode = 1;
}
