// png-squeeze: write each 1280x720 RGBA screenshot back as the smallest lossless PNG we can.
//
// Pipeline per instance:
//   1. Decode the stored input PNG to raw RGBA (every channel of every pixel matters,
//      including the colour of fully transparent pixels).
//   2. Analyse the image: opacity, greyness, its colour set when it has at most 256
//      colours, and a single transparent key colour when the alpha pattern allows one.
//   3. Screen the lossless forms that can hold the image (palette, grey, grey+alpha,
//      RGB, RGBA, with a tRNS key where that replaces an alpha channel) against the
//      row-filter strategies, weighing each with zlib at level 6.
//   4. Re-encode the best filtered streams with the strongest deflaters available here:
//      zlib at level 9, and an optimal-parsing deflater written for this entry (iterated
//      bit-cost model, package-merge Huffman codes, dynamic or fixed block, whichever
//      is smaller). The smallest stream wins and is written as a single-IDAT PNG holding
//      only the chunks the contest reads: IHDR, PLTE, tRNS, IDAT, IEND.
//
// Everything is a function of the input bytes alone: no clock, no randomness, no
// environment variation, so two runs of the program write byte-identical answers.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync, constants } from 'node:zlib';

// ---------------------------------------------------------------------------
// PNG reading
// ---------------------------------------------------------------------------

const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

/** Undo one row's filter in place: row holds the row's samples, prev the row above (or null). */
function unfilterRow(type, row, prev, bpp) {
  const n = row.length;
  if (type === 0) return;
  if (type === 1) {
    for (let i = bpp; i < n; i++) row[i] = (row[i] + row[i - bpp]) & 0xff;
  } else if (type === 2) {
    if (prev) for (let i = 0; i < n; i++) row[i] = (row[i] + prev[i]) & 0xff;
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      const left = i >= bpp ? row[i - bpp] : 0;
      const up = prev ? prev[i] : 0;
      row[i] = (row[i] + ((left + up) >> 1)) & 0xff;
    }
  } else if (type === 4) {
    for (let i = 0; i < n; i++) {
      const left = i >= bpp ? row[i - bpp] : 0;
      const up = prev ? prev[i] : 0;
      const upLeft = prev && i >= bpp ? prev[i - bpp] : 0;
      row[i] = (row[i] + paeth(left, up, upLeft)) & 0xff;
    }
  } else {
    throw new Error(`bad filter type ${type}`);
  }
}

/** Decode a contest-format PNG (8-bit, non-interlaced, colour types 0/2/3/4/6) to RGBA bytes. */
function decodePng(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      header = {
        width: view.getUint32(at + 8),
        height: view.getUint32(at + 12),
        colourType: data[9],
      };
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    at += 12 + len;
  }
  if (!header) throw new Error('no IHDR');
  const { width, height, colourType } = header;
  const ch = CHANNELS[colourType];
  const stride = width * ch;
  let total = 0;
  for (const part of idat) total += part.length;
  const zdata = new Uint8Array(total);
  let off = 0;
  for (const part of idat) {
    zdata.set(part, off);
    off += part.length;
  }
  const raw = inflateSync(zdata);
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const rowAt = y * (stride + 1);
    const row = samples.subarray(y * stride, (y + 1) * stride);
    row.set(raw.subarray(rowAt + 1, rowAt + 1 + stride));
    unfilterRow(raw[rowAt], row, y === 0 ? null : samples.subarray((y - 1) * stride, y * stride), ch);
  }
  // Expand to RGBA, honouring PLTE and tRNS exactly as the contest's decoder does.
  const rgba = new Uint8Array(width * height * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    const key = trns && trns.length >= 6 ? [trns[1], trns[3], trns[5]] : null;
    for (let i = 0, s = 0, d = 0; i < width * height; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = key && samples[s] === key[0] && samples[s + 1] === key[1] && samples[s + 2] === key[2] ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns && trns.length >= 2 ? trns[1] : -1;
    for (let i = 0, d = 0; i < width * height; i++, d += 4) {
      const g = samples[i];
      rgba[d] = g;
      rgba[d + 1] = g;
      rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < width * height; i++, s += 2, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s];
      rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else if (colourType === 3) {
    for (let i = 0, d = 0; i < width * height; i++, d += 4) {
      const idx = samples[i];
      rgba[d] = palette[idx * 3];
      rgba[d + 1] = palette[idx * 3 + 1];
      rgba[d + 2] = palette[idx * 3 + 2];
      rgba[d + 3] = trns && idx < trns.length ? trns[idx] : 255;
    }
  }
  return { rgba, width, height };
}

// ---------------------------------------------------------------------------
// PNG writing
// ---------------------------------------------------------------------------

function chunk(type, data) {
  const out = new Uint8Array(data.length + 12);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function pngOf(width, height, colourType, plte, trns, idat) {
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = colourType;
  const parts = [Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10), chunk('IHDR', ihdr)];
  if (plte) parts.push(chunk('PLTE', plte));
  if (trns) parts.push(chunk('tRNS', trns));
  parts.push(chunk('IDAT', idat));
  parts.push(chunk('IEND', new Uint8Array(0)));
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Image analysis and lossless forms
// ---------------------------------------------------------------------------

function analyse(rgba) {
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const word = (rgba[d] | (rgba[d + 1] << 8) | (rgba[d + 2] << 16) | (rgba[d + 3] << 24)) >>> 0;
      const k = counts.get(word);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(word, 1);
      } else counts.set(word, k + 1);
    }
  }
  let colours = null;
  if (!many) {
    colours = [...counts.entries()].map(([word, count]) => ({
      rgba: [word & 0xff, (word >>> 8) & 0xff, (word >>> 16) & 0xff, (word >>> 24) & 0xff],
      word,
      count,
    }));
  }
  return { opaque, grey, colours };
}

