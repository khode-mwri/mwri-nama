// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 MwriFlix — https://mwri.app

/**
 * tools/test-search-rank.mjs — unit tests for js/search-rank.js.
 *
 * The upstream /search endpoint is loose (measured: 3 of 12 unrelated for
 * "batman", 8 of 9 for "ماتریکس"), so the frontend re-scores every result list.
 * This asserts the ranking rules against synthetic rows plus the real shapes the
 * catalogue returns, and guarantees a strange query can never empty the screen.
 *
 * Run: node tools/test-search-rank.mjs
 */import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = fs.readFileSync(path.join(REPO_ROOT, 'js/search-rank.js'), 'utf8');
const sandbox = { window: {}, console, RegExp, String, Array, parseFloat, parseInt, Object, Math };
vm.createContext(sandbox);
vm.runInContext(src, sandbox);
const R = sandbox.window.MwriSearchRank;

const rows = [];
const check = (n, ok, d) => { rows.push([ok, n, d || '']); };

const mk = (title, fa, imdb, year) => ({
  id: title.length, title, imdb: imdb || '7', year: year || '2020',
  description: fa ? ('نام پارسی:     ' + fa + '\r\n\r\nژانر : درام') : 'ژانر : درام'
});

// noise that the upstream returns for real queries
const batman = [
  mk('Batman', 'بتمن'), mk('The Penguin', 'پنگوئن'), mk('The Sandman', 'مرد شنی'),
  mk('Batman Begins'), mk('A Murder at the End of the World', 'قتلی در پایان جهان')
];
const r1 = R.rank(batman, 'batman');
check('batman keeps only Batman titles', r1.every((i) => /batman/i.test(i.title)), r1.map((i) => i.title).join(' | '));

// CAT-01: real descriptions hide the Persian title behind varied labels.
// The Matrix (id 1104) says «نام فارسی : ماتریکس»; series say «نام پارسی سریال : ...».
const matrixFilm = {
  id: 1104, title: 'The Matrix', imdb: '8.7', year: '1999',
  description: 'نام فارسی : ماتریکس\r\nنام اصلی:      The Matrix \r\n'
};
const matrix = [
  mk('The Matrix Reloaded', 'بارگذاری مجدد ماتریکس', '7.2', '2003'),
  mk('The Animatrix', 'انیماتریکس', '7.3', '2003'),
  matrixFilm,
  mk('John Wick Chapter 4', 'جان ویک ۴', '7.7', '2023')
];
const r2 = R.rank(matrix, 'ماتریکس');
check('«نام فارسی : ماتریکس» is extracted', R.persianTitleOf(matrixFilm) === 'ماتریکس', R.persianTitleOf(matrixFilm));
check('The Matrix ranks first for «ماتریکس»', r2[0] === matrixFilm, r2.map((i) => i.title).join(' | '));
check('Persian query drops an unrelated film', !r2.some((i) => /John Wick/.test(i.title)));

const frisco = {
  id: 36560, title: 'Frisco King', imdb: '7.4', year: '2026',
  description: 'نام اصلی سریال :  Frisco King\r\n\r\nنام پارسی سریال :      فریسکو کینگ\r\n\r\nخلاصه داستان'
};
check('«نام پارسی سریال :» is extracted', R.persianTitleOf(frisco) === 'فریسکو کینگ', R.persianTitleOf(frisco));
const rFrisco = R.rank([mk('Frisco', 'نامرتبط', '7', '2020'), frisco], 'فریسکو');
check('series Persian title ranks for «فریسکو»', rFrisco[0] === frisco, rFrisco.map((i) => i.title).join(' | '));

// other label shapes seen in live descriptions
for (const [line, expected] of [
  ['نام فارسی انیمیشن : بتمن و هارلی کویین', 'بتمن و هارلی کویین'],
  ['نام پارسی انیمیشن: بتمن: هالووین طولانی، بخش دوم', 'بتمن: هالووین طولانی، بخش دوم'],
  ['نام فیلم: بتمن', 'بتمن'],
  ['نام کارتون: لگو بتمن', 'لگو بتمن'],
  ['نام انیمیشن:بتمن علیه دراکولا', 'بتمن علیه دراکولا'],
  ['نام : رستگاری در شاوشنک', 'رستگاری در شاوشنک'],
  ['عنوان فارسی : ماتریکس', 'ماتریکس']
]) {
  const got = R.persianTitleOf({ description: line + '\r\nنام اصلی: Original' });
  check('extracts «' + line.split(/[:：]/)[0].trim() + '»', got === expected, got);
}
check('«نام اصلی» is not a Persian title', R.persianTitleOf({ description: 'نام اصلی: The Matrix' }) === '', R.persianTitleOf({ description: 'نام اصلی: The Matrix' }));

