// Super Admin email templates (sa_email_templates) live in the database, so the
// code-side clean-up doesn't reach them. This script finds and optionally fixes:
//   - the old company number +971 50 392 0037 (any format) -> +971 56 595 8924
//   - emojis, typed or written as HTML codes (&#127881;, &#x1f389;, ...)
//
// Run from the backend folder on the server:
//   node scripts/clean-email-templates.mjs           # report only, shows each change, writes nothing
//   node scripts/clean-email-templates.mjs --fix     # backs up the table, then applies the changes
import 'dotenv/config';
import mysql from 'mysql2/promise';

const FIX = process.argv.includes('--fix');
const COLUMNS = ['subject', 'body', 'subject_ar', 'body_ar'];

// ── Phone ─────────────────────────────────────────────────────────────────
const SEP = '(?:[ .\\-]|&nbsp;)*';
const PHONE = [
  // +971 / 00971 / (+971) with optional (0), any separators; keep the input's style
  [new RegExp(`\\(?(?:\\+|&#43;|00)971\\)?${SEP}(?:\\(0\\)${SEP})?0?50${SEP}392${SEP}0037(?!\\d)`, 'g'),
    (m) => (m.includes('-') ? '+971-56-595-8924' : /[ .]|&nbsp;/.test(m) ? '+971 56 595 8924' : '+971565958924')],
  // bare digits, as in wa.me/971503920037 or tel links
  [/(?<!\d)971503920037(?!\d)/g, () => '971565958924'],
  // local or prefix-less forms: 050 392 0037, 971 50 392 0037, 50-392-0037
  [new RegExp(`(?<![\\d+])(?:971${SEP})?0?50${SEP}392${SEP}0037(?!\\d)`, 'g'), () => '+971 56 595 8924'],
];
const OLD_NUMBER_LEFT = /392\D{0,8}0037|3920037/;

// ── Emoji ─────────────────────────────────────────────────────────────────
// Pictographs, misc symbols, dingbats (not the dingbat arrows 2794-27BF),
// joiners and variation selectors. Arrows, bullets, dashes and &nbsp; stay.
const EMOJI_CHARS = '[\\u{1F000}-\\u{1FAFF}\\u{2600}-\\u{2793}\\u{2B00}-\\u{2BFF}\\u{2300}-\\u{23FF}\\u{FE0F}\\u{200D}\\u{20E3}]';
const ONE_EMOJI = new RegExp(`^${EMOJI_CHARS}$`, 'u');
const HAS_EMOJI = new RegExp(EMOJI_CHARS, 'u');
// Keycaps ("1️⃣") go as one unit so no lone digit is left behind. A group of
// emojis separated only by spaces ("🎉 ✅ ⭐") is removed as one run.
const EMOJI_UNIT = `(?:[0-9#*]\\u{FE0F}?\\u{20E3}|${EMOJI_CHARS})`;
const EMOJI_RUN = new RegExp(`( |&nbsp;)?${EMOJI_UNIT}(?:(?: |&nbsp;)*${EMOJI_UNIT})*((?: |&nbsp;)*)`, 'gu');

// Turn numeric HTML codes into the character only when it is an emoji, so
// decimal, hex and typed emojis are treated alike and other codes (&#8226;
// bullets, &#9679;, &#10140; arrows ...) are left exactly as written.
const decodeEmojiCodes = (s) => s.replace(/&#(?:[xX]([0-9A-Fa-f]{1,6})|([0-9]{1,7}));/g, (m, hex, dec) => {
  const cp = hex ? parseInt(hex, 16) : Number(dec);
  if (!(cp > 0 && cp <= 0x10FFFF)) return m;
  const ch = String.fromCodePoint(cp);
  return ONE_EMOJI.test(ch) ? ch : m;
});

function clean(text) {
  if (!text) return text;
  let out = text;
  for (const [re, to] of PHONE) out = out.replace(re, to);
  out = decodeEmojiCodes(out);
  return out.replace(EMOJI_RUN, (m, lead, trail, offset, whole) => {
    const before = whole[offset - 1] ?? '';
    const after = whole[offset + m.length] ?? '';
    // Keep one space when the emoji separated two words ("Hello👋 there" ->
    // "Hello there"), but none at a tag edge, after an opening bracket or
    // before punctuation ("Welcome! 🚀</h1>" -> "Welcome!</h1>", "Done ✅." -> "Done.").
    const keepSpace = (lead || trail) && before !== '' && /[^\s>(\[]/u.test(before) && after !== '' && /[^\s<.,!?;:)\]]/u.test(after);
    return keepSpace ? ' ' : '';
  });
}

// A short "before → after" window around each change, for the report.
function preview(oldText, newText) {
  const a = oldText, b = newText;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  let j = 0;
  while (j < a.length - i && j < b.length - i && a[a.length - 1 - j] === b[b.length - 1 - j]) j++;
  const ctx = 35;
  const cut = (s, start, end) => s.slice(Math.max(0, start - ctx), Math.min(s.length, end + ctx)).replace(/\s+/g, ' ');
  return `      before: …${cut(a, i, a.length - j)}…\n      after:  …${cut(b, i, b.length - j)}…`;
}

const db = await mysql.createConnection({
  host: process.env.DB_HOST || '127.0.0.1',
  port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME || 'traseallo_delivery',
  charset: 'utf8mb4',
});

try {
  const [cols] = await db.query('SHOW COLUMNS FROM sa_email_templates');
  const present = COLUMNS.filter((c) => cols.some((x) => x.Field === c));
  const [rows] = await db.query(`SELECT id, name, ${present.join(', ')} FROM sa_email_templates ORDER BY id`);

  const changes = [];
  const warnings = [];
  for (const row of rows) {
    const updates = {};
    for (const c of present) {
      if (!row[c]) continue;
      const fixed = clean(row[c]);
      if (fixed !== row[c]) updates[c] = fixed;
      if (OLD_NUMBER_LEFT.test(fixed.replace(/&nbsp;|&#\d+;/g, ' '))) {
        warnings.push(`#${row.id} ${row.name}: ${c} still contains the old number in a format this script doesn't handle — fix it by hand in Super Admin > Email Templates.`);
      }
    }
    if (Object.keys(updates).length) changes.push({ row, updates });
  }

  console.log(`${rows.length} templates checked, ${changes.length} need changes.`);
  for (const { row, updates } of changes) {
    console.log(`\n  #${row.id} ${row.name}`);
    for (const [c, fixed] of Object.entries(updates)) {
      const what = [/392\D{0,8}0037|3920037/.test(row[c]) && 'old phone', HAS_EMOJI.test(decodeEmojiCodes(row[c])) && 'emoji'].filter(Boolean).join(' + ');
      console.log(`    ${c} (${what})`);
      console.log(preview(row[c], fixed));
    }
  }
  for (const w of warnings) console.log(`\nWARNING ${w}`);

  if (!FIX) {
    console.log(changes.length ? '\nNothing was changed. Check the before/after lines, then re-run with --fix to apply.' : '\nNothing to change.');
  } else if (changes.length) {
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
    const backup = `sa_email_templates_bak_${stamp}`;
    await db.query(`CREATE TABLE ${backup} AS SELECT * FROM sa_email_templates`);
    console.log(`\nBackup saved as ${backup}.`);
    for (const { row, updates } of changes) {
      const keys = Object.keys(updates);
      await db.query(
        `UPDATE sa_email_templates SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`,
        [...keys.map((k) => updates[k]), row.id]
      );
      console.log(`  fixed #${row.id} ${row.name}`);
    }
  }
} finally {
  await db.end();
}
