/**
 * order-search.js: the order search of every list built on routes/orders.js listFilters: the Orders page (its list, tab
 * counts, Export CSV, By shipper and By status with their files), Dispatch's List view and the other GET /orders callers
 * (owner, Nov 24 2026: "الطلبات لما باجي فلتر بالسيرش مش اكيروت", the search was not accurate).
 *
 * The old search was one LIKE '%text%' on the order number, customer name, phone, tracking token and reference. It missed
 * أحمد typed as احمد (MySQL's collations keep أ إ آ ا, ة ه and ى ي apart and count harakat and tatweel), every phone
 * written the other way (050… against +971 50…, spaces, dashes, the second phone), the AWB, the shipper and the area; it
 * found Khalid for "ali", سعيد for "عيد", random orders through a piece of their tracking token, every order of the 24th
 * for "12", and everything for "%" (% and _ were wildcards).
 *
 * Now, as the run sheet search (dashboard components/run-sheet/runSheetSearch.js) and the zone search (lib/zoneSearch.js):
 *  - Text is folded: case, accents, Arabic marks, tatweel and letter forms (أ إ آ ٱ = ا, ة = ه, ى ئ = ي, ؤ = و, …) and
 *    Arabic or Persian digits; punctuation counts as a space.
 *  - Every typed word must START a word of the order: order number, reference, AWB, customer, shipper (company and
 *    contact name), area, address, building, zone; also after the Arabic article (برشا finds البرشاء, البرشا finds برشا).
 *    Words may come in any order and from different fields ("ahmed nahda"). Typed run together or split otherwise, 6
 *    letters or more also find the stored words ("albarsha" finds Al Barsha, "عبد الله" finds عبدالله).
 *  - A typed number is also found at the END of the order number, the AWB or a reference word ("45" finds …-0045 and
 *    reference 12345), and, from 4 digits, inside the customer's phone or second phone, written the local way or the
 *    international way ("050 123 4567", "+971 50 123", "00971…", "4567", "٠٥٠١٢٣").
 *  - A code typed in one go ("VEL-20261124-0045", "20261124-0045", "VEL202611240045", "INV-1001", "K_77") is matched as
 *    one code, without its punctuation, against the order number, reference and AWB (letters and digits, or 6 digits or
 *    more), so its pieces never match other orders' dates or phones.
 *  - A tracking token is found only in full, or inside a pasted tracking link (…/track/<token>).
 *  - Later stops of a multi stop order are found by their customer's name and phone.
 * Results: what was typed in full first (the order number, reference, AWB or tracking token, or the end of the order
 * number), then a phone, then the customer's name, then the rest, each in the tab's own order (orderBy).
 *
 * Speed: the typed words become regular expressions with a class per letter (ا matches ا أ إ آ ٱ, marks and tatweel may
 * sit between letters), run on the stored text as it is. Folding every row in SQL (REPLACE per letter form) took seconds
 * on 30,000 orders; one expression per word takes about a tenth of a second.
 *
 *   searchSql(raw, alias)  { sql: ' AND (…)', params, orderBy: { sql, params } | null } or null when nothing is typed
 *   parseSearch(raw)       what was typed, read once (tests)
 *   wordPattern(word)      a folded word as the expression that finds it at a word start (tests)
 */
import { query } from './database.js';

const MAX_LEN = 120;
const MAX_WORDS = 8;
// Country codes whose local mobiles start with a 0 (+971 50… is 050… at home): the Gulf and Arab countries with a trunk
// 0, and a few others the companies deliver for. A typed number in either form finds the other.
const TRUNK_0 = ['971', '966', '20', '962', '963', '964', '961', '212', '216', '213', '92', '90', '44', '91'];

/* ── Folding the typed text ── */
const cp = (n) => String.fromCodePoint(n);
const cps = (...list) => list.map(cp).join('');
// Letter forms evened out (stored text keeps them precomposed; NFKD also splits most of them for the typed text)
const FORMS = [
  [0x0627, [0x0623, 0x0625, 0x0622, 0x0671, 0x0672, 0x0673]], // alef: hamza above, below, madda, wasla
  [0x0648, [0x0624]],                                          // waw with hamza
  [0x064A, [0x0626, 0x0649, 0x06CC, 0x06D2, 0x06D3]],          // yeh: with hamza, alef maqsura, Persian and Urdu yeh
  [0x0647, [0x0629, 0x06C1, 0x06BE, 0x06C0]],                  // heh: teh marbuta, Urdu heh
  [0x0643, [0x06A9]],                                          // kaf: keheh
];
const FOLD = new Map();
for (const [to, from] of FORMS) for (const f of from) FOLD.set(cp(f), cp(to));
FOLD.set(cp(0x0131), 'i'); // dotless i
for (let d = 0; d < 10; d += 1) { FOLD.set(cp(0x0660 + d), String(d)); FOLD.set(cp(0x06F0 + d), String(d)); }
const TATWEEL = cp(0x0640);
const AL = cps(0x0627, 0x0644); // the Arabic article

