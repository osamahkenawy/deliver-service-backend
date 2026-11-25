/**
 * download-name.js — the name a downloaded file carries (owner, Nov 21 2026: "the shipper's statement should show his
 * name and the statement date on the file").
 *
 * A file name travels in a header, which carries ASCII only, so an Arabic name used to be stripped and the file came
 * down as `merchant-76.pdf`. RFC 5987 lets the header carry both: `filename=` with an ASCII fallback every browser
 * understands, and `filename*=UTF-8''…` with the real name, which every browser we support prefers. So the owner gets
 * "متجر الشهامة 2026-11-21.pdf" and nothing older breaks.
 *
 *   disposition('أحمد ستور 2026-11-21', 'pdf')  →  attachment; filename="..."; filename*=UTF-8'...
 *   fileStem(['متجر الشهامة', '2026-11-21'])    →  'متجر الشهامة 2026-11-21'
 */

/** One line of a name: no slashes, quotes, control characters or runs of spaces */
export const clean = (v, max = 80) => String(v ?? '')
  .replace(/[\u0000-\u001f\u007f"'\\/:*?<>|]+/g, ' ')
  .replace(/\s+/g, ' ')
  .trim()
  .slice(0, max);

/** The parts of a file name, joined with spaces, blanks dropped */
export const fileStem = (parts, max = 120) => clean(parts.filter(Boolean).join(' '), max);

/** The ASCII the header's plain `filename=` carries; a name with no ASCII letter falls back to `fallback` */
export function asciiName(stem, fallback = 'file') {
  const a = String(stem ?? '').replace(/[^\x20-\x7e]+/g, ' ').replace(/[^A-Za-z0-9 ._-]+/g, ' ').replace(/\s+/g, '-').replace(/^-+|-+$/g, '');
  return /[A-Za-z0-9]/.test(a) ? a.slice(0, 80) : fallback;
}

/**
 * The whole Content-Disposition value for a download.
 * @param {string} stem      the name without its extension, in any script
 * @param {string} ext       the extension with no dot ('pdf', 'csv')
 * @param {string} fallback  the ASCII name when the stem has no ASCII in it
 */
export function disposition(stem, ext = 'pdf', fallback = 'file') {
  const name = fileStem([stem]);
  const ascii = `${asciiName(name, fallback)}.${ext}`;
  const utf8 = encodeURIComponent(`${name || fallback}.${ext}`).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${utf8}`;
}