/** The single value every non-opaque pixel holds at alpha 0 (and no opaque pixel holds), or null. */
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

/** Palette form: transparent entries first (so tRNS stays short), then by the given order. */
function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const entries = [...colours].sort((x, y) => {
    const tx = x.rgba[3] === 255 ? 1 : 0;
    const ty = y.rgba[3] === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty;
    if (tx === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || (x.word - y.word);
    return y.count - x.count || (x.word - y.word);
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const word = (rgba[d] | (rgba[d + 1] << 8) | (rgba[d + 2] << 16) | (rgba[d + 3] << 24)) >>> 0;
    indices[i] = index.get(word);
  }
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

/** Every lossless form that can hold this image: [{colourType, bpp, samples, plte, trns, filters}]. */
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    const byCount = paletteForm(rgba, colours, 'count');
    byCount.filters = [0, 'minsum'];
    forms.push(byCount);
    const byLum = paletteForm(rgba, colours, 'luminance');
    byLum.filters = [0, 'minsum', 'pairs'];
    forms.push(byLum);
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  const form = { colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns };
  form.filters = [0, 1, 2, 3, 4, 'minsum', 'pairs'];
  forms.push(form);
  return forms;
}

// ---------------------------------------------------------------------------
// Row filtering
// ---------------------------------------------------------------------------

/** Apply filter `type` to one row: cur/prev are sample rows, out receives the filtered bytes. */
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = (cur[i] - (i >= bpp ? cur[i - bpp] : 0)) & 0xff;
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = (cur[i] - (prev ? prev[i] : 0)) & 0xff;
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      const left = i >= bpp ? cur[i - bpp] : 0;
      const up = prev ? prev[i] : 0;
      out[i] = (cur[i] - ((left + up) >> 1)) & 0xff;
    }
  } else {
    for (let i = 0; i < n; i++) {
      const left = i >= bpp ? cur[i - bpp] : 0;
      const up = prev ? prev[i] : 0;
      const upLeft = prev && i >= bpp ? prev[i - bpp] : 0;
      out[i] = (cur[i] - paeth(left, up, upLeft)) & 0xff;
    }
  }
}

function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const b = row[i];
    s += b < 128 ? b : 256 - b;
  }
  return s;
}

const pairSeen = new Int32Array(65536);
let pairStamp = 0;
function pairsCost(row) {
  pairStamp++;
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (pairSeen[pair] !== pairStamp) {
      pairSeen[pair] = pairStamp;
      n++;
    }
  }
  return n;
}

