// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 MwriFlix — https://mwri.app

/**
 * MwriFlix — «معروف‌ترین‌ها و بولدترین‌ها» hero slider source.
 *
 * Why this exists:
 * The home hero used to show whatever the catalog published last (newest movies).
 * That is technically "fresh" but editorially worthless: the first thing a visitor
 * sees was a 2026 title nobody has heard of. A pure IMDb-rating slice has the
 * opposite problem — Casablanca and Pather Panchali are great films but they are
 * not what a Persian audience calls «بولد».
 *
 * So the list of titles below is written by hand: household names, blockbusters,
 * the films people search for by name. It is only a list of *titles* — no catalog
 * ids, nothing to keep in sync with the backend (the backend is a private repo
 * this frontend cannot change).
 *
 * `resolve(catalogItems)` maps that static list onto whatever the live catalog
 * currently holds, in curated order, and returns only real catalog items. The
 * matching is deliberately forgiving, because upstream titles are messy:
 *
 *   "Schindlers List"           apostrophe dropped upstream
 *   "Zack Snyders Justice ..."  apostrophe + entity dropped upstream
 *   "The Godfather: Part II"    roman numeral + colon
 *   "City of God 2002"          year glued to the title
 *   "coco 2017", "rocky 1976"   lowercase + year glued to the title
 *   "saving private"            title truncated upstream (Saving Private Ryan)
 *   "Léon: The Professional"    accent
 *   "WALL·E", "Spider Man ..."  middle dot, hyphens and colons
 *
 * Normalisation therefore: decode HTML entities, fold Persian/Arabic digits to
 * ASCII, strip accents, fold a standalone roman numeral to a digit, lowercase, and
 * drop everything that is not [a-z0-9] (so spacing, punctuation, hyphens and
 * apostrophes stop mattering). Matching then runs in tiers: exact, year-stripped,
 * numerals-stripped, then a guarded prefix tier for upstream-truncated titles.
 * A year on an entry is a tie-breaker only, never a hard filter — the catalog
 * often carries year 0 or no year at all.
 *
 * ES5 on purpose (`var`, no arrow functions, no imports): this file is loaded by
 * index.html directly, is not part of the minified bundles, and publishes itself on
 * `window.MwriHeroCurated` — which is also `globalThis.MwriHeroCurated`, so node can
 * import it unchanged for the offline audit.
 */
