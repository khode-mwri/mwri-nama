// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 MwriFlix — https://mwri.app

// Probe a media URL through the site's /api/stream proxy and identify MKV codecs.
// Usage: node probe-mkv.js "<media url>" ["<media url>" ...]

const CODEC_MARKERS = [
  'V_MPEG4/ISO/AVC', 'V_MPEGH/ISO/HEVC', 'V_MPEG4/ISO/ASP', 'V_MPEG2', 'V_AV1',
  'V_VP8', 'V_VP9', 'V_THEORA', 'V_MS/VFW/FOURCC', 'V_QUICKTIME',
  'A_AAC', 'A_AC3', 'A_EAC3', 'A_DTS', 'A_TRUEHD', 'A_FLAC', 'A_OPUS',
  'A_VORBIS', 'A_MPEG/L3', 'A_PCM/INT/LIT', 'A_MS/ACM'
];

function ebmlElements(buf) {
  // minimal EBML walker: returns list of {id, level0, ascii}
  const out = [];
  let i = 0;
  const readVintId = (p) => {
    if (p >= buf.length) return null;
    const first = buf[p];
    let len = 1;
    for (let m = 0x80; m > 0; m >>= 1, len++) if (first & m) break;
    if (len > 4 || p + len > buf.length) return null;
    let id = 0;
    for (let k = 0; k < len; k++) id = id * 256 + buf[p + k];
    return { id, len };
  };
  const readVintSize = (p) => {
    if (p >= buf.length) return null;
    const first = buf[p];
    let len = 1;
    for (let m = 0x80; m > 0; m >>= 1, len++) if (first & m) break;
    if (len > 8 || p + len > buf.length) return null;
    let val = first & (0xff >> len);
    for (let k = 1; k < len; k++) val = val * 256 + buf[p + k];
    const unknown = val === Math.pow(2, 7 * len) - 1;
    return { val, len, unknown };
  };
  while (i < buf.length) {
    const id = readVintId(i);
    if (!id) break;
    const size = readVintSize(i + id.len);
    if (!size) break;
    const dataStart = i + id.len + size.len;
    const dataEnd = size.unknown ? buf.length : dataStart + size.val;
    if (size.unknown || dataEnd > buf.length) {
      // master element with unknown/large size -> descend
      i = dataStart;
      continue;
    }
    if (id.id === 0x4282 || id.id === 0x86) {
      out.push({ id: id.id.toString(16), ascii: buf.subarray(dataStart, dataEnd).toString('latin1') });
    }
    i = dataEnd;
  }
  return out;
}

async function probe(url) {
  const proxy = `https://mwri.app/api/stream?url=${encodeURIComponent(url)}`;
  const res = await fetch(proxy, { headers: { Range: 'bytes=0-4194303' } });
  const ab = await res.arrayBuffer();
  const buf = Buffer.from(ab);
  const text = buf.toString('latin1');

  console.log('─'.repeat(90));
  console.log('file      :', url.split('/').pop());
  console.log('status    :', res.status, res.statusText);
  console.log('ctype     :', res.headers.get('content-type'));
  console.log('len       :', res.headers.get('content-length'));
  console.log('range     :', res.headers.get('content-range'));
  console.log('accept-rng:', res.headers.get('accept-ranges'));
  console.log('ebml      :', buf.subarray(0, 4).toString('hex'));

  const found = CODEC_MARKERS.filter((m) => text.includes(m));
  console.log('codecs    :', found.length ? found.join(', ') : '(none found in first 4MB)');

  const els = ebmlElements(buf);
  const docType = els.find((e) => e.id === '4282');
  const codecIds = els.filter((e) => e.id === '86').map((e) => e.ascii);
  if (docType) console.log('doctype   :', docType.ascii);
  if (codecIds.length) console.log('ebml CodecID:', [...new Set(codecIds)].join(', '));
}

(async () => {
  const urls = process.argv.slice(2);
  for (const u of urls) {
    try { await probe(u); } catch (e) { console.log('ERR', u, e.message); }
  }
})();