/** The filtered stream (filter byte + filtered samples per row) of samples under a filter choice. */
function filteredSamples(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trials = [];
  for (let t = 0; t < 5; t++) trials.push(new Uint8Array(stride));
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trials[t]);
      const cost = choice === 'minsum' ? signedSum(trials[t]) : pairsCost(trials[t]);
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw[at] = type;
    raw.set(trials[type], at + 1);
  }
  return raw;
}

// ---------------------------------------------------------------------------
// An optimal-parsing deflater.
//
// The token stream is chosen by shortest-path dynamic programming over the
// input: at every position a literal competes with every match the hash chains
// offer, priced by a bit-cost model (Huffman code lengths plus extra bits).
// The model is fitted to the token stream it produces and the parse repeated,
// in the manner of zopfli, until the estimated size stops improving. Huffman
// code lengths come from a Huffman tree over the token frequencies, repaired
// to the length limit when its deepest leaf passes it. The block is written
// with dynamic or fixed Huffman codes, whichever the exact bit count prefers.
// ---------------------------------------------------------------------------

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
/** The largest length each length code covers (its range end), for DP relaxations. */
const LEN_RANGE_END = [3, 4, 5, 6, 7, 8, 9, 10, 12, 14, 16, 18, 22, 26, 30, 34, 42, 50, 58, 66, 82, 98, 114, 130, 162, 194, 226, 257, 258];

function lenCodeOf(len) {
  if (len === 258) return 285;
  let lo = 0;
  let hi = 28;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (LEN_RANGE_END[mid] < len) lo = mid + 1;
    else hi = mid;
  }
  return 257 + lo;
}

function distCodeOf(dist) {
  let lo = 0;
  let hi = 29;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((mid === 29 ? 32768 : DIST_BASE[mid + 1]) <= dist) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Huffman code lengths (each at most maxBits) for the given frequencies: a plain
 * Huffman tree first (binary heap, ties broken by node index so the result is a
 * function of the frequencies alone); when its deepest leaf passes maxBits, the
 * lengths are clamped and the over-subscription repaired in exact integer units
 * of 2^-maxBits (the zlib gen_bitlen move: one leaf at `bits` becomes two at
 * bits+1 and one leaf at maxBits goes away, which sheds exactly one unit), then
 * the repaired length multiset is handed out again, shortest to most frequent.
 */
function huffmanLengths(freqs, maxBits) {
  const lengths = new Int32Array(freqs.length);
  const used = [];
  for (let s = 0; s < freqs.length; s++) if (freqs[s] > 0) used.push(s);
  if (used.length === 0) return lengths;
  if (used.length === 1) {
    lengths[used[0]] = 1;
    return lengths;
  }
  // Heap Huffman: nodes 0..m-1 are the used symbols (in symbol order), m.. are merges.
  const m = used.length;
  const weight = new Float64Array(2 * m);
  const parent = new Int32Array(2 * m).fill(-1);
  for (let i = 0; i < m; i++) weight[i] = freqs[used[i]];
  const heap = [];
  const less = (a, b) => weight[a] < weight[b] || (weight[a] === weight[b] && a < b);
  const push = (x) => {
    heap.push(x);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!less(heap[i], heap[p])) break;
      [heap[i], heap[p]] = [heap[p], heap[i]];
      i = p;
    }
  };
  const pop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length > 0) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let s = i;
        if (l < heap.length && less(heap[l], heap[s])) s = l;
        if (r < heap.length && less(heap[r], heap[s])) s = r;
        if (s === i) break;
        [heap[i], heap[s]] = [heap[s], heap[i]];
        i = s;
      }
    }
    return top;
  };
  for (let i = 0; i < m; i++) push(i);
  let nodes = m;
  while (heap.length > 1) {
    const a = pop();
    const b = pop();
    weight[nodes] = weight[a] + weight[b];
    parent[a] = nodes;
    parent[b] = nodes;
    push(nodes);
    nodes++;
  }
  const depth = new Int32Array(m);
  let maxDepth = 0;
  for (let i = 0; i < m; i++) {
    let d = 0;
    for (let p = parent[i]; p !== -1; p = parent[p]) d++;
    depth[i] = d;
    if (d > maxDepth) maxDepth = d;
  }
  if (maxDepth <= maxBits) {
    for (let i = 0; i < m; i++) lengths[used[i]] = depth[i];
    return lengths;
  }
  // Clamp and repair: work with the multiset of lengths, in units of 2^-maxBits.
  const blCount = new Int32Array(maxBits + 1);
  for (let i = 0; i < m; i++) blCount[Math.min(depth[i], maxBits)]++;
  let excess = 0;
  for (let l = 1; l <= maxBits; l++) excess += blCount[l] * (1 << (maxBits - l));
  excess -= 1 << maxBits;
  while (excess > 0) {
    let bits = maxBits - 1;
    while (bits > 0 && blCount[bits] === 0) bits--;
    if (bits === 0) break; // cannot happen for a clamped Huffman multiset
    blCount[bits]--;
    blCount[bits + 1] += 2;
    blCount[maxBits]--;
    excess--;
  }
  const multiset = [];
  for (let l = 1; l <= maxBits; l++) for (let k = 0; k < blCount[l]; k++) multiset.push(l);
  const byFreq = [...used].sort((a, b) => freqs[b] - freqs[a] || a - b);
  multiset.sort((a, b) => a - b);
  for (let i = 0; i < m; i++) lengths[byFreq[i]] = multiset[i];
  return lengths;
}