(function (root) {
  'use strict';

  /**
   * Cache epoch of the resolved slider, not of this list.
   *
   * The app caches the *resolved* slides in sessionStorage under this version, so
   * it must be bumped whenever the resolution changes (not only when CURATED does):
   * epoch 2 = the hero now reads four catalog slices (two IMDb-Top-250 pages plus
   * the sci-fi and fantasy genre pages), which unlocked Interstellar, Avengers:
   * Endgame, Dune, Star Wars and The Lord of the Rings. Bumping it discards a
   * pre-upgrade cached list instead of hiding those titles for up to 30 minutes.
   */
  var CACHE_VERSION = 2;

  /**
   * Curated slider source — order = slider priority (slide 1 first).
   * `year` is an optional tie-breaker; `aliases` list the other spellings the
   * catalog is known to use for the same film.
   */
  var CURATED = [
    { title: 'Inception', year: 2010 },
    { title: 'Interstellar', year: 2014 },
    { title: 'The Dark Knight', year: 2008 },
    { title: 'The Godfather', year: 1972 },
    { title: 'Pulp Fiction', year: 1994 },
    { title: 'Fight Club', year: 1999 },
    { title: 'The Matrix', year: 1999 },
    { title: 'Titanic', year: 1997 },
    { title: 'Avatar', year: 2009 },
    { title: 'Avengers: Endgame', year: 2019, aliases: ['Avengers Endgame'] },
    { title: 'Joker', year: 2019 },
    { title: 'Oppenheimer', year: 2023 },
    { title: 'Dune', year: 2021 },
    { title: 'Spider-Man: No Way Home', year: 2021 },
    { title: 'Parasite', year: 2019 },
    { title: 'Top Gun: Maverick', year: 2022 },
    { title: 'Django Unchained', year: 2012 },
    { title: 'The Wolf of Wall Street', year: 2013 },
    { title: 'Gladiator', year: 2000 },
    { title: 'The Lord of the Rings: The Return of the King', year: 2003 },
    { title: 'Harry Potter and the Deathly Hallows Part 2', year: 2011 },
    {
      title: 'Star Wars',
      year: 1977,
      aliases: ['Star Wars: collection', 'Star Wars: Episode IV - A New Hope', 'Star Wars: A New Hope']
    },
    { title: 'The Batman', year: 2022 },
    { title: 'Deadpool', year: 2016 },
    { title: 'John Wick', year: 2014 },
    { title: 'Mission: Impossible - Fallout', year: 2018 },
    { title: 'The Shawshank Redemption', year: 1994 },
    { title: 'Forrest Gump', year: 1994 },
    { title: 'The Dark Knight Rises', year: 2012 },
    { title: 'Terminator 2: Judgment Day', year: 1991 },
    { title: 'Se7en', year: 1995, aliases: ['Seven'] },
    { title: 'Spider-Man: Across the Spider-Verse', year: 2023 },
    { title: 'Spider-Man: Into the Spider-Verse', year: 2018 },
    { title: 'Avengers: Infinity War', year: 2018, aliases: ['Avengers Infinity War'] },
    { title: 'Léon: The Professional', year: 1994, aliases: ['Leon: The Professional'] },
    { title: 'The Prestige', year: 2006 },
    { title: "Schindler's List", year: 1993 },
    { title: 'Goodfellas', year: 1990 },
    { title: 'The Godfather: Part II', year: 1974 },
    { title: 'The Green Mile', year: 1999 },
    { title: 'Spirited Away', year: 2001 },
    { title: 'Your Name', year: 2016 },
    { title: '3 Idiots', year: 2009 },
    { title: 'The Notebook', year: 2004 },
    { title: 'Dune: Part Two', year: 2024 },
    { title: 'The Lord of the Rings: The Fellowship of the Ring', year: 2001 },
    { title: 'Batman Begins', year: 2005 },
    { title: "Zack Snyder's Justice League", year: 2021 },
    { title: 'Mad Max: Fury Road', year: 2015 },
    { title: 'The Silence of the Lambs', year: 1991 },
    { title: 'Saving Private Ryan', year: 1998 },
    { title: 'Whiplash', year: 2014 },
    { title: 'Dead Poets Society', year: 1989 },
    { title: 'The Lion King', year: 1994 },
    { title: 'The Truman Show', year: 1998 }
  ];

  // --- normalisation -------------------------------------------------------

  var ENTITIES = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', nbsp: ' ' };

  /** Decode the few HTML entities that appear in upstream titles (`&#039;`). */
  function decodeEntities(str) {
    return String(str)
      .replace(/&#x([0-9a-f]+);/gi, function (whole, hex) {
        return String.fromCharCode(parseInt(hex, 16));
      })
      .replace(/&#(\d+);/g, function (whole, dec) {
        return String.fromCharCode(parseInt(dec, 10));
      })
      .replace(/&([a-z]+);/gi, function (whole, name) {
        var ch = ENTITIES[String(name).toLowerCase()];
        return typeof ch === 'string' ? ch : whole;
      });
  }

  /** Persian (۰-۹) and Arabic-Indic (٠-٩) digits -> ASCII, so years compare. */
  function foldDigits(str) {
    return str.replace(/[\u06F0-\u06F9\u0660-\u0669]/g, function (ch) {
      var code = ch.charCodeAt(0);
      return String.fromCharCode(code >= 0x06f0 ? code - 0x06f0 + 48 : code - 0x0660 + 48);
    });
  }

  /** Latin letters NFD does not decompose (ß, ø, ł …). */
  var LETTERS = { 'ß': 'ss', 'æ': 'ae', 'œ': 'oe', 'ø': 'o', 'ł': 'l', 'đ': 'd', 'þ': 'th' };

  function foldLetters(str) {
    var out = str;
    for (var key in LETTERS) {
      if (Object.prototype.hasOwnProperty.call(LETTERS, key) && out.indexOf(key) !== -1) {
        out = out.split(key).join(LETTERS[key]);
      }
    }
    return typeof out.normalize === 'function'
      ? out.normalize('NFD').replace(/[\u0300-\u036f]/g, '')
      : out;
  }

  /** Standalone roman numerals -> digits, so «Part II» and «Part 2» compare equal. */
  var ROMAN = {
    i: '1', ii: '2', iii: '3', iv: '4', v: '5',
    vi: '6', vii: '7', viii: '8', ix: '9', x: '10'
  };

  /**
   * Title -> comparison key: lowercase ASCII alphanumerics only.
   * Both sides are folded identically, so an aggressive fold ("I" -> "1") is
   * harmless: it can only ever make two spellings agree, never split them.
   */
  function normalizeTitle(title) {
    if (title === null || title === undefined) return '';
    var str = foldDigits(foldLetters(decodeEntities(String(title))).toLowerCase());
    var tokens = str.split(/[^a-z0-9]+/);
    var kept = [];
    for (var i = 0; i < tokens.length; i++) {
      if (!tokens[i]) continue;
      kept.push(Object.prototype.hasOwnProperty.call(ROMAN, tokens[i]) ? ROMAN[tokens[i]] : tokens[i]);
    }
    return kept.join('');
  }

  /** Drop a release year glued to the end of the title («City of God 2002»). */
  function stripTrailingYear(key) {
    return key.replace(/(?:19|20)\d{2}$/, '');
  }

  /** Drop every digit, to survive «Part II»/«Part 2»/«2002» leftovers. */
  function stripDigits(key) {
    return key.replace(/\d+/g, '');
  }

  function keyOf(title) {
    var exact = normalizeTitle(title);
    return { exact: exact, base: stripTrailingYear(exact), digits: stripDigits(exact) };
  }

  // --- catalog side --------------------------------------------------------

  function hasPoster(item) {
    return !!(item && (item.image || item.cover));
  }

  function yearOf(item) {
    var year = parseInt(item && item.year, 10);
    return !year || year < 0 ? 0 : year;
  }

  /**
   * Scores one curated key set against one catalog item.
   * 0 = no match. The tiers cannot overlap, so an exact hit always beats a
   * prefix hit even when the prefix hit happens to have the right year.
   *
   * `curatedKeys` guards the prefix tier: «The Godfather» must never resolve to
   * «The Godfather: Part II» just because the catalog happens to hold Part II
   * first — a catalog row that *is* another curated title can only match that
   * title. Only genuinely truncated upstream rows («saving private») use it.
   */
  function score(entryKeys, entryYear, itemKeys, itemYear, curatedKeys) {
    var value = 0;

    if (itemKeys.exact === entryKeys.exact) {
      value = 100;
    } else if (itemKeys.base.length >= 4 && itemKeys.base === entryKeys.base) {
      // the catalog glued a year onto the title, or the entry carries a stray year
      value = 90;
    } else if (itemKeys.digits.length >= 8 && itemKeys.digits === entryKeys.digits) {
      value = 60;
    } else if (
      itemKeys.exact.length >= 10 &&
      !curatedKeys[itemKeys.exact] &&
      entryKeys.exact.indexOf(itemKeys.exact) === 0
    ) {
      // upstream truncated the title («saving private» -> Saving Private Ryan)
      value = 50;
    } else {
      return 0;
    }

    // Year is a tie-breaker only; the catalog often carries year 0.
    if (entryYear && itemYear) {
      var delta = Math.abs(entryYear - itemYear);
      if (delta === 0) value += 5;
      else if (delta <= 1) value += 3;
      else if (delta > 10) value -= 15;
    }
    return value;
  }

  /** All comparison keys of one curated entry (title + aliases). */
  function entryKeySets(entry) {
    var titles = entry.aliases && entry.aliases.length ? [entry.title].concat(entry.aliases) : [entry.title];
    var keys = [];
    for (var i = 0; i < titles.length; i++) {
      var key = keyOf(titles[i]);
      if (key.exact) keys.push(key);
    }
    return keys;
  }

  /** Every curated key, so a truncated-title match cannot steal a real entry. */
  function curatedKeyIndex() {
    var index = {};
    for (var e = 0; e < CURATED.length; e++) {
      var keys = entryKeySets(CURATED[e]);
      for (var k = 0; k < keys.length; k++) index[keys[k].exact] = true;
    }
    return index;
  }

  function bestScore(keySets, entryYear, itemKeys, itemYear, curatedKeys) {
    var best = 0;
    for (var i = 0; i < keySets.length; i++) {
      var value = score(keySets[i], entryYear, itemKeys, itemYear, curatedKeys);
      if (value > best) best = value;
    }
    return best;
  }

  // --- matching ------------------------------------------------------------

  /**
   * Curated entries -> catalog items, one pass, first entry wins.
   * @returns {Array<{entry: Object, item: Object}>}
   */
  function match(catalogItems) {
    if (!Array.isArray(catalogItems) || !catalogItems.length) return [];

    // Catalog pool. Only duplicate ids are dropped here: two rows can share a
    // title (remake/reboot pairs such as «Joker» 1960 and «Joker» 2019) and the
    // year tie-breaker needs to see both of them. Title reuse across two curated
    // entries is prevented later, via usedKeys.
    var pool = [];
    var seenIds = {};
    for (var i = 0; i < catalogItems.length; i++) {
      var item = catalogItems[i];
      if (!item || item.id === undefined || item.id === null || !item.title) continue;
      if (!hasPoster(item)) continue;

      var id = String(item.id);
      var keys = keyOf(item.title);
      if (!keys.exact || seenIds[id]) continue;
      seenIds[id] = true;
      pool.push({ item: item, keys: keys, year: yearOf(item) });
    }
    if (!pool.length) return [];

    var usedIds = {};
    var usedKeys = {};
    var curatedKeys = curatedKeyIndex();
    var pairs = [];

    for (var e = 0; e < CURATED.length; e++) {
      var entry = CURATED[e];
      var keySets = entryKeySets(entry);
      if (!keySets.length) continue;

      var best = null;
      var bestValue = 0;

      for (var p = 0; p < pool.length; p++) {
        var candidate = pool[p];
        if (usedIds[String(candidate.item.id)] || usedKeys[candidate.keys.exact]) continue;

        var value = bestScore(keySets, entry.year, candidate.keys, candidate.year, curatedKeys);
        if (value > bestValue) {
          bestValue = value;
          best = candidate;
        }
      }

      if (!best) continue;
      usedIds[String(best.item.id)] = true;
      usedKeys[best.keys.exact] = true;
      pairs.push({ entry: entry, item: best.item });
    }

    return pairs;
  }

  /**
   * Maps the curated list onto the given catalog items.
   *
   * @param {Array} catalogItems raw catalog rows (any order, duplicates allowed)
   * @returns {Array} matched catalog items, in curated order, one per title
   */
  function resolve(catalogItems) {
    var pairs = match(catalogItems);
    var items = [];
    for (var i = 0; i < pairs.length; i++) items.push(pairs[i].item);
    return items;
  }

  /**
   * Same matching, one row per curated entry with a verdict — for offline
   * audits and console debugging. Not used by the site itself.
   */
  function audit(catalogItems) {
    var pairs = match(catalogItems);
    var found = {};
    for (var i = 0; i < pairs.length; i++) found[pairs[i].entry.title] = pairs[i].item;

    var rows = [];
    for (var e = 0; e < CURATED.length; e++) {
      var entry = CURATED[e];
      var item = found[entry.title] || null;
      rows.push({
        curated: entry.title,
        year: entry.year || 0,
        matched: item ? item.title : '',
        id: item ? item.id : '',
        matchedYear: item ? yearOf(item) : 0,
        verdict: item ? 'matched' : 'missing'
      });
    }
    return rows;
  }

  var api = {
    CACHE_VERSION: CACHE_VERSION,
    CURATED: CURATED,
    resolve: resolve,
    audit: audit,
    normalizeTitle: normalizeTitle
  };

  // `window` in the browser, `globalThis` when node loads this file for an audit
  // (the repo is "type": "module", so a required .js runs as ESM and `this` is
  // undefined there — globalThis is the only namespace both worlds share).
  root.MwriHeroCurated = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
