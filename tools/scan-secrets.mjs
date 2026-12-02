#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 MwriFlix — https://mwri.app

/**
 * tools/scan-secrets.mjs — dependency-free secret scanner (Node >= 22, ESM).
 *
 * Why: this repository is (or is about to become) public. Backend source, the
 * frontend bundles and the build tooling must never contain third-party keys.
 * Everything secret belongs in Cloudflare Worker secrets (`wrangler secret put`).
 *
 * What it scans
 *   Scope: `js/**`, `index.html`, `tools/**`, plus `src/**` whenever it is present
 *   (the backend is proprietary and private — see README, "Where is the backend?";
 *   run this from a tree that has both halves, e.g. mwri-core/site/, to scan it).
 *   Git-tracked files only, or a filesystem walk when git is unavailable. This
 *   file itself is skipped.
 *   Only text files are read (NUL-byte / known-binary-extension files are skipped).
 *
 * Rules
 *   1. secret-shape  — well-known key formats: `sk-…`, `ghp_…`, `AIza…`, `AQ.…`,
 *                      `xoxb-…`, `-----BEGIN … PRIVATE KEY-----`, JWT (`eyJ….….…`).
 *   2. entropy       — runs of >= 24 chars from [A-Za-z0-9_-] with Shannon entropy
 *                      >= 4.2 bits/char (random API keys / token segments).
 *   3. hex           — bare hex runs of >= 32 chars (MD5/SHA-1/SHA-256-shaped keys,
 *                      checksums). Lower threshold because hex has a 4-bit alphabet.
 *
 * Allowlist
 *   Two public identifiers are legitimately long and non-secret; they are listed
 *   with the reason. Keep this list minimal — every entry is a blind spot, so a
 *   new entry needs a comment explaining why the value is public by design.
 *
 * Output / exit code
 *   Every hit is printed as `path:line  [rule]  "abcd…yz"` (first 4 + last 2 chars,
 *   never the full value). Exit 1 when anything is found, 0 when clean.
 *
 * Run:  node tools/scan-secrets.mjs
 *   (from the repo root; also works from anywhere via an absolute path)
 */
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SELF_REL = 'tools/scan-secrets.mjs';

/** Files that are in scope for this scanner. */
const SCOPE_PREFIXES = ['src/', 'js/', 'tools/'];
const SCOPE_FILES = new Set(['index.html']);

/** Directory-walk fallback: never descend into these (also covers app/www etc.). */
const SKIP_DIRS = new Set([
    '.git', 'node_modules', 'app', 'migrations', 'fonts',
    '.wrangler', 'dist', 'build', 'coverage', '.github'
]);

/** Binary extensions are never scanned even if git tracks them. */
const SKIP_EXTENSIONS = new Set([
    '.png', '.jpg', '.jpeg', '.webp', '.gif', '.ico', '.svgz',
    '.woff', '.woff2', '.ttf', '.eot', '.otf',
    '.jar', '.zip', '.gz', '.apk', '.aab', '.jks', '.keystore', '.p12',
    '.pdf', '.mp4', '.mkv', '.mp3', '.webm'
]);

const MAX_FILE_BYTES = 5 * 1024 * 1024;

/**
 * Public, non-secret identifiers that trip the length/entropy heuristics.
 * Documented allowlist — keep minimal.
 */
const ALLOWLIST = [
    {
        value: '23456789ABCDEFGHJKLMNPQRSTUVWXYZ',
        reason: 'js/auth.js/js/auth.min.js: room-code alphabet (quoted constant, public)'
    },
    {
        value: 'Zzl85GkqffodB3PLGLCCtUBChjeqWm8j',
        reason: 'eNamad trust-seal verification code: published on the site by design (index.html, src/proxy/routes.js)'
    }
];

/** Well-known credential shapes — flagged regardless of entropy. */
const SHAPE_RULES = [
    { name: 'sk-key', regex: /\bsk-[A-Za-z0-9_-]{16,}\b/g },
    { name: 'github-token', regex: /\bghp_[A-Za-z0-9]{20,}\b/g },
    { name: 'google-api-key', regex: /\bAIza[0-9A-Za-z_-]{20,}\b/g },
    { name: 'gemini-key', regex: /\bAQ\.[A-Za-z0-9_-]{10,}\b/g },
    { name: 'slack-token', regex: /\bxox[bp]-[A-Za-z0-9-]{10,}\b/g },
    { name: 'private-key', regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----/g },
    { name: 'jwt', regex: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g }
];

const ENTROPY_RULE = { name: 'entropy', regex: /[A-Za-z0-9_-]{24,}/g, minEntropy: 4.2 };
const HEX_RULE = { name: 'hex', regex: /\b[0-9a-fA-F]{32,}\b/g, minEntropy: 3.0 };

function isInScope(relPath) {
    const rel = relPath.split('\\').join('/');
    if (rel === SELF_REL) return false;
    return SCOPE_FILES.has(rel) || SCOPE_PREFIXES.some((p) => rel.startsWith(p));
}