/** Canonical Huffman codes for a length array: returns {codes, maxLen}. */
function canonicalCodes(lengths) {
  let maxLen = 0;
  for (const l of lengths) if (l > maxLen) maxLen = l;
  const blCount = new Int32Array(maxLen + 2);
  for (const l of lengths) if (l > 0) blCount[l]++;
  const codes = new Int32Array(lengths.length);
  const next = new Int32Array(maxLen + 2);
  let code = 0;
  for (let bits = 1; bits <= maxLen; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    next[bits] = code;
  }
  for (let s = 0; s < lengths.length; s++) {
    if (lengths[s] > 0) codes[s] = next[lengths[s]]++;
  }
  return { codes, maxLen };
}

const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;

function hashAt(data, i) {
  const v = (data[i] << 16) ^ (data[i + 1] << 8) ^ data[i + 2];
  return (Math.imul(v, 0x9e3779b1) >>> (32 - HASH_BITS)) & (HASH_SIZE - 1);
}

function matchLength(data, i, j, maxLen) {
  let len = 0;
  const end = i + maxLen;
  // Compare four bytes at a time, then the tail.
  while (i + len + 4 <= end) {
    const a = data[i + len] | (data[i + len + 1] << 8) | (data[i + len + 2] << 16) | (data[i + len + 3] << 24);
    const b = data[j + len] | (data[j + len + 1] << 8) | (data[j + len + 2] << 16) | (data[j + len + 3] << 24);
    if (a !== b) break;
    len += 4;
  }
  while (i + len < end && data[i + len] === data[j + len]) len++;
  return len;
}

class MatchFinder {
  constructor(data, maxChain) {
    this.data = data;
    this.head = new Int32Array(HASH_SIZE).fill(-1);
    this.prev = new Int32Array(data.length).fill(-1);
    this.maxChain = maxChain;
  }
  insert(i) {
    if (i + 2 >= this.data.length) return;
    const h = hashAt(this.data, i);
    this.prev[i] = this.head[h];
    this.head[h] = i;
  }
  /** Pareto-optimal match options at i: [{len, dist}] with dist rising as len falls. */
  options(i, out, hints) {
    out.length = 0;
    const data = this.data;
    const n = data.length;
    if (i + 2 >= n) return out;
    const maxLen = Math.min(258, n - i);
    let bestLen = 2;
    // Structural hints first: in filtered scanline streams the match that matters
    // is very often the run at distance 1 or the same column one row up (the row
    // period), which hash chains bury under hundreds of nearer short matches.
    if (hints) {
      for (const dist of hints) {
        if (dist < 1 || dist > i || dist > 32768) continue;
        const j = i - dist;
        if (data[j + bestLen] !== data[i + bestLen]) continue;
        const len = matchLength(data, i, j, maxLen);
        if (len > bestLen) {
          bestLen = len;
          out.push({ len, dist });
          if (len >= maxLen) return out;
        }
      }
    }
    let j = this.head[hashAt(data, i)];
    let tried = 0;
    while (j >= 0 && tried < this.maxChain) {
      const dist = i - j;
      if (dist > 32768) break;
      // A quick reject: a match must beat bestLen, so its byte at bestLen must agree.
      if (bestLen < maxLen && data[j + bestLen] !== data[i + bestLen]) {
        j = this.prev[j];
        tried++;
        continue;
      }
      const len = matchLength(data, i, j, maxLen);
      if (len > bestLen) {
        bestLen = len;
        out.push({ len, dist });
        if (len >= maxLen) break;
      }
      j = this.prev[j];
      tried++;
    }
    return out;
  }
}