// CAT-02: the old per-item fallback scored every item without a Persian title
// at 34 for a Persian query, keeping 12 unrelated rows for «جوکر».
const joker = [
  mk('Joker', 'جوکر', '8.4', '2019'),
  mk('Joker Folie a Deux', 'جوکر جنون مشترک', '5.2', '2024'),
  mk('The Oscars', null, '6.0', '2020'),
  mk('The 77th Annual Golden Globe Awards', null, '5.9', '2020'),
  mk('Batman', null, '7.5', '1989'),
  mk('The Lego Batman Movie', 'لگو بتمن', '7.3', '2017')
];
const r3 = R.rank(joker, 'جوکر');
check('Persian query keeps only real matches', r3.length === 2 && r3[0].title === 'Joker' && r3[1].title === 'Joker Folie a Deux', r3.map((i) => i.title).join(' | '));
check('no score-34 fallback junk for a Persian query', !r3.some((i) => /Oscars|Golden Globe|Batman/.test(i.title)), r3.map((i) => i.title).join(' | '));
const persianEmpty = [mk('The Oscars', null), mk('Batman', null)];
check('Persian query with no match keeps upstream list', R.rank(persianEmpty, 'جوکر').length === 2, R.rank(persianEmpty, 'جوکر').length);

// normalisation
check('Persian digits fold', R.normalize('ماتریکس ۲') === R.normalize('ماتریکس 2'));
check('Arabic yeh/kaf fold', R.normalize('علي كريم') === R.normalize('علی کریم'));
check('ZWNJ is a space', R.normalize('تل\u200cماسه') === 'تل ماسه');
check('exact beats prefix', R.scoreOne(mk('Dune', 'تل ماسه'), 'dune', ['dune']) > R.scoreOne(mk('Dune Part Two', 'تل ماسه ۲'), 'dune', ['dune']));

// never empty
const weird = [mk('Foo Bar'), mk('Baz Qux')];
check('unknown query returns the upstream list', R.rank(weird, 'zzzzz').length === 2);
check('empty input is safe', R.rank([], 'x').length === 0 && R.rank(null, 'x').length === 0);

// CAT-04: a '/' in the query makes the upstream /search/<term> route read an
// extra path segment and answer with its 404 admin HTML page (api.js then sees a
// failed request and shows "no results"). search() must fold path separators.
const apiSrc = fs.readFileSync(path.join(REPO_ROOT, 'js/api.js'), 'utf8');
const apiBox = {
  window: {}, console, URLSearchParams, AbortController,
  setTimeout, clearTimeout,
  sessionStorage: { getItem: () => null, setItem: () => {} },
  fetch: async () => { throw new Error('search() test must not hit the network'); }
};
vm.createContext(apiBox);
vm.runInContext(apiSrc, apiBox);
const api = apiBox.window.cinemaApi;
const seenEndpoints = [];
api.request = async (endpoint) => { seenEndpoints.push(endpoint); return { posters: [{ id: 1, title: 'AC/DC' }] }; };
const acdc = await api.search('AC/DC');
check('search() folds / in the term', seenEndpoints[0] === 'search/AC%20DC', seenEndpoints[0]);
check('search() still returns the posters', acdc.length === 1 && acdc[0].title === 'AC/DC');
await api.search('  AC // DC  ');
check('search() collapses repeated separators', seenEndpoints[1] === 'search/AC%20DC', seenEndpoints[1]);
await api.search('AC\\DC');
check('search() folds \\ in the term', seenEndpoints[2] === 'search/AC%20DC', seenEndpoints[2]);
const beforeInvalid = seenEndpoints.length;
const invalid = await api.search(' // ');
check('search() rejects a term that is only separators', invalid.length === 0 && seenEndpoints.length === beforeInvalid);
await api.search('The Matrix');
check('search() leaves a normal term untouched', seenEndpoints[seenEndpoints.length - 1] === 'search/The%20Matrix', seenEndpoints[seenEndpoints.length - 1]);

let pass = 0;
for (const [ok, name, detail] of rows) {
  console.log((ok ? 'PASS' : 'FAIL') + '  ' + name.padEnd(46) + (detail ? '  [' + String(detail).slice(0, 50) + ']' : ''));
  if (ok) pass++;
}
console.log('\n' + pass + '/' + rows.length + ' passed');
process.exit(pass === rows.length ? 0 : 1);
