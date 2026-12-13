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

// Persian query where the main film has an empty Persian title
const matrix = [mk('The Matrix Reloaded', 'بارگذاری مجدد ماتریکس'), mk('The Matrix'), mk('John Wick Chapter 4', 'جان ویک ۴')];
const r2 = R.rank(matrix, 'ماتریکس');
check('Persian query keeps the untitled-with-Persian film', r2.some((i) => i.title === 'The Matrix'), r2.map((i) => i.title).join(' | '));
check('Persian query drops an unrelated film', !r2.some((i) => /John Wick/.test(i.title)));

// normalisation
check('Persian digits fold', R.normalize('ماتریکس ۲') === R.normalize('ماتریکس 2'));
check('Arabic yeh/kaf fold', R.normalize('علي كريم') === R.normalize('علی کریم'));
check('ZWNJ is a space', R.normalize('تل\u200cماسه') === 'تل ماسه');
check('exact beats prefix', R.scoreOne(mk('Dune', 'تل ماسه'), 'dune', ['dune']) > R.scoreOne(mk('Dune Part Two', 'تل ماسه ۲'), 'dune', ['dune']));

// never empty
const weird = [mk('Foo Bar'), mk('Baz Qux')];
check('unknown query returns the upstream list', R.rank(weird, 'zzzzz').length === 2);
check('empty input is safe', R.rank([], 'x').length === 0 && R.rank(null, 'x').length === 0);

let pass = 0;
for (const [ok, name, detail] of rows) {
  console.log((ok ? 'PASS' : 'FAIL') + '  ' + name.padEnd(46) + (detail ? '  [' + String(detail).slice(0, 50) + ']' : ''));
  if (ok) pass++;
}
console.log('\n' + pass + '/' + rows.length + ' passed');
process.exit(pass === rows.length ? 0 : 1);