/** git ls-files is authoritative; fall back to a directory walk without git. */
function listCandidateFiles() {
    let tracked = null;
    try {
        const out = execFileSync('git', ['ls-files', '-z'], {
            cwd: REPO_ROOT,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
            timeout: 20000
        });
        tracked = out.split('\0').filter(Boolean);
    } catch (err) {
        // git missing / not a repo / output capture blocked: use the walk below.
    }
    if (tracked && tracked.length > 0) {
        return tracked.filter(isInScope);
    }
    return walk(REPO_ROOT, '');
}

function walk(absDir, relDir) {
    const found = [];
    let entries;
    try {
        entries = readdirSync(absDir, { withFileTypes: true });
    } catch {
        return found;
    }
    for (const entry of entries) {
        const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
            if (SKIP_DIRS.has(entry.name)) continue;
            found.push(...walk(join(absDir, entry.name), rel));
        } else if (entry.isFile() && isInScope(rel)) {
            found.push(rel);
        }
    }
    return found;
}

function shannonEntropy(value) {
    const counts = new Map();
    for (const ch of value) counts.set(ch, (counts.get(ch) || 0) + 1);
    let entropy = 0;
    for (const count of counts.values()) {
        const p = count / value.length;
        entropy -= p * Math.log2(p);
    }
    return entropy;
}

function redact(value) {
    if (value.length <= 8) return '*'.repeat(value.length);
    return `${value.slice(0, 4)}…${value.slice(-2)}`;
}

function isAllowlisted(value) {
    return ALLOWLIST.some((entry) => value === entry.value);
}

/** Read a text file, or null when it is binary / too large / unreadable. */
function readText(relPath) {
    const abs = join(REPO_ROOT, relPath);
    try {
        if (statSync(abs).size > MAX_FILE_BYTES) return null;
        const buf = readFileSync(abs);
        if (buf.includes(0)) return null;
        return buf.toString('utf8');
    } catch {
        return null;
    }
}

function lineAt(text, index) {
    let line = 1;
    for (let i = 0; i < index; i++) {
        if (text.charCodeAt(i) === 10) line++;
    }
    return line;
}

/**
 * True when `index` sits inside a quoted string on its own line.
 *
 * The entropy rule used to match bare runs of [A-Za-z0-9_-]{24,}, which flagged
 * every long camelCase identifier in the codebase (function names in the tests,
 * for example) — a false positive that made the whole repo fail the gate. Real
 * secrets are string literals, so the rule now applies to quoted text only.
 */
function isInsideQuotes(text, index) {
    const from = text.lastIndexOf('\n', index) + 1;
    let quote = null;
    for (let i = from; i < index; i++) {
        const c = text[i];
        if (quote) {
            if (c === '\\') {
                i++;
                continue;
            }
            if (c === quote) quote = null;
        } else if (c === '"' || c === "'" || c === '`') {
            quote = c;
        }
    }
    return quote !== null;
}

function collectHits(relPath, text) {
    const hits = [];

    const push = (rule, match) => {
        const value = match[0];
        if (isAllowlisted(value)) return;
        if (rule.minEntropy !== undefined && shannonEntropy(value) < rule.minEntropy) return;
        if (rule.name === 'entropy' && !isInsideQuotes(text, match.index)) return;
        hits.push({
            rule: rule.name,
            value,
            start: match.index,
            end: match.index + value.length,
            line: lineAt(text, match.index)
        });
    };

    for (const rule of SHAPE_RULES) {
        for (const match of text.matchAll(rule.regex)) push(rule, match);
    }
    for (const match of text.matchAll(ENTROPY_RULE.regex)) push(ENTROPY_RULE, match);
    for (const match of text.matchAll(HEX_RULE.regex)) push(HEX_RULE, match);

    // Overlapping matches from different rules describe the same token: keep one.
    hits.sort((a, b) => a.start - b.start || b.end - a.end);
    const unique = [];
    let lastEnd = -1;
    for (const hit of hits) {
        if (hit.start < lastEnd) continue;
        unique.push(hit);
        lastEnd = hit.end;
    }
    return unique;
}

function main() {
    const files = listCandidateFiles().sort();
    const findings = [];
    let scanned = 0;

    for (const relPath of files) {
        const text = readText(relPath);
        if (text === null) continue;
        scanned++;
        for (const hit of collectHits(relPath, text)) findings.push({ file: relPath, ...hit });
    }

    if (findings.length === 0) {
        console.log(`scan-secrets: clean — ${scanned} files scanned, 0 findings.`);
        process.exitCode = 0;
        return;
    }

    for (const f of findings) {
        console.log(`${f.file}:${f.line}  [${f.rule}]  "${redact(f.value)}"`);
    }
    console.log(`\nscan-secrets: FAILED — ${findings.length} potential secret(s) in ${new Set(findings.map((f) => f.file)).size} file(s).`);
    console.log('Move the value to a Worker secret (`wrangler secret put NAME`) and rotate it if it was committed.');
    process.exitCode = 1;
}

main();