/** Token statistics of a token list: [litFreq(286), distFreq(30)] with the end block counted. */
function tokenStats(tokens) {
  const litFreq = new Float64Array(286);
  const distFreq = new Float64Array(30);
  for (const t of tokens) {
    if (t.len === 0) litFreq[t.lit]++;
    else {
      litFreq[lenCodeOf(t.len)]++;
      distFreq[distCodeOf(t.dist)]++;
    }
  }
  litFreq[256] = 1;
  // Deflate wants at least two live symbols in the distance alphabet when matches exist.
  let live = 0;
  for (let s = 0; s < 30; s++) if (distFreq[s] > 0) live++;
  if (live === 1) {
    for (let s = 0; s < 30; s++) if (distFreq[s] === 0) { distFreq[s] = 1; break; }
  }
  return [litFreq, distFreq];
}

/** Bit costs per literal byte, per match length and per distance, under the given code lengths. */
function costModel(litLengths, distLengths) {
  const litCost = new Float64Array(256);
  for (let b = 0; b < 256; b++) litCost[b] = litLengths[b] === 0 ? 1e9 : litLengths[b];
  const lenCost = new Float64Array(259);
  for (let l = 3; l <= 258; l++) {
    const c = lenCodeOf(l);
    lenCost[l] = (litLengths[c] === 0 ? 1e9 : litLengths[c]) + LEN_EXTRA[c - 257];
  }
  const distCost = new Float64Array(32769);
  for (let d = 1; d <= 32768; d++) {
    const c = distCodeOf(d);
    distCost[d] = (distLengths[c] === 0 ? 1e9 : distLengths[c]) + DIST_EXTRA[c];
  }
  return { litCost, lenCost, distCost };
}

/** A greedy parse, for the first cost model. Returns tokens [{lit} or {len, dist}]. */
function greedyTokens(data, maxChain, period) {
  const finder = new MatchFinder(data, maxChain);
  const tokens = [];
  const opts = [];
  let lastDist = 1;
  let i = 0;
  while (i < data.length) {
    finder.options(i, opts, [1, period, lastDist]);
    let best = null;
    for (const o of opts) if (best === null || o.len > best.len) best = o;
    if (best !== null && best.len >= 3) {
      tokens.push({ len: best.len, dist: best.dist });
      lastDist = best.dist;
      for (let k = 0; k < best.len; k++) finder.insert(i + k);
      i += best.len;
    } else {
      tokens.push({ len: 0, lit: data[i] });
      finder.insert(i);
      i++;
    }
  }
  return tokens;
}

/** The optimal parse under a cost model. Returns tokens. */
function optimalTokens(data, model, maxChain, period) {
  const n = data.length;
  const finder = new MatchFinder(data, maxChain);
  const cost = new Float64Array(n + 1).fill(Infinity);
  const fromLen = new Int32Array(n + 1);
  const fromDist = new Int32Array(n + 1);
  cost[0] = 0;
  const opts = [];
  let lastDist = 1;
  for (let i = 0; i < n; i++) {
    const ci = cost[i];
    if (ci === Infinity) { finder.insert(i); continue; }
    // Literal.
    const lc = ci + model.litCost[data[i]];
    if (lc < cost[i + 1]) {
      cost[i + 1] = lc;
      fromLen[i + 1] = 0;
      fromDist[i + 1] = 0;
    }
    // Matches: relax at each length-code range end the match covers.
    finder.options(i, opts, [1, period, lastDist]);
    if (opts.length > 0) lastDist = opts[opts.length - 1].dist;
    for (const o of opts) {
      const dc = model.distCost[o.dist];
      if (dc >= 1e9) continue;
      for (let r = 0; r < LEN_RANGE_END.length; r++) {
        const l = LEN_RANGE_END[r];
        if (l > o.len) break;
        const nc = ci + model.lenCost[l] + dc;
        if (nc < cost[i + l]) {
          cost[i + l] = nc;
          fromLen[i + l] = l;
          fromDist[i + l] = o.dist;
        }
      }
    }
    finder.insert(i);
  }
  const tokens = [];
  let at = n;
  while (at > 0) {
    const l = fromLen[at];
    if (l === 0) {
      tokens.push({ len: 0, lit: data[at - 1] });
      at -= 1;
    } else {
      tokens.push({ len: l, dist: fromDist[at] });
      at -= l;
    }
  }
  tokens.reverse();
  return tokens;
}

