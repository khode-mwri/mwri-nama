// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 MwriFlix — https://mwri.app

// Classify which media hosts are reachable through the site's edge proxy.
const BASE = 'https://mwri.app';

async function j(url) {
  const r = await fetch(url);
  if (!r.ok) return null;
  try { return await r.json(); } catch { return null; }
}

async function collect() {
  const endpoints = [
    'movie/by/filtres/32/imdb/0', 'movie/by/filtres/32/imdb/1',
    'movie/by/filtres/0/created/0', 'serie/by/filtres/32/imdb/0'
  ];
  const byHost = new Map();
  for (const ep of endpoints) {
    const list = await j(`${BASE}/api/proxy?endpoint=${ep}&count=25`);
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      for (const s of (item.sources || [])) {
        try {
          const h = new URL(s.url).hostname;
          if (!byHost.has(h)) byHost.set(h, { url: s.url, title: item.title, proto: new URL(s.url).protocol });
        } catch {}
      }
    }
  }
  return byHost;
}

async function classify(host, info) {
  const proxy = `${BASE}/api/stream?url=${encodeURIComponent(info.url)}`;
  let line = `${host.padEnd(42)} ${info.proto.padEnd(7)} `;
  try {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), 25000);
    const r = await fetch(proxy, { method: 'HEAD', headers: { Range: 'bytes=0-1' }, signal: ac.signal });
    clearTimeout(t);
    line += `HTTP ${r.status}  ctype=${r.headers.get('content-type')}  len=${r.headers.get('content-length')}`;
    if (r.status !== 200 && r.status !== 206) {
      const body = await r.text().catch(() => '');
      line += `  body="${body.slice(0, 70)}"`;
    }
  } catch (e) {
    line += `ERR ${e.message}`;
  }
  return line;
}

(async () => {
  const byHost = await collect();
  console.log(`unique hosts: ${byHost.size}\n`);
  const rows = [];
  for (const [h, info] of byHost) rows.push(await classify(h, info));
  rows.sort().forEach((r) => console.log(r));
})();
