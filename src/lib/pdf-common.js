/**
 * Shared PDF helpers for shipping labels (lib/shipping-labels.js) and invoices (routes/invoices.js)
 *
 *   - Arabic text: PDFKit's built-in fonts (Helvetica) can't draw Arabic, so Arabic goes through the
 *     bundled Amiri font, word by word in visual order (drawRich).
 *   - Tenant logos: fetched only from public addresses or read from backend/uploads (loadLogo).
 */
import fs from 'fs';
import path from 'path';
import https from 'https';
import http from 'http';
import dns from 'dns';
import net from 'net';
import { fileURLToPath } from 'url';

const BACKEND_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

// ── Arabic font support ───────────────────────────────────────
const AMIRI_REGULAR = path.join(BACKEND_ROOT, 'assets/fonts/Amiri-Regular.ttf');
const AMIRI_BOLD = path.join(BACKEND_ROOT, 'assets/fonts/Amiri-Bold.ttf');
export const HAS_AMIRI = fs.existsSync(AMIRI_REGULAR) && fs.existsSync(AMIRI_BOLD);
if (!HAS_AMIRI) console.warn('[PDF] Amiri fonts missing (assets/fonts): Arabic text will not render on labels or invoices');

// Registers 'Amiri' and 'Amiri-Bold' on a document; false when the font files are missing
export function registerArabicFonts(doc) {
  if (!HAS_AMIRI) return false;
  doc.registerFont('Amiri', AMIRI_REGULAR);
  doc.registerFont('Amiri-Bold', AMIRI_BOLD);
  return true;
}

export function hasArabic(str) {
  if (!str) return false;
  return /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/.test(str);
}

// Characters the built-in fonts can draw (WinAnsi)
const WIN_ANSI = /^[\x00-\x7F\u00A0-\u00FF\u0152\u0153\u0160\u0161\u0178\u017D\u017E\u0192\u02C6\u02DC\u2013\u2014\u2018-\u201A\u201C-\u201E\u2020-\u2022\u2026\u2030\u2039\u203A\u20AC\u2122]*$/;
// Letters outside WinAnsi that Amiri has (Latin Extended-A: Turkish "ş", "ı", Polish, Czech…);
// lines with them go through the Unicode font when one is given
const EXTENDED_LATIN = /[\u0100-\u0151\u0154-\u015F\u0162-\u0177\u0179-\u017C\u017F]/;