/** Exact bit count of a token stream under the given code lengths, excluding any block header. */
function dataBits(tokens, litLengths, distLengths) {
  let bits = 0;
  for (const t of tokens) {
    if (t.len === 0) bits += litLengths[t.lit];
    else {
      const lc = lenCodeOf(t.len);
      const dc = distCodeOf(t.dist);
      bits += litLengths[lc] + LEN_EXTRA[lc - 257] + distLengths[dc] + DIST_EXTRA[dc];
    }
  }
  return bits + litLengths[256];
}

const FIXED_LIT = (() => {
  const l = new Int32Array(288);
  for (let s = 0; s < 288; s++) l[s] = s < 144 ? 8 : s < 256 ? 9 : s < 280 ? 7 : 8;
  return l;
})();
const FIXED_DIST = new Int32Array(32).fill(5);

/** Run-length encode code lengths for a dynamic header; returns {seq:[{sym, extra, extraBits}], freq}. */
function rleLengths(seq) {
  const out = [];
  const freq = new Float64Array(19);
  const emit = (sym, extra, extraBits) => {
    out.push({ sym, extra, extraBits });
    freq[sym]++;
  };
  let i = 0;
  while (i < seq.length) {
    const v = seq[i];
    let run = 1;
    while (i + run < seq.length && seq[i + run] === v) run++;
    let left = run;
    if (v === 0) {
      while (left >= 11) {
        const take = Math.min(138, left);
        emit(18, take - 11, 7);
        left -= take;
      }
      if (left >= 3) {
        emit(17, left - 3, 3);
        left = 0;
      }
      while (left > 0) {
        emit(0, 0, 0);
        left--;
      }
    } else {
      emit(v, 0, 0);
      left--;
      while (left >= 3) {
        const take = Math.min(6, left);
        emit(16, take - 3, 2);
        left -= take;
      }
      while (left > 0) {
        emit(v, 0, 0);
        left--;
      }
    }
    i += run;
  }
  return { seq: out, freq };
}

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

