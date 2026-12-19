// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 MwriFlix — https://mwri.app

/**
 * MwriFlix — search relevance ranking.
 *
 * Why this exists
 * ---------------
 * The upstream catalogue's /search endpoint is loose: it returns items that merely
 * share a word, a genre or a franchise entry. Measured on the live API:
 *
 *   "batman"  -> 3 of the first 12 were unrelated (The Penguin, The Sandman,
 *                A Murder at the End of the World)
 *   "dune"    -> 4 of 12 (The Oscars, The Hills Have Eyes 2, two awards shows)
 *   "جوکر"    -> mixed Batman/DC titles with no Joker in them
 *   "ماتریکس" -> 8 of the first 9 were unrelated, because the Persian query only
 *                matches the Persian title, which the upstream search ignores
 *
 * Nothing here can change the upstream, so the results are re-scored locally:
 * exact title, then prefix, then word-boundary, then substring, then token
 * overlap across BOTH the original and the Persian title. Anything that does not
 * relate to the query in any way is dropped, unless that would hide everything
 * (in which case the untouched list is returned so a strange query still shows
 * something instead of an empty screen).
 *
 * ES5, no imports: loaded as a plain script on the site and in the app.
 */
(function () {
    'use strict';

    /** Persian/Arabic letters that differ only in presentation, plus digits. */
    var CHAR_MAP = {
        'ي': 'ی', 'ى': 'ی', 'ك': 'ک', 'ﻩ': 'ه', 'ۀ': 'ه',
        'أ': 'ا', 'إ': 'ا', 'آ': 'ا', 'ٱ': 'ا',
        'ؤ': 'و', 'ئ': 'ی', 'اء': 'ا',
        'ـ': '', '\u200c': ' ', '\u200d': '', '\u200e': '', '\u200f': '', '\ufeff': ''
    };

    var DIGITS = {
        '۰': '0', '۱': '1', '۲': '2', '۳': '3', '۴': '4',
        '۵': '5', '۶': '6', '۷': '7', '۸': '8', '۹': '9',
        '٠': '0', '١': '1', '٢': '2', '٣': '3', '٤': '4',
        '٥': '5', '٦': '6', '٧': '7', '٨': '8', '٩': '9'
    };

    /** Lowercase, fold Persian variants and digits, strip everything else. */
    function normalize(value) {
        var text = String(value == null ? '' : value).toLowerCase();
        var out = '';
        for (var i = 0; i < text.length; i++) {
            var ch = text.charAt(i);
            if (DIGITS[ch]) { out += DIGITS[ch]; continue; }
            if (Object.prototype.hasOwnProperty.call(CHAR_MAP, ch)) { out += CHAR_MAP[ch]; continue; }
            // Latin accents: é -> e
            if (ch >= '\u00c0' && ch <= '\u017f') {
                var base = ch.normalize ? ch.normalize('NFD').replace(/[\u0300-\u036f]/g, '') : ch;
                out += base.toLowerCase();
                continue;
            }
            if (/[\p{L}\p{N}]/u.test(ch)) { out += ch; continue; }
            out += ' ';
        }
        return out.replace(/\s+/g, ' ').trim();
    }

    /**
     * The Persian title lives inside the catalogue's description blob.
     *
     * Real descriptions use several label shapes: «نام فارسی : ماتریکس»,
     * «نام پارسی سریال : فریسکو کینگ», «نام فارسی انیمیشن : ...»,
     * «نام پارسی انیمیشن: ...», plus older rows that only say «نام فیلم: ...»,
     * «نام انیمیشن: ...», «نام کارتون: ...», «نام اثر: ...» or a bare «نام : ...».
     * «نام اصلی» and «نام دیگر ...» hold original/alternate names, not the Persian
     * title, so they are deliberately not matched.
     */
    var PERSIAN_TITLE_PATTERNS = [
        /(?:نام\s*(?:پارسی|فارسی)|عنوان\s*فارسی)(?:\s*(?:فیلم|سریال|انیمیشن|کارتون|مستند|برنامه|سینمایی|تلویزیونی))*\s*[:：]\s*([^\r\n]+)/,
        /نام\s*(?:فیلم|سریال|انیمیشن|کارتون|مستند|برنامه|اثر)(?:\s*(?:سینمایی|تلویزیونی))*\s*[:：]\s*([^\r\n]+)/,
        /(?:^|[\s\r\n])نام\s*[:：]\s*([^\r\n]+)/
    ];

    function persianTitleOf(item) {
        var desc = String((item && item.description) || '');
        for (var i = 0; i < PERSIAN_TITLE_PATTERNS.length; i++) {
            var m = PERSIAN_TITLE_PATTERNS[i].exec(desc);
            if (m && m[1] && m[1].trim()) return m[1].trim();
        }
        return '';
    }

    /** Strip the "(1971)" style year some titles carry, and bracketed noise. */
    function cleanTitle(value) {
        return String(value || '')
            .replace(/\(\s*(19|20)\d{2}\s*\)/g, ' ')
            .replace(/\[[^\]]*\]/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
    }

    /**
     * 0..100 relevance of one item for one normalized query.
     * Exact > prefix > word boundary > substring > token overlap.
     */
    function scoreOne(item, normalizedQuery, tokens) {
        var titles = [cleanTitle(item && item.title), persianTitleOf(item), cleanTitle(item && item.original_title)];
        var best = 0;

        for (var t = 0; t < titles.length; t++) {
            var hay = normalize(titles[t]);
            if (!hay) continue;

            if (hay === normalizedQuery) { best = Math.max(best, 100); continue; }

            var words = hay.split(' ');
            if (words[0] === normalizedQuery) { best = Math.max(best, 92); continue; }
            if (words.indexOf(normalizedQuery) !== -1) { best = Math.max(best, 86); continue; }

            if (hay.indexOf(normalizedQuery) === 0) { best = Math.max(best, 80); continue; }
            if (hay.indexOf(' ' + normalizedQuery) !== -1) { best = Math.max(best, 74); continue; }
            if (hay.indexOf(normalizedQuery) !== -1) { best = Math.max(best, 66); continue; }

            // partial token coverage: "breaking bad" vs "Breaking Bad: El Camino"
            if (tokens.length > 1) {
                var hit = 0;
                for (var k = 0; k < tokens.length; k++) {
                    if (tokens[k].length > 1 && hay.indexOf(tokens[k]) !== -1) hit += 1;
                }
                if (hit > 0) best = Math.max(best, Math.round((hit / tokens.length) * 55));
            }
        }
        return best;
    }

    /**
     * Rank and filter a search result list.
     *
     * @param {Array} items   catalogue items (id/title/year/imdb/description)
     * @param {string} query  what the user typed
     * @returns {Array}       relevant items, best first
     */
    function rank(items, query) {
        var list = Array.isArray(items) ? items.slice() : [];
        var normalizedQuery = normalize(query);
        if (!normalizedQuery || list.length === 0) return list;

        var tokens = normalizedQuery.split(' ').filter(function (t) { return t.length > 0; });

        var scored = [];
        for (var i = 0; i < list.length; i++) {
            var item = list[i];
            if (!item) continue;
            var score = scoreOne(item, normalizedQuery, tokens);
            if (score <= 0) continue;
            scored.push({
                item: item,
                score: score,
                // relevance first, then the better-rated title, then the newer one
                rating: parseFloat(item.imdb) || 0,
                year: parseInt(item.year, 10) || 0
            });
        }

        // Nothing matched the text: keep the upstream order rather than showing an
        // empty screen for a query we do not understand (transliteration, typo).
        if (scored.length === 0) return list;

        scored.sort(function (a, b) {
            if (b.score !== a.score) return b.score - a.score;
            if (b.rating !== a.rating) return b.rating - a.rating;
            return b.year - a.year;
        });

        return scored.map(function (row) { return row.item; });
    }

    window.MwriSearchRank = {
        rank: rank,
        normalize: normalize,
        persianTitleOf: persianTitleOf,
        scoreOne: scoreOne
    };
})();