// ── Arabic lines ──────────────────────────────────────────────
// PDFKit (fontkit) shapes Arabic and lays out a single word right-to-left correctly, but drops
// spaces when one line mixes several words ("عمر سعيد" came out as "سعيدعمر"). Lines with Arabic
// are therefore drawn word by word, in visual order, with our own spacing and wrapping.
// Hebrew/Arabic letters (not Arabic punctuation like "،", which takes the direction of its neighbours)
const RTL_CHAR = /[\u05D0-\u05EA\u0620-\u064A\u066E-\u06D3\u06D5\u06FA-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/;
const LTR_CHAR = /[A-Za-z\u00C0-\u024F]/;
const NUMBERISH = /^[\d+\-.,()/#:]+$/;
const TRAILING_PUNCT = /^(.+?)([،,.:;!?؛؟]+)$/u;

// Visual left-to-right order of one line's words (a small subset of the Unicode bidi rules)
export function visualOrder(words) {
  const first = words.find((w) => RTL_CHAR.test(w) || LTR_CHAR.test(w));
  if (!first || !RTL_CHAR.test(first)) {
    // Left-to-right line: only runs of Arabic words flip
    const out = [];
    let run = [];
    for (const w of words) {
      if (RTL_CHAR.test(w)) { run.push(w); continue; }
      if (run.length) { out.push(...run.reverse()); run = []; }
      out.push(w);
    }
    return out.concat(run.reverse());
  }
  // Right-to-left line: runs of English words and numbers ("Al Barsha 2", "+971 50 444 0004") keep
  // their order as one group; the groups are then laid out from the right
  const groups = [];
  for (const w of words) {
    const last = groups[groups.length - 1];
    const keep = !RTL_CHAR.test(w) && (LTR_CHAR.test(w) || NUMBERISH.test(w));
    if (keep && last?.keep) last.words.push(w);
    else groups.push({ keep, words: [w] });
  }
  return groups.reverse().flatMap((g) => {
    if (!g.keep && g.words.some((w) => RTL_CHAR.test(w))) return g.words;
    // Punctuation after a number or English text ("12،", "Layla,") follows the line's direction:
    // it sits on the group's left
    const ws = [...g.words];
    const m = ws[ws.length - 1].match(TRAILING_PUNCT);
    if (m) { ws[ws.length - 1] = m[1]; ws[0] = m[2] + ws[0]; }
    return ws;
  });
}

// fontkit lays a word in Arabic (or Hebrew) script out right to left as a whole, its digits too: "١٢٠٤" came out "٤٠٢١"
// (run sheet, Nov 19 2026). The numbers in such a word are handed over reversed, so they come out in reading order.
const ARABIC_DIGITS = /[\u0660-\u0669\u06F0-\u06F9]/;
const DIGIT_RUN = /[0-9\u0660-\u0669\u06F0-\u06F9](?:[0-9\u0660-\u0669\u06F0-\u06F9.,:/\u066B\u066C]*[0-9\u0660-\u0669\u06F0-\u06F9])?/g;
export function rtlWordForFontkit(w) {
  return RTL_CHAR.test(w) || ARABIC_DIGITS.test(w) ? w.replace(DIGIT_RUN, (m) => [...m].reverse().join('')) : w;
}

const alignOffset = (align, width, lineW) =>
  (!width || align === 'left' ? 0 : (width - lineW) * (align === 'right' ? 1 : 0.5));

// One paragraph through PDFKit's own layout
function drawPlain(doc, str, x, y, { width, lineGap, single, align, measure }) {
  if (single) {
    if (!measure) doc.text(str, x + alignOffset(align, width, doc.widthOfString(str)), y, { lineBreak: false });
    return doc.currentLineHeight(true);
  }
  if (!measure) doc.text(str, x, y, { width, lineGap, align });
  return doc.heightOfString(str, { width, lineGap });
}

// Splits one paragraph into lines (unless `single`). With two fonts, the English words of an Arabic
// line (an order number) keep the main font; other lines, such as Turkish, use arabicFont throughout.
function wrapWords(doc, str, { width, font, arabicFont, single }) {
  const keepLatin = font !== arabicFont && hasArabic(str);
  const fontOf = (w) => (keepLatin && !hasArabic(w) && WIN_ANSI.test(w) ? font : arabicFont);
  const space = doc.font(arabicFont).widthOfString(' ');
  const lines = [];
  let line = [];
  let lineW = 0;
  for (const w of str.trim().split(/\s+/)) {
    const wW = doc.font(fontOf(w)).widthOfString(w);
    const add = line.length ? space + wW : wW;
    if (!single && line.length && lineW + add > width) { lines.push({ words: line, w: lineW }); line = [w]; lineW = wW; }
    else { line.push(w); lineW += add; }
  }
  if (line.length) lines.push({ words: line, w: lineW });
  return { lines, space, fontOf };
}

// One paragraph placed word by word, each line in visual order
function drawWords(doc, str, x, y, { width, font, arabicFont, single, align, lineH, shift, measure }) {
  const { lines, space, fontOf } = wrapWords(doc, str, { width, font, arabicFont, single });
  if (!measure) {
    lines.forEach((ln, i) => {
      let cx = x + alignOffset(align, width, ln.w);
      for (const w of visualOrder(ln.words)) {
        const f = fontOf(w);
        doc.font(f).text(f === font && f !== arabicFont ? w : rtlWordForFontkit(w), cx, y + (f === font ? 0 : shift) + i * lineH, { lineBreak: false });
        cx += doc.widthOfString(w) + space;
      }
    });
  }
  return lines.length * lineH;
}

// Draws text at (x, y) within `width` and returns the height used (`measure: true` only measures).
//   font        the main font: a built-in one such as Helvetica, or Amiri for an all-Arabic label
//   arabicFont  font for the lines `font` can't draw (Arabic, or letters such as "ş"); defaults to
//               `font`. When it differs, those lines sit on `font`'s baseline and get room for
//               Arabic's taller letters, so a row mixing both lines up.
//   align       'left' | 'right' | 'center' within `width`
//   single      one line, never wrapped
// Text without Arabic goes through PDFKit as before; each line ("\n") is handled on its own.
export function drawRich(doc, text, x, y, { width, font, arabicFont = font, size, color, lineGap = 0, single = false, align = 'left', measure = false }) {
  let str = text == null ? '' : String(text);
  doc.font(font).fontSize(size).fillColor(color);
  if (!str) return 0;
  if (single) str = str.replace(/\s*\n\s*/g, ' ');
  const special = (s) => hasArabic(s) || (arabicFont !== font && EXTENDED_LATIN.test(s));
  if (!special(str)) return drawPlain(doc, str, x, y, { width, lineGap, single, align, measure });

  const baseAscender = doc._font.ascender;   // per 1000 units of font size
  const baseLineH = doc.currentLineHeight(true);
  doc.font(arabicFont);
  const mixed = arabicFont !== font;
  const shift = mixed ? ((baseAscender - doc._font.ascender) / 1000) * size : 0;
  const lineH = (mixed ? Math.max(baseLineH, size * 1.45) : doc.currentLineHeight(true)) + lineGap;

  let h = 0;
  for (const para of str.trim().split(/\r?\n/)) {
    if (!para.trim()) { h += lineH; continue; }
    if (special(para)) {
      h += drawWords(doc, para, x, y + h, { width, font, arabicFont, single, align, lineH, shift, measure });
    } else {
      doc.font(font);
      h += drawPlain(doc, para, x, y + h, { width, lineGap, single, align, measure });
    }
  }
  doc.font(font);
  return h;
}

// Width of `text` on one line, as drawRich would draw it
export function widthOfRich(doc, text, { font, arabicFont = font, size }) {
  const str = text == null ? '' : String(text).replace(/\s*\n\s*/g, ' ');
  doc.font(font).fontSize(size);
  if (!hasArabic(str) && (arabicFont === font || !EXTENDED_LATIN.test(str))) return doc.widthOfString(str);
  const { lines } = wrapWords(doc, str, { font, arabicFont, single: true });
  doc.font(font);
  return lines.length ? lines[0].w : 0;
}

// ── Tenant logos ──────────────────────────────────────────────
// A tenant can type any logo URL, so the server must not be pointed at internal addresses
// (cloud metadata, localhost, the private network) or made to wait forever.
const LOGO_MAX_BYTES = 3 * 1024 * 1024;
function isPrivateAddress(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const v6 = ip.toLowerCase();
  if (v6.startsWith('::ffff:')) return isPrivateAddress(v6.slice(7));
  return v6 === '::1' || v6 === '::' || v6.startsWith('fc') || v6.startsWith('fd') || v6.startsWith('fe80');
}
async function assertPublicHost(hostname) {
  const { address } = await dns.promises.lookup(hostname);
  if (isPrivateAddress(address)) throw new Error('Logo host is not a public address');
}

async function fetchImageBuffer(url, hops = 0) {
  const u = new URL(url);
  if (!['http:', 'https:'].includes(u.protocol)) throw new Error('Unsupported logo URL');
  await assertPublicHost(u.hostname);
  return new Promise((resolve, reject) => {
    const client = u.protocol === 'https:' ? https : http;
    const req = client.get(u, { timeout: 5000 }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        if (hops >= 3) return reject(new Error('Too many redirects'));
        return fetchImageBuffer(new URL(res.headers.location, u).toString(), hops + 1).then(resolve).catch(reject);
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error(`HTTP ${res.statusCode}`)); }
      const chunks = [];
      let size = 0;
      res.on('data', (c) => {
        size += c.length;
        if (size > LOGO_MAX_BYTES) { req.destroy(new Error('Logo is too large')); return; }
        chunks.push(c);
      });
      res.on('end', () => resolve(Buffer.concat(chunks)));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('Logo request timed out')));
    req.on('error', reject);
  });
}