/** The dynamic-header plan for token statistics: exact header bits and everything the writer needs. */
function dynamicPlan(litFreq, distFreq) {
  const litLengths = huffmanLengths(litFreq, 15);
  const distLengths = huffmanLengths(distFreq, 15);
  let hlit = 286;
  while (hlit > 257 && litLengths[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLengths[hdist - 1] === 0) hdist--;
  const seq = [];
  for (let s = 0; s < hlit; s++) seq.push(litLengths[s]);
  for (let s = 0; s < hdist; s++) seq.push(distLengths[s]);
  const { seq: rle, freq: clFreq } = rleLengths(seq);
  const clLengths = huffmanLengths(clFreq, 7);
  let hclen = 19;
  while (hclen > 4 && clLengths[CL_ORDER[hclen - 1]] === 0) hclen--;
  let headerBits = 14 + 3 * hclen;
  for (const r of rle) headerBits += clLengths[r.sym] + r.extraBits;
  return { litLengths, distLengths, hlit, hdist, rle, clLengths, hclen, headerBits };
}

class BitWriter {
  constructor() {
    this.bytes = [];
    this.acc = 0;
    this.nbits = 0;
  }
  bits(value, count) {
    this.acc |= value << this.nbits;
    this.nbits += count;
    while (this.nbits >= 8) {
      this.bytes.push(this.acc & 0xff);
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  finish() {
    if (this.nbits > 0) this.bytes.push(this.acc & 0xff);
    return Uint8Array.from(this.bytes);
  }
}

function reverseBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) {
    r = (r << 1) | ((code >>> i) & 1);
  }
  return r;
}

/** Write the token stream as one deflate block; with a dynamic plan, its header goes first. */
function writeBlock(w, tokens, litLengths, distLengths, plan) {
  const lit = canonicalCodes(litLengths);
  const dist = canonicalCodes(distLengths);
  const litRev = new Int32Array(288);
  const distRev = new Int32Array(32);
  for (let s = 0; s < 288; s++) if (litLengths[s] > 0) litRev[s] = reverseBits(lit.codes[s], litLengths[s]);
  for (let s = 0; s < 32; s++) if (distLengths[s] > 0) distRev[s] = reverseBits(dist.codes[s], distLengths[s]);
  w.bits(1, 1); // BFINAL
  w.bits(plan ? 2 : 1, 2); // BTYPE
  if (plan) {
    w.bits(plan.hlit - 257, 5);
    w.bits(plan.hdist - 1, 5);
    w.bits(plan.hclen - 4, 4);
    const cl = canonicalCodes(plan.clLengths);
    const clRev = new Int32Array(19);
    for (let s = 0; s < 19; s++) if (plan.clLengths[s] > 0) clRev[s] = reverseBits(cl.codes[s], plan.clLengths[s]);
    for (let i = 0; i < plan.hclen; i++) w.bits(plan.clLengths[CL_ORDER[i]], 3);
    for (const r of plan.rle) {
      w.bits(clRev[r.sym], plan.clLengths[r.sym]);
      if (r.extraBits > 0) w.bits(r.extra, r.extraBits);
    }
  }
  for (const t of tokens) {
    if (t.len === 0) {
      w.bits(litRev[t.lit], litLengths[t.lit]);
    } else {
      const lc = lenCodeOf(t.len);
      w.bits(litRev[lc], litLengths[lc]);
      const le = LEN_EXTRA[lc - 257];
      if (le > 0) w.bits(t.len - LEN_BASE[lc - 257], le);
      const dc = distCodeOf(t.dist);
      w.bits(distRev[dc], distLengths[dc]);
      const de = DIST_EXTRA[dc];
      if (de > 0) w.bits(t.dist - DIST_BASE[dc], de);
    }
  }
  w.bits(litRev[256], litLengths[256]);
}

function adler32(bytes) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) {
      a += bytes[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

/** Wrap a raw deflate stream as a zlib stream. */
function zlibWrap(deflate, data) {
  const out = new Uint8Array(deflate.length + 6);
  out[0] = 0x78;
  out[1] = 0xda;
  out.set(deflate, 2);
  const adler = adler32(data);
  const at = deflate.length + 2;
  out[at] = (adler >>> 24) & 0xff;
  out[at + 1] = (adler >>> 16) & 0xff;
  out[at + 2] = (adler >>> 8) & 0xff;
  out[at + 3] = adler & 0xff;
  return out;
}

/** The custom deflater: returns a zlib stream of `data`, or null when it should not be used. */
function deflateCustom(data, period) {
  const n = data.length;
  if (n < 64) return null;
  const maxChain = 48;
  const iterations = 3;
  // Byte histogram of the raw data, for cost-model smoothing below.
  const dataHist = new Uint32Array(256);
  for (let i = 0; i < n; i++) dataHist[data[i]]++;
  let tokens = greedyTokens(data, maxChain, period);
  let best = null;
  for (let it = 0; it < iterations; it++) {
    const [litFreq, distFreq] = tokenStats(tokens);
    const plan = dynamicPlan(litFreq, distFreq);
    const dynBits = 3 + plan.headerBits + dataBits(tokens, plan.litLengths, plan.distLengths);
    const fixBits = 3 + dataBits(tokens, FIXED_LIT, FIXED_DIST);
    const total = Math.min(dynBits, fixBits);
    if (best === null || total < best.total) {
      best = { total, tokens, plan, dynamic: dynBits <= fixBits };
    }
    // The parse model must price every usable symbol finitely: a byte the greedy
    // parse only ever covered with matches, or a distance code it never used
    // (the row-period hint's code, say), would otherwise cost 1e9 and the
    // "optimal" parse would bend itself out of shape avoiding them. Smooth the
    // model's frequencies with pseudo-counts; the emitted plan stays exact.
    const litModel = Float64Array.from(litFreq);
    for (let b = 0; b < 256; b++) if (dataHist[b] > 0 && litModel[b] < 1) litModel[b] = 1;
    const distModel = Float64Array.from(distFreq);
    for (let d = 0; d < 30; d++) if (distModel[d] < 1) distModel[d] = 1;
    const modelPlan = dynamicPlan(litModel, distModel);
    const model = costModel(modelPlan.litLengths, modelPlan.distLengths);
    tokens = optimalTokens(data, model, maxChain, period);
  }
  // One more scoring of the final parse, which the loop's next iteration would have done.
  {
    const [litFreq, distFreq] = tokenStats(tokens);
    const plan = dynamicPlan(litFreq, distFreq);
    const dynBits = 3 + plan.headerBits + dataBits(tokens, plan.litLengths, plan.distLengths);
    const fixBits = 3 + dataBits(tokens, FIXED_LIT, FIXED_DIST);
    const total = Math.min(dynBits, fixBits);
    if (best === null || total < best.total) {
      best = { total, tokens, plan, dynamic: dynBits <= fixBits };
    }
  }
  const w = new BitWriter();
  if (best.dynamic) {
    writeBlock(w, best.tokens, best.plan.litLengths, best.plan.distLengths, best.plan);
  } else {
    writeBlock(w, best.tokens, FIXED_LIT, FIXED_DIST, null);
  }
  const stream = zlibWrap(w.finish(), data);
  // Verify before trusting it: the stream must inflate back to the input exactly.
  let back;
  try {
    back = inflateSync(stream);
  } catch {
    return null;
  }
  if (back.length !== data.length) return null;
  for (let i = 0; i < n; i++) if (back[i] !== data[i]) return null;
  return stream;
}

// ---------------------------------------------------------------------------
// zlib at level 9, the safety net and screen
// ---------------------------------------------------------------------------

const SCREEN_OPTS = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };

function zlibBest(data) {
  let best = null;
  for (const opts of [
    { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY },
    { level: 9, memLevel: 9, strategy: constants.Z_FILTERED },
  ]) {
    const out = deflateSync(data, opts);
    if (best === null || out.length < best.length) best = out;
  }
  return best;
}


// ---------------------------------------------------------------------------
// One instance
// ---------------------------------------------------------------------------

// Deterministic work budget for the custom deflater, in input bytes across the
// whole run: the sandbox gives the set 60 seconds, and the budget keeps the
// expensive optimal parse bounded no matter what the drawn set contains. The
// budget is spent by input size only — never by the clock — so two runs of the
// same inputs stay byte-identical.
let customBudget = 4 * 1024 * 1024;

function squeeze(rgba, width, height) {
  const screened = [];
  for (const form of formsOf(rgba)) {
    const chunkBytes = (form.plte ? 12 + form.plte.length : 0) + (form.trns ? 12 + form.trns.length : 0);
    for (const choice of form.filters) {
      const data = filteredSamples(form.samples, width, height, form.bpp, choice);
      const stream = deflateSync(data, SCREEN_OPTS);
      screened.push({ form, data, bytes: stream.length + chunkBytes });
    }
  }
  screened.sort((a, b) => a.bytes - b.bytes);
  let best = null;
  const finalists = screened.slice(0, 2);
  for (let k = 0; k < finalists.length; k++) {
    const cand = finalists[k];
    let stream = zlibBest(cand.data);
    if (k === 0 && cand.data.length <= 1500000 && customBudget >= cand.data.length) {
      // The custom deflater earns its keep on the smaller streams (palette,
      // grey, flat); on multi-megabyte rich/alpha streams zlib's deep match
      // search wins outright, so it is not run there. Structural hint: the
      // filtered row period.
      customBudget -= cand.data.length;
      const custom = deflateCustom(cand.data, width * cand.form.bpp + 1);
      if (custom !== null && custom.length < stream.length) stream = custom;
    }
    const png = pngOf(width, height, cand.form.colourType, cand.form.plte, cand.form.trns, stream);
    if (best === null || png.length < best.length) best = png;
  }
  return best;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), squeeze(image.rgba, image.width, image.height));
}