/** The typed text folded: lower case, no marks or tatweel, Arabic letter forms and digits evened out */
export function foldSearch(raw) {
  const base = String(raw ?? '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
  let out = '';
  for (const c of base) { if (c !== TATWEEL) out += FOLD.get(c) ?? c; }
  return out;
}
const wordsOf = (s) => s.replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/* ── A folded word as a regular expression on the stored text (MySQL's ICU, case insensitive) ── */
const CLASS = new Map();
for (const [to, from] of FORMS) CLASS.set(cp(to), `[${cps(to, ...from)}]`);
for (let d = 0; d < 10; d += 1) CLASS.set(String(d), `[${d}${cp(0x0660 + d)}${cp(0x06F0 + d)}]`);
// Latin letters with their accented forms (the typed text lost its accents to NFKD; the stored text keeps them)
const LATIN = { a: 'àáâãäåāăą', c: 'çćč', e: 'èéêëēĕėęě', i: 'ìíîïīĭįı', n: 'ñńň', o: 'òóôõöøōŏő', u: 'ùúûüūŭůűų', y: 'ýÿ', s: 'śšş', z: 'źżž', g: 'ğ' };
for (const [k, v] of Object.entries(LATIN)) CLASS.set(k, `[${k}${v}]`);
const GAP = `[[:M:]${TATWEEL}]*`;            // marks and tatweel may sit between the letters of a stored word
const START = '(^|[^[:L:][:N:][:M:]])';       // a word starts after the start or a sign
const END = '($|[^[:L:][:N:][:M:]])';
// Only letters and digits reach here (wordsOf), so nothing needs escaping; anything else is dropped to be safe
const lettersOf = (w) => [...w].filter(c => /[\p{L}\p{N}]/u.test(c)).map(c => CLASS.get(c) || c).join(GAP);
const ARTICLE = `(${CLASS.get(cp(0x0627))}${GAP}${cp(0x0644)}${GAP})?`;

/** The expression that finds a folded word at the start of a stored word, also after the Arabic article */
export function wordPattern(w) {
  if (/^\p{Script=Arabic}/u.test(w) && w !== AL) {
    const core = w.startsWith(AL) && w.length > 2 ? w.slice(2) : w;
    return `${START}${ARTICLE}${lettersOf(core)}`;
  }
  return `${START}${lettersOf(w)}`;
}
// The end of a stored word (a reference ending in the typed digits)
const endPattern = (w) => `${lettersOf(w)}${END}`;
// Typed run together or split differently from the stored words ("albarsha" finds Al Barsha, "عبد الله" finds عبدالله):
// the letters from a word start, with spaces or dashes allowed between them. Only for 6 letters or more, or "ali" would
// find "Al Iqbal".
const SPAN = `[[:M:]${TATWEEL}[:space:]-]*`;
const spanPattern = (joined) => `${START}${[...joined].map(c => CLASS.get(c) || c).join(SPAN)}`;

/* ── The columns there are (older databases may lack some) ── */
let schema = null;
async function searchSchema() {
  if (!schema) {
    schema = (async () => {
      const rows = await query(
        `SELECT TABLE_NAME AS t, COLUMN_NAME AS c FROM information_schema.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND (
           (TABLE_NAME = 'orders' AND COLUMN_NAME IN ('reference_id', 'awb_number', 'recipient_phone_alt', 'recipient_area',
             'building_name', 'is_multi_stop'))
           OR (TABLE_NAME = 'packages' AND COLUMN_NAME IN ('order_id', 'recipient_name', 'recipient_phone')))`);
      const has = new Set(rows.map(r => `${r.t}.${r.c}`));
      return {
        ref: has.has('orders.reference_id'), awb: has.has('orders.awb_number'), alt: has.has('orders.recipient_phone_alt'),
        area: has.has('orders.recipient_area'), building: has.has('orders.building_name'),
        stops: has.has('orders.is_multi_stop') && ['order_id', 'recipient_name', 'recipient_phone'].every(c => has.has(`packages.${c}`)),
      };
    })().catch((err) => { schema = null; throw err; });
  }
  return schema;
}

/* ── What was typed ── */
/**
 * { words, joined, code, phone, token, punctOnly, oneGo } or null when nothing is typed.
 *   words   the folded words (each must be found)
 *   code    the whole text as one code without its signs: letters and digits (3 or more), or 6 digits or more
 *   phone   { digits, intl } when the whole text reads as a phone number (digits, spaces, + - ( ) .), 4 digits or more
 *   token   a tracking token typed in full or inside a tracking link
 */
export function parseSearch(raw) {
  let text = String(raw ?? '').slice(0, MAX_LEN).trim();
  if (!text) return null;
  let token = '';
  const link = /\/track\/([A-Za-z0-9-]{6,64})/i.exec(text);
  if (link) { token = link[1]; text = token; }
  const folded = foldSearch(text);
  const spaced = wordsOf(folded);
  const words = spaced ? [...new Set(spaced.split(' '))].slice(0, MAX_WORDS) : [];
  const joined = spaced.replace(/ /g, '');
  const oneGo = !/\s/.test(text);
  if (!token && oneGo && /^[a-z0-9-]{8,64}$/i.test(text) && /\d/.test(text)) token = text;
  const letters = /\p{L}/u.test(joined);
  const code = /\d/.test(joined) && joined.length >= (letters ? 3 : 6) ? joined : '';
  let phone = null;
  if (/^[\d\s+\-().]+$/.test(folded) && joined.length >= 4) {
    let d = joined;
    let intl = /^\s*(\+|00)/.test(folded);
    if (d.startsWith('00') && d.length > 8) d = d.slice(2);
    if (!intl && d.length >= 11) intl = TRUNK_0.some(c => d.startsWith(c) && d.length >= c.length + 8);
    phone = { digits: d, intl };
  }
  // A code typed in one go with its signs (VEL-…, INV_1001) goes as one code only: its pieces would find other orders
  const asCode = !!code && oneGo && /[^\p{L}\p{N}]/u.test(folded);
  return { words, joined, code, phone, token, asCode, punctOnly: !joined && !token };
}

// Typed digits against a phone's digits (pc, in SQL): anywhere (4 digits or more), and from the start written the other
// way: a local 05… against +971 5… / 00971 5… / 5…, an international +971 5… against 05… / 5…
function phoneSql(pc, { digits: d, intl }) {
  const parts = [];
  const params = [];
  if (d.length >= 4) { parts.push(`${pc} LIKE ?`); params.push(`%${d}%`); }
  if (intl) {
    const cc = TRUNK_0.find(c => d.startsWith(c));
    const rest = cc ? d.slice(cc.length).replace(/^0+/, '') : '';
    if (rest.length >= 3) { parts.push(`${pc} REGEXP ?`); params.push(`^(00)?(${cc})?0*${rest}`); }
  } else if (/^0[1-9]/.test(d) && d.length >= 4) {
    parts.push(`${pc} REGEXP ?`); params.push(`^(00)?(${TRUNK_0.join('|')})?0*${d.slice(1)}`);
    if (d.length >= 7) { parts.push(`${pc} LIKE ?`); params.push(`%${d.slice(1)}%`); }
  }
  return parts.length ? { sql: `(${parts.join(' OR ')})`, params } : null;
}

/**
 * The search as SQL for a WHERE that reads orders as `a` (the list's `o`): ' AND (…)' with its params, and orderBy (put
 * it first in ORDER BY, its params after the WHERE's). null when nothing is typed.
 */
export async function searchSql(raw, a = 'o') {
  const s = parseSearch(raw);
  if (!s) return null;
  if (s.punctOnly) return { sql: ' AND 1 = 0', params: [], orderBy: null };
  const sc = await searchSchema();
  const u = (expr) => `CONVERT(COALESCE(${expr}, '') USING utf8mb4)`; // one character set, whatever each table's collation
  const shipper = `(SELECT CONCAT_WS(' ', ${u('sc.company_name')}, ${u('sc.full_name')}) FROM clients sc WHERE sc.id = ${a}.client_id)`;
  const zone = `(SELECT ${u('sz.name')} FROM zones sz WHERE sz.id = ${a}.zone_id)`;
  const cols = [`${a}.order_number`, sc.ref && `${a}.reference_id`, sc.awb && `${a}.awb_number`, `${a}.recipient_name`,
    sc.area && `${a}.recipient_area`, `${a}.recipient_address`, sc.building && `${a}.building_name`].filter(Boolean);
  const text = `CONCAT_WS(' ', ${[...cols.map(u), u(shipper), u(zone)].join(', ')})`;
  const phones = [`${a}.recipient_phone`, ...(sc.alt ? [`${a}.recipient_phone_alt`] : [])].map(c => `REGEXP_REPLACE(COALESCE(${c}, ''), '[^0-9]+', '')`);
  const like = (expr, pat) => ({ sql: `REGEXP_LIKE(${expr}, ?, 'i')`, params: [pat] });

  const ors = [];
  const params = [];
  const push = (part) => { ors.push(part.sql); params.push(...part.params); };

  // Every typed word found somewhere
  if (s.words.length && !s.asCode) {
    const each = s.words.map((w) => {
      const alt = [like(text, wordPattern(w))];
      if (/^\d+$/.test(w)) {
        // The end of the order number, the AWB or a reference word ("45" finds VEL-…-0045, reference 12345)
        alt.push({ sql: `${a}.order_number LIKE ?`, params: [`%${w}`] });
        if (sc.awb) alt.push({ sql: `${a}.awb_number LIKE ?`, params: [`%${w}`] });
        if (sc.ref) alt.push(like(`${a}.reference_id`, endPattern(w)));
        // (a whole phone number typed is matched once, below)
        if (!s.phone) for (const pc of phones) { const p = phoneSql(pc, { digits: w, intl: false }); if (p) alt.push(p); }
      }
      return { sql: `(${alt.map(x => x.sql).join(' OR ')})`, params: alt.flatMap(x => x.params) };
    });
    push({ sql: `(${each.map(e => e.sql).join(' AND ')})`, params: each.flatMap(e => e.params) });
    if (/\p{L}/u.test(s.joined) && [...s.joined].length >= 6) push(like(text, spanPattern(s.joined)));
  }
  // One code without its signs: inside the order number, reference or AWB
  if (s.code) {
    const plain = (c) => `REGEXP_REPLACE(COALESCE(${c}, ''), '[^[:L:][:N:]]+', '')`;
    const codes = [`REPLACE(${a}.order_number, '-', '')`, sc.ref && plain(`${a}.reference_id`), sc.awb && `REPLACE(COALESCE(${a}.awb_number, ''), '-', '')`].filter(Boolean);
    push({ sql: `(${codes.map(c => `${c} LIKE ?`).join(' OR ')})`, params: codes.map(() => `%${s.code}%`) });
  }
  if (s.phone) for (const pc of phones) { const p = phoneSql(pc, s.phone); if (p) push(p); }
  if (s.token) push({ sql: `${a}.tracking_token = ?`, params: [s.token] });
  // Later stops of a multi stop order: their customer's name (every word) or phone
  if (sc.stops && ((s.words.length && !s.asCode) || s.phone)) {
    const inner = [];
    if (s.words.length && !s.asCode) {
      const each = s.words.map(w => like(`p.recipient_name`, wordPattern(w)));
      inner.push({ sql: `(${each.map(e => e.sql).join(' AND ')})`, params: each.flatMap(e => e.params) });
    }
    const ph = s.phone ? phoneSql(`REGEXP_REPLACE(COALESCE(p.recipient_phone, ''), '[^0-9]+', '')`, s.phone) : null;
    if (ph) inner.push(ph);
    if (inner.length) {
      push({ sql: `(${a}.is_multi_stop = 1 AND EXISTS (SELECT 1 FROM packages p WHERE p.order_id = ${a}.id AND (${inner.map(x => x.sql).join(' OR ')})))`,
        params: inner.flatMap(x => x.params) });
    }
  }
  if (!ors.length) return { sql: ' AND 1 = 0', params: [], orderBy: null };

  // Best first: what was typed in full, then a phone, then the customer's name, then the rest
  const whens = [];
  const rankP = [];
  const exact = [];
  if (s.joined) {
    exact.push(`REPLACE(${a}.order_number, '-', '') = ?`); rankP.push(s.joined);
    if (sc.ref) { exact.push(`REGEXP_REPLACE(COALESCE(${a}.reference_id, ''), '[^[:L:][:N:]]+', '') = ?`); rankP.push(s.joined); }
    if (sc.awb) { exact.push(`REPLACE(COALESCE(${a}.awb_number, ''), '-', '') = ?`); rankP.push(s.joined); }
    if (/^\d+$/.test(s.joined)) { exact.push(`${a}.order_number LIKE ?`); rankP.push(`%${s.joined}`); }
  }
  if (s.token) { exact.push(`${a}.tracking_token = ?`); rankP.push(s.token); }
  if (exact.length) whens.push(`WHEN ${exact.join(' OR ')} THEN 0`);
  if (s.phone && s.phone.digits.length >= 7) {
    whens.push(`WHEN ${phones.map(pc => `${pc} LIKE ?`).join(' OR ')} THEN 1`);
    const tail = s.phone.digits.replace(/^0+/, '').slice(-8);
    phones.forEach(() => rankP.push(`%${tail}`));
  }
  if (s.words.length && !s.asCode) {
    whens.push(`WHEN REGEXP_LIKE(${a}.recipient_name, ?, 'i') THEN 2`);
    rankP.push(wordPattern(s.words[0]));
  }
  const orderBy = whens.length ? { sql: `CASE ${whens.join(' ')} ELSE 3 END`, params: rankP } : null;
  return { sql: ` AND (${ors.join(' OR ')})`, params, orderBy };
}