// Uploaded logos live in backend/uploads (served at /uploads); a stored path must not reach any other file
const UPLOADS_ROOT = path.join(BACKEND_ROOT, 'uploads');
export async function loadLogo(logoUrl) {
  if (!logoUrl) return null;
  try {
    if (/^https?:\/\//i.test(logoUrl)) {
      const buf = await fetchImageBuffer(logoUrl);
      return buf && buf.length > 100 ? buf : null;
    }
    const localPath = path.resolve(BACKEND_ROOT, logoUrl.replace(/^\//, ''));
    if (!localPath.startsWith(UPLOADS_ROOT + path.sep)) return null;
    if (fs.existsSync(localPath)) return fs.readFileSync(localPath);
  } catch (e) { console.error('[PDF] Logo load failed:', e.message); }
  return null;
}

// ── Logo for documents ────────────────────────────────────────
// Uploaded logos often sit on a big white canvas (Velora's is 1536×1024 with the mark in the middle), so in a small
// box the mark came out tiny. For PNGs: crop to the drawn part, and pick the logo's main colour for thin accents.
// Returns { image, accent } (accent '#rrggbb' or null); anything it can't read is passed through as it is.
export async function prepareLogo(buf) {
  if (!buf) return null;
  const isPng = buf.length > 8 && buf.readUInt32BE(0) === 0x89504e47;
  if (!isPng) return { image: buf, accent: null };
  try {
    const { PNG } = await import('pngjs');
    const png = PNG.sync.read(buf);
    const { width: w, height: h, data } = png;
    if (w * h > 16e6) return { image: buf, accent: null };
    let x0 = w, y0 = h, x1 = -1, y1 = -1;
    const buckets = new Map();
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        const a = data[i + 3];
        if (a < 24) continue;
        const r = data[i], g = data[i + 1], b = data[i + 2];
        if (Math.min(r, g, b) > 236) continue; // white canvas
        if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
        const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
        if (a > 200 && mx - mn > 70 && mx > 60) {
          const k = (r >> 4) << 8 | (g >> 4) << 4 | (b >> 4);
          const e = buckets.get(k) || [0, 0, 0, 0];
          e[0]++; e[1] += r; e[2] += g; e[3] += b;
          buckets.set(k, e);
        }
      }
    }
    let accent = null;
    let best = null;
    for (const e of buckets.values()) if (!best || e[0] > best[0]) best = e;
    if (best && best[0] > 40) accent = '#' + [best[1], best[2], best[3]].map(v => Math.round(v / best[0]).toString(16).padStart(2, '0')).join('');
    if (x1 < 0) return { image: buf, accent };
    const pad = Math.round(Math.max(x1 - x0, y1 - y0) * 0.02);
    x0 = Math.max(0, x0 - pad); y0 = Math.max(0, y0 - pad); x1 = Math.min(w - 1, x1 + pad); y1 = Math.min(h - 1, y1 + pad);
    const cw = x1 - x0 + 1, ch = y1 - y0 + 1;
    // At most ~800px wide: plenty for a logo printed 2 to 3 inches wide, and keeps each PDF small
    const f = Math.max(1, Math.ceil(cw / 800));
    const ow = Math.floor(cw / f), oh = Math.floor(ch / f);
    const out = new PNG({ width: ow, height: oh });
    for (let y = 0; y < oh; y++) {
      for (let x = 0; x < ow; x++) {
        const s = [0, 0, 0, 0];
        for (let dy = 0; dy < f; dy++) for (let dx = 0; dx < f; dx++) {
          const i = ((y0 + y * f + dy) * w + x0 + x * f + dx) * 4;
          s[0] += data[i]; s[1] += data[i + 1]; s[2] += data[i + 2]; s[3] += data[i + 3];
        }
        const o = (y * ow + x) * 4;
        for (let c = 0; c < 4; c++) out.data[o + c] = Math.round(s[c] / (f * f));
        // An off white canvas (#f6f6f6) showed as a grey box on the white page: fade light pixels out
        const lo = Math.min(out.data[o], out.data[o + 1], out.data[o + 2]);
        if (lo > 228) out.data[o + 3] = Math.round(out.data[o + 3] * Math.max(0, (250 - lo) / 22));
      }
    }
    return { image: PNG.sync.write(out), accent };
  } catch (e) {
    console.error('[PDF] Logo prepare failed:', e.message);
    return { image: buf, accent: null };
  }
}
