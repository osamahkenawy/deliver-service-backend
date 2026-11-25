/**
 * Traseallo email kit: the shared parts of every email, from the approved design (Figma
 * RMbNWDCmzpG8aAZkVjf0zA, page Emails 289:5, kit components 289:15 to 289:49).
 *
 * Email safe HTML only: tables, inline styles, 600 px wide, one column, white card on a light grey
 * page; parts that sit side by side stack on phones. Navy and coral, Poppins (Helvetica and Arial
 * where an inbox has no Poppins), Cairo for Arabic, right to left for Arabic and Urdu.
 *
 * Two looks:
 *  - Traseallo's own emails (account, billing, support): the approved logo PNG (never rebuilt) and
 *    the Traseallo footer (Masdar City address, traseallo.com, support@, WhatsApp).
 *  - Emails a courier company sends (order updates, driver jobs, reports): the company's own logo
 *    and name at the top and a short "Sent by" footer. Traseallo stays out of sight.
 *
 * No database or config in here, so previews and tests can render any email on its own.
 * Copy style: no em or en dashes, no hyphenated words.
 */
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';

const ASSETS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../assets/email');

export const KIT = {
  navy: '#244066', navyDark: '#152748', coral: '#cf3f26', ink: '#0b1533', text: '#475569',
  muted: '#64748b', line: '#e2e8f0', page: '#f7f9fc', tint: '#f3f6fb', tintLine: '#dbe3ee',
  green: '#16a34a',
};

export const TRASEALLO = {
  support: 'support@traseallo.com',
  whatsapp: '+971 50 392 0037',
  whatsappUrl: 'https://wa.me/971503920037',
  site: 'https://traseallo.com',
  siteLabel: 'traseallo.com',
};

/** Inline pictures: Content-ID → file in assets/email. sendEmail attaches the ones an email uses. */
export const KIT_IMAGES = {
  'traseallo-logo': 'logo-color.png', // logo-full-color@3x.png from the dashboard, scaled to 288 x 96
  'traseallo-pin': 'pin.png',         // the pin from the approved logo (release email, Nov 2026)
};

/** Attachments for the kit pictures this HTML refers to and `existing` doesn't carry yet. */
export function kitAttachmentsFor(html, existing = []) {
  const out = [];
  if (!html) return out;
  for (const [cid, file] of Object.entries(KIT_IMAGES)) {
    if (!html.includes(`cid:${cid}`) || existing.some(a => a && a.cid === cid)) continue;
    const p = path.join(ASSETS, file);
    if (fs.existsSync(p)) out.push({ filename: file, path: p, cid, contentDisposition: 'inline' });
  }
  return out;
}

export const kitImagePath = (cid) => (KIT_IMAGES[cid] ? path.join(ASSETS, KIT_IMAGES[cid]) : null);

/* ── Languages ─────────────────────────────────────────────────────────── */

/** The dashboard's 12 languages, in the order the strings below use. */
export const KIT_LANGS = ['en', 'ar', 'es', 'fr', 'hi', 'ja', 'pt', 'sw', 'tl', 'tr', 'ur', 'zh'];
const RTL = new Set(['ar', 'ur']);

export function langInfo(lang) {
  const code = String(lang || 'en').toLowerCase().slice(0, 2);
  const l = KIT_LANGS.includes(code) ? code : 'en';
  const rtl = RTL.has(l);
  const font = l === 'ar' ? "'Cairo',Tahoma,Arial,sans-serif"
    : l === 'ur' ? "Tahoma,Arial,sans-serif"
      : "'Poppins',Helvetica,Arial,sans-serif";
  return {
    lang: l, rtl, dir: rtl ? 'rtl' : 'ltr', start: rtl ? 'right' : 'left', end: rtl ? 'left' : 'right', font,
    fontCss: l === 'ar' ? 'Cairo:wght@400;600;700' : l === 'ur' ? null : 'Poppins:wght@400;500;600;700',
    lh: rtl ? 1.15 : 1, // Arabic script needs taller lines
  };
}

