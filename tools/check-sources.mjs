#!/usr/bin/env node
/**
 * Source hygiene check, run in CI before the Android build.
 *
 * Catches the failure modes that cost a full 3-minute Gradle round-trip:
 *  - UTF-8 BOM: javac fails with "illegal character '\ufeff'" and reports a bogus
 *    error on every following line, which hides the real cause;
 *  - CRLF in YAML workflows: breaks `run:` blocks on Linux runners;
 *  - invalid JSON in the files Gradle/Capacitor parse;
 *  - unbalanced braces in Java sources (a truncated file compiles to nonsense).
 *
 * Exit code 1 on any hard failure. Warnings never fail the build.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const appRoot = path.join(repoRoot, 'app');

const SKIP_DIRS = new Set(['node_modules', 'www', 'build', '.gradle', '.git', 'android']);
const TEXT_EXT = /\.(java|js|mjs|cjs|py|xml|gradle|yml|yaml|md|json|html|css|txt|pro)$/i;
const BINARY_EXT = /\.(png|jpg|jpeg|webp|gif|ico|woff2?|ttf|jar|apk|aab|zip)$/i;

const HARD = [];
const WARN = [];

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) {
      if (entry.name === '.github') out.push(path.join(dir, entry.name));
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(full, out);
    } else {
      out.push(full);
    }
  }
  return out;
}

function collectFiles(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'www' || entry.name === 'build' || entry.name === '.gradle' || entry.name === 'android' || entry.name === '.git') continue;
      collectFiles(full, out);
    } else if (TEXT_EXT.test(entry.name) && !BINARY_EXT.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

/** Minimal Java brace/paren counter that skips comments, strings and char literals. */
function javaBalance(src) {
  let braces = 0;
  let parens = 0;
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    const c2 = src[i + 1];
    if (c === '/' && c2 === '/') {
      while (i < n && src[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && c2 === '*') {
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    if (c === '"') {
      i++;
      while (i < n) {
        if (src[i] === '\\') { i += 2; continue; }
        if (src[i] === '"') { i++; break; }
        i++;
      }
      continue;
    }
    if (c === "'") {
      i++;
      while (i < n) {
        if (src[i] === '\\') { i += 2; continue; }
        if (src[i] === "'") { i++; break; }
        i++;
      }
      continue;
    }
    if (c === '{') braces++;
    else if (c === '}') braces--;
    else if (c === '(') parens++;
    else if (c === ')') parens--;
    i++;
  }
  return { braces, parens };
}

const gitRoot = repoRoot;
const roots = [path.join(repoRoot, '.github'), path.join(appRoot, 'native-bridge'), path.join(appRoot, 'scripts')];
const appJava = [];
collectFiles(path.join(appRoot, 'android', 'app', 'src'), appJava);

const files = new Set();
for (const r of roots) {
  if (statSafe(r)) collectFiles(r, appJava);
}
for (const f of appJava) files.add(f);
// root-level workflow already covered; also add the app config JSONs
for (const extra of ['app/package.json', 'app/capacitor.config.json', 'app/android/app/build.gradle', 'app/android/app/src/main/AndroidManifest.xml']) {
  const p = path.join(repoRoot, extra);
  if (statSafe(p)) files.add(p);
}

function statSafe(p) {
  try {
    return statSync(p).isDirectory() || statSync(p).isFile();
  } catch {
    return false;
  }
}

const rel = (p) => path.relative(gitRoot, p).split(path.sep).join('/');

for (const file of files) {
  const buf = readFileSync(file);
  const name = rel(file);

  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    HARD.push(`${name}: starts with a UTF-8 BOM (javac: "illegal character '\\ufeff'")`);
    continue;
  }

  const text = buf.toString('utf8');

  if (/\.ya?ml$/i.test(file) && text.includes('\r\n')) {
    HARD.push(`${name}: CRLF line endings in YAML (breaks run: blocks on Linux)`);
  }

  if (/\.json$/i.test(file)) {
    try {
      JSON.parse(text);
    } catch (e) {
      HARD.push(`${name}: invalid JSON (${e.message})`);
    }
  }

  if (/\.java$/i.test(file)) {
    const { braces, parens } = javaBalance(text);
    if (braces !== 0 || parens !== 0) {
      HARD.push(`${name}: unbalanced Java source (braces=${braces}, parens=${parens}) — file looks truncated`);
    }
  }

  if (/\.(js|mjs)$/i.test(file) && /[\u200e\u200f\u202a-\u202e]/.test(text) === false) {
    // no-op; placeholder for future RTL bidi-character lint
  }
}

console.log(`checked ${files.size} source files`);

if (WARN.length) {
  console.log('\nwarnings:');
  for (const w of WARN) console.log(`  ! ${w}`);
}

if (HARD.length) {
  console.error('\nFAILED:');
  for (const h of HARD) console.error(`  ✗ ${h}`);
  console.error('\nFix these before building — they are cheap to fix and expensive to debug in CI.');
  process.exit(1);
}

console.log('\n✓ source hygiene OK');