/* Strings of the kit itself, one per language in KIT_LANGS order. */
const S = {
  reason: [
    'You are getting this email because you have a Traseallo account.',
    'تصلك هذه الرسالة لأن لديك حسابًا في Traseallo.',
    'Recibes este email porque tienes una cuenta en Traseallo.',
    'Vous recevez cet email car vous avez un compte Traseallo.',
    'आपको यह ईमेल इसलिए मिला है क्योंकि आपका Traseallo पर खाता है।',
    'Traseallo のアカウントをお持ちのため、このメールをお送りしています。',
    'Você recebe este email porque tem uma conta na Traseallo.',
    'Unapokea barua pepe hii kwa sababu una akaunti ya Traseallo.',
    'Natanggap mo ang email na ito dahil may account ka sa Traseallo.',
    'Bu iletiyi Traseallo hesabınız olduğu için alıyorsunuz.',
    'آپ کو یہ ای میل اس لیے ملی ہے کیونکہ آپ کا Traseallo پر اکاؤنٹ ہے۔',
    '您收到这封邮件，是因为您拥有 Traseallo 账户。',
  ],
  unsubscribe: [
    'Unsubscribe from product news',
    'إلغاء الاشتراك في أخبار المنتج',
    'Darme de baja de las novedades del producto',
    'Se désabonner des nouveautés produit',
    'प्रोडक्ट समाचार से सदस्यता हटाएँ',
    '製品ニュースの配信を停止',
    'Cancelar a inscrição nas novidades do produto',
    'Jiondoe kwenye habari za bidhaa',
    'Itigil ang balita tungkol sa produkto',
    'Ürün haberleri aboneliğinden çık',
    'پروڈکٹ کی خبروں سے ان سبسکرائب کریں',
    '退订产品新闻',
  ],
  whatsapp: ['WhatsApp', 'واتساب', 'WhatsApp', 'WhatsApp', 'WhatsApp', 'WhatsApp', 'WhatsApp', 'WhatsApp', 'WhatsApp', 'WhatsApp', 'واٹس ایپ', 'WhatsApp'],
  address: [
    'Traseallo, Masdar City, Abu Dhabi, UAE',
    'Traseallo، مدينة مصدر، أبوظبي، الإمارات',
  ],
  report_footer: [
    'Scheduled in Reports by {{company}}. Change or stop it there.',
    'جدولته {{company}} من صفحة التقارير. يمكنك تعديله أو إيقافه من هناك.',
    'Programado en Informes por {{company}}. Cámbialo o detenlo allí.',
    'Programmé dans Rapports par {{company}}. Vous pouvez le modifier ou l’arrêter depuis cette page.',
    '{{company}} ने इसे रिपोर्ट्स में शेड्यूल किया है। इसे वहीं बदलें या बंद करें।',
    '{{company}} がレポートで設定した定期配信です。変更や停止はレポートから行えます。',
    'Agendado em Relatórios por {{company}}. Altere ou pare o envio por lá.',
    'Imepangwa kwenye Ripoti na {{company}}. Ibadilishe au isimamishe huko.',
    'Itinakda ng {{company}} sa Reports. Doon ito mababago o mapapahinto.',
    '{{company}} tarafından Raporlar sayfasında planlandı. Oradan değiştirebilir veya durdurabilirsiniz.',
    '{{company}} نے اسے رپورٹس میں شیڈول کیا ہے۔ اسے وہیں سے بدلیں یا بند کریں۔',
    '由 {{company}} 在“报表”中设置。可在那里修改或停止。',
  ],
};

/** A kit string in `lang` (English when that language has none), with {{vars}} filled in. */
export function kitText(lang, key, vars = {}) {
  const list = S[key] || [];
  const i = KIT_LANGS.indexOf(langInfo(lang).lang);
  const s = list[i] || list[0] || '';
  return s.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, k) => (vars[k] == null ? '' : String(vars[k])));
}

/* ── Escaping ──────────────────────────────────────────────────────────── */

export const esc = (v) => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
/** Marks HTML written by our own code as safe to insert as it is. Everything else is escaped. */
export const raw = (html) => ({ __html: String(html ?? '') });
const isRaw = (v) => v && typeof v === 'object' && '__html' in v;
export const out = (v) => (isRaw(v) ? v.__html : esc(v));
const attr = (v) => esc(isRaw(v) ? v.__html : v);
/** Numbers, phones, codes and addresses that must read left to right inside Arabic or Urdu text. */
export const ltr = (v) => raw(`<span dir="ltr" style="unicode-bidi:embed;white-space:nowrap">${out(v)}</span>`);

/* ── Components ────────────────────────────────────────────────────────── */

/**
 * The kit in one language: every function returns an HTML string to put in the body of page().
 * Text arguments are escaped; pass raw('<b>…</b>') for HTML our own code wrote.
 */
export function emailKit(lang = 'en') {
  const L = langInfo(lang);
  const lh = (n) => Math.round(n * L.lh);
  const T = (size, weight, color, lineHeight, extra = '') =>
    `margin:0;font-family:${L.font};font-size:${size}px;font-weight:${weight};line-height:${lh(lineHeight)}px;color:${color};text-align:${L.start};${extra}`;
  const table = (inner, extra = '') =>
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" dir="${L.dir}" style="border-collapse:separate;${extra}">${inner}</table>`;

  const k = {
    L, T, esc, raw, out, ltr,
    t: (key, vars) => kitText(L.lang, key, vars),

    h1: (text) => `<h1 class="tr-h1" style="${T(22, 600, KIT.ink, 30, 'padding:0 0 12px')}">${out(text)}</h1>`,
    h2: (text) => `<h2 style="${T(15, 600, KIT.ink, 22, 'padding:8px 0 12px')}">${out(text)}</h2>`,
    p: (content, { size = 15, color = KIT.text, pad = 16 } = {}) =>
      `<p style="${T(size, 400, color, size >= 15 ? 24 : 20, `padding:0 0 ${pad}px`)}">${out(content)}</p>`,
    small: (content, { pad = 12, color = KIT.muted } = {}) => `<p style="${T(13, 400, color, 20, `padding:0 0 ${pad}px`)}">${out(content)}</p>`,
    spacer: (h = 16) => `<div style="height:${h}px;line-height:${h}px;font-size:0">&nbsp;</div>`,
    divider: () => `<div style="height:1px;background:${KIT.line};margin:8px 0 20px;font-size:0;line-height:0">&nbsp;</div>`,
    link: (text, url, color = KIT.navy) => raw(`<a href="${attr(url)}" target="_blank" style="color:${color};text-decoration:underline">${out(text)}</a>`),

    /** Email/Button: primary (coral, the one main action) or secondary (navy outline). */
    button({ text, url, variant = 'primary' }) {
      const primary = variant !== 'secondary';
      const bg = primary ? KIT.coral : '#ffffff';
      const border = primary ? KIT.coral : KIT.navy;
      const color = primary ? '#ffffff' : KIT.navyDark;
      return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="border-collapse:separate"><tr>
<td bgcolor="${bg}" style="background:${bg};border:1.5px solid ${border};border-radius:10px">
<a href="${attr(url)}" target="_blank" style="display:inline-block;padding:12px 22px;font-family:${L.font};font-size:15px;font-weight:600;line-height:20px;color:${color};text-decoration:none;border-radius:10px">${out(text)}</a>
</td></tr></table>`;
    },
    /** Buttons in one row (they stack on phones), with space above and below. */
    buttons(list, { top = 4, bottom = 20 } = {}) {
      const cells = list.filter(Boolean).map((b, i) => `<td class="tr-btn" valign="top" style="padding-${L.end}:12px;padding-bottom:0">${k.button(b)}</td>`).join('');
      return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" dir="${L.dir}" style="border-collapse:separate;margin:${top}px 0 ${bottom}px"><tr>${cells}</tr></table>`;
    },

    /** Email/Code: a one time code, in two groups of three, with how long it works. */
    code({ code, note }) {
      const c = String(code ?? '');
      const shown = /^\d{6}$/.test(c) ? `${c.slice(0, 3)}&nbsp;${c.slice(3)}` : esc(c);
      return table(`<tr><td align="center" bgcolor="${KIT.tint}" style="background:${KIT.tint};border:1px solid ${KIT.tintLine};border-radius:12px;padding:20px 16px">
<p dir="ltr" style="margin:0;font-family:'Poppins',Helvetica,Arial,sans-serif;font-size:34px;font-weight:600;line-height:42px;letter-spacing:8px;color:${KIT.navyDark};text-align:center">${shown}</p>
${note ? `<p style="margin:0;padding-top:4px;font-family:${L.font};font-size:12px;line-height:18px;color:${KIT.muted};text-align:center">${out(note)}</p>` : ''}
</td></tr>`, 'margin:4px 0 20px');
    },

    /** Email/Callout: info, warning, success or danger, with a bar on the start side. */
    callout(content, tone = 'info') {
      const c = {
        info: ['#eef4fd', '#2f6fd6', '#1e4f9c'],
        warning: ['#fff8eb', '#d97706', '#b45309'],
        success: ['#effaf3', '#16a34a', '#15803d'],
        danger: ['#fff1f2', '#e11d48', '#be123c'],
      }[tone] || ['#eef4fd', '#2f6fd6', '#1e4f9c'];
      return table(`<tr><td bgcolor="${c[0]}" style="background:${c[0]};border-radius:10px;padding:12px 16px">
${table(`<tr><td width="3" bgcolor="${c[1]}" style="width:3px;background:${c[1]};border-radius:2px;font-size:0;line-height:0">&nbsp;</td>
<td width="10" style="width:10px;font-size:0;line-height:0">&nbsp;</td>
<td valign="middle"><p style="${T(13, 400, c[2], 20)}">${out(content)}</p></td></tr>`)}
</td></tr>`, 'margin:0 0 20px');
    },

    /** Email/Detail row: label at the start, value at the end, a line under each. */
    details(rows, { top = 0, bottom = 20 } = {}) {
      const list = rows.filter(r => r && r[1] != null && r[1] !== '');
      if (!list.length) return '';
      return table(list.map(([label, value]) => `<tr>
<td valign="top" style="padding:11px 0;border-bottom:1px solid ${KIT.line}"><p style="${T(13, 400, KIT.muted, 20)}">${out(label)}</p></td>
<td valign="top" style="padding:11px 0;padding-${L.start}:16px;border-bottom:1px solid ${KIT.line}"><p style="${T(14, 500, KIT.ink, 20, `text-align:${L.end}`)}">${out(value)}</p></td>
</tr>`).join(''), `margin:${top}px 0 ${bottom}px`);
    },

    /** Numbered steps (welcome email): a navy circle, a title and a line of text. */
    steps(items) {
      return table(items.map(([title, text], i) => `<tr>
<td width="24" valign="top" style="width:24px;padding:0 0 14px"><div style="width:24px;height:24px;border-radius:12px;background:${KIT.navy};font-family:${L.font};font-size:12px;font-weight:600;line-height:24px;color:#ffffff;text-align:center">${i + 1}</div></td>
<td width="12" style="width:12px;font-size:0;line-height:0">&nbsp;</td>
<td valign="top" style="padding:2px 0 14px"><p style="${T(14, 600, KIT.ink, 20)}">${out(title)}</p>${text ? `<p style="${T(13, 400, KIT.text, 20, 'padding-top:2px')}">${out(text)}</p>` : ''}</td>
</tr>`).join(''), 'margin:0 0 8px');
    },

    /** Stat tiles, two to a row (one on phones): a label and a big number. */
    stats(tiles) {
      const list = tiles.filter(Boolean);
      const tile = (t, side) => `<td class="tr-col" width="50%" valign="top" style="width:50%;padding:0 0 12px;padding-${side}:6px">
${t ? table(`<tr><td bgcolor="${KIT.page}" style="background:${KIT.page};border:1px solid ${KIT.line};border-radius:10px;padding:12px 14px">
<p style="${T(12, 400, KIT.muted, 18)}">${out(t[0])}</p><p style="${T(20, 600, KIT.ink, 28, 'padding-top:2px')}">${out(t[1])}</p></td></tr>`) : '&nbsp;'}
</td>`;
      let rows = '';
      for (let i = 0; i < list.length; i += 2) rows += `<tr>${tile(list[i], L.end)}${tile(list[i + 1], L.start)}</tr>`;
      return table(rows, 'margin:4px 0 12px');
    },

    /** The amount box of a receipt. */
    amount(label, value) {
      return table(`<tr><td bgcolor="${KIT.tint}" style="background:${KIT.tint};border-radius:12px;padding:16px 18px">
<p style="${T(12, 400, KIT.muted, 18)}">${out(label)}</p><p style="${T(24, 600, KIT.ink, 32, 'padding-top:2px')}">${out(value)}</p>
</td></tr>`, 'margin:4px 0 16px');
    },

    /** A reply quoted with a navy bar (support reply). */
    quote(content, by) {
      return table(`<tr><td bgcolor="${KIT.tint}" style="background:${KIT.tint};border-${L.start}:3px solid ${KIT.navy};border-radius:10px;padding:14px 16px">
<p style="${T(14, 400, KIT.ink, 22)}">${out(content)}</p>${by ? `<p style="${T(12, 400, KIT.muted, 18, 'padding-top:8px')}">${out(by)}</p>` : ''}
</td></tr>`, 'margin:0 0 16px');
    },

    /** Order progress: steps before `current` green, `current` coral, the rest grey; all green when done. */
    progress(labels, current, { done = false } = {}) {
      const cells = labels.map((label, i) => {
        const color = done || i < current ? KIT.green : i === current ? KIT.coral : KIT.line;
        const now = !done && i === current;
        return `<td valign="top" width="${Math.floor(100 / labels.length)}%" style="padding-${L.end}:${i < labels.length - 1 ? 6 : 0}px">
<div style="height:4px;border-radius:2px;background:${color};font-size:0;line-height:0">&nbsp;</div>
<p style="${T(12, now ? 600 : 400, now ? KIT.ink : KIT.muted, 18, 'padding-top:6px')}">${out(label)}</p></td>`;
      }).join('');
      return table(`<tr>${cells}</tr>`, 'margin:4px 0 16px');
    },

    /** "Or copy this link" box under a button. */
    copyLink(url, label = 'Or copy this link') {
      return table(`<tr><td bgcolor="${KIT.page}" style="background:${KIT.page};border:1px solid ${KIT.line};border-radius:10px;padding:12px 16px">
<p style="${T(12, 400, KIT.muted, 18)}">${out(label)}</p>
<p dir="ltr" style="margin:0;padding-top:4px;font-family:'Courier New',monospace;font-size:12px;line-height:18px;color:${KIT.text};word-break:break-all;text-align:left">${esc(url)}</p>
</td></tr>`, 'margin:0 0 16px');
    },

    /* ── Header and footer ── */

    /** Email/Header, Traseallo: the approved colour logo. */
    headerTraseallo: () => `<img src="cid:traseallo-logo" width="126" height="42" alt="Traseallo" style="display:block;width:126px;height:42px;border:0;${L.rtl ? 'margin-left:auto' : ''}">`,

    /** Email/Header, Company: the company's logo (when it has one) and its name. */
    headerCompany({ name, logoUrl }) {
      const nameCell = `<p style="${T(logoUrl ? 15 : 17, 600, KIT.ink, 22)}">${esc(name || '')}</p>`;
      if (!logoUrl) return nameCell;
      return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" dir="${L.dir}"><tr>
<td valign="middle"><img src="${attr(logoUrl)}" height="36" alt="${esc(name || '')}" style="display:block;height:36px;width:auto;max-width:140px;border:0"></td>
<td width="12" style="width:12px;font-size:0;line-height:0">&nbsp;</td>
<td valign="middle">${nameCell}</td></tr></table>`;
    },

    /** Email/Footer, Traseallo: pin, address, links, why the email came (and unsubscribe for product news). */
    footerTraseallo({ reason, unsubscribeUrl } = {}) {
      const f = `margin:0;font-family:${L.font};font-size:12px;line-height:${lh(18)}px;text-align:center`;
      const a = `color:${KIT.navy};text-decoration:none`;
      const why = reason === null ? '' : out(reason ?? k.t('reason'));
      const unsub = unsubscribeUrl ? ` <a href="${attr(unsubscribeUrl)}" target="_blank" style="color:${KIT.muted};text-decoration:underline">${esc(k.t('unsubscribe'))}</a>` : '';
      return `<img src="cid:traseallo-pin" width="24" height="24" alt="" style="display:block;width:24px;height:24px;border:0;margin:0 auto">
<p style="${f};padding-top:8px;color:${KIT.muted}">${esc(k.t('address'))}</p>
<p style="${f};padding-top:4px;color:${KIT.navy}"><a href="${TRASEALLO.site}${L.lang === 'ar' ? '/ar' : ''}" target="_blank" style="${a}">${TRASEALLO.siteLabel}</a> &nbsp;&middot;&nbsp; <a href="mailto:${TRASEALLO.support}" style="${a}">${TRASEALLO.support}</a> &nbsp;&middot;&nbsp; <a href="${TRASEALLO.whatsappUrl}" target="_blank" style="${a}">${esc(k.t('whatsapp'))} ${ltr(TRASEALLO.whatsapp).__html}</a></p>
${why || unsub ? `<p style="${f};padding-top:4px;color:${KIT.muted}">${why}${unsub}</p>` : ''}`;
    },

    /** Email/Footer, Company: short lines only (who sent it, how to reach them). No Traseallo. */
    footerCompany(lines = []) {
      return lines.filter(Boolean).map((line, i) => `<p style="margin:0;${i ? 'padding-top:4px;' : ''}font-family:${L.font};font-size:12px;line-height:${lh(18)}px;color:${KIT.muted};text-align:center">${out(line)}</p>`).join('\n');
    },

    /** The whole email: page, card (header + body) and the footer under the card. */
    page({ title = '', preheader = '', header = '', body = '', footer = '' }) {
      const pre = preheader ? `<div class="tr-pre" style="display:none;font-size:1px;line-height:1px;max-height:0;max-width:0;opacity:0;overflow:hidden;mso-hide:all">${esc(preheader)}${'&#847;&zwnj;&nbsp;'.repeat(30)}</div>` : '';
      return `<!DOCTYPE html>
<html lang="${L.lang}" dir="${L.dir}" xmlns="http://www.w3.org/1999/xhtml">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="x-apple-disable-message-reformatting">
<meta name="color-scheme" content="light">
<meta name="supported-color-schemes" content="light">
<title>${esc(title)}</title>
${L.fontCss ? `<link href="https://fonts.googleapis.com/css2?family=${L.fontCss}&display=swap" rel="stylesheet">` : ''}
<style>
  body { margin:0; padding:0; background:${KIT.page}; -webkit-text-size-adjust:100%; -ms-text-size-adjust:100%; }
  table { border-collapse:collapse; mso-table-lspace:0; mso-table-rspace:0; }
  img { border:0; outline:none; text-decoration:none; -ms-interpolation-mode:bicubic; }
  a { color:${KIT.navy}; }
  .tr-body p { margin:0 0 14px; }
  .tr-body h2, .tr-body h3 { margin:16px 0 10px; color:${KIT.ink}; font-size:16px; line-height:22px; font-weight:600; }
  .tr-body ul, .tr-body ol { margin:0 0 14px; padding-${L.start}:20px; }
  .tr-body td { font-family:${L.font}; }
  @media only screen and (max-width:620px) {
    .tr-wrap { width:100% !important; }
    .tr-px { padding-left:22px !important; padding-right:22px !important; }
    .tr-col { display:block !important; width:100% !important; padding-left:0 !important; padding-right:0 !important; }
    .tr-gap { display:none !important; }
    .tr-btn { display:block !important; padding-bottom:10px !important; }
    .tr-h1 { font-size:20px !important; line-height:28px !important; }
  }
</style>
</head>
<body style="margin:0;padding:0;background:${KIT.page}">
${pre}
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${KIT.page}" style="background:${KIT.page}" dir="${L.dir}">
  <tr><td align="center" style="padding:28px 12px">
    <table role="presentation" class="tr-wrap" width="600" cellpadding="0" cellspacing="0" border="0" style="width:600px;max-width:600px" dir="${L.dir}">
      <tr><td bgcolor="#ffffff" style="background:#ffffff;border:1px solid ${KIT.line};border-radius:16px">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" dir="${L.dir}">
          <tr><td class="tr-px" align="${L.start}" style="padding:32px 40px 0;text-align:${L.start}">${header}</td></tr>
          <tr><td class="tr-px" style="padding:24px 40px 20px;text-align:${L.start}">
${body}
          </td></tr>
        </table>
      </td></tr>
      <tr><td class="tr-px" align="center" style="padding:24px 40px 8px">
${footer}
      </td></tr>
    </table>
  </td></tr>
</table>
</body>
</html>`;
    },
  };
  return k;
}

/* ── Plain text part ───────────────────────────────────────────────────── */

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", apos: "'", nbsp: ' ', middot: '·', zwnj: '', rarr: '→', bull: '•', copy: '©', hellip: '…' };

/** The plain text copy of an HTML email: no head, styles or preheader; links written out. */
export function htmlToText(html) {
  if (!html) return '';
  let s = String(html)
    .replace(/<head[\s\S]*?<\/head>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<div class="tr-pre"[\s\S]*?<\/div>/gi, '')
    .replace(/<img[^>]*>/gi, '');
  // Links: "text (url)", unless the text is the address itself
  s = s.replace(/<a\s[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, (m, href, inner) => {
    const text = inner.replace(/<[^>]+>/g, '').trim();
    const url = href.replace(/&amp;/g, '&');
    if (!url || url.startsWith('cid:')) return text;
    const bare = url.replace(/^mailto:/, '');
    return !text || text === bare || text === url ? bare : `${text} (${bare})`;
  });
  s = s
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|h[1-6]|div|tr|li|table)>/gi, '\n')
    .replace(/<\/td>/gi, '  ')
    .replace(/<li[^>]*>/gi, '* ')
    .replace(/<[^>]+>/g, '')
    .replace(/&(#\d+|#x[0-9a-f]+|\w+);/gi, (m, e) => {
      if (e[0] === '#') {
        const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        return n === 847 ? '' : String.fromCodePoint(n);
      }
      return ENTITIES[e.toLowerCase()] ?? m;
    });
  return s.split('\n').map(l => l.replace(/[ \t ]+/g, ' ').trim()).join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
}
