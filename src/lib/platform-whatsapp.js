/**
 * Traseallo's own WhatsApp sender (WhatsApp Cloud API) for platform messages: the signup
 * verification code (lib/signup-code.js) and the merchant sign up alert to a company (release 1.8e).
 * Separate from lib/whatsapp.js, which sends from each tenant's own connected number.
 *
 * Number: +971 56 595 8924 (owner, 2026-10-25). Off until these are set in the backend .env:
 *   PLATFORM_WA_PHONE_NUMBER_ID  — the number's ID in WhatsApp Manager
 *   PLATFORM_WA_TOKEN            — a system-user token with whatsapp_business_messaging
 *   PLATFORM_WA_WABA_ID          — the WhatsApp Business Account, only for creating the template
 *   PLATFORM_WA_OTP_TEMPLATE     — optional, default traseallo_signup_code
 *   PLATFORM_WA_SIGNUP_TEMPLATE  : the merchant sign up alert's template; the alert stays off until it is set
 * The code goes out in that AUTHENTICATION template (en / ar), which has a copy-code button;
 * ensureSignupCodeTemplates() creates it (scripts/create-signup-code-template.mjs).
 * Sending never throws: the email carries the same code.
 */
import { toWhatsAppNumber } from './whatsapp.js';
import { COUNTRY_DEFAULTS } from './country-defaults.js';

const GRAPH_VERSION = process.env.META_GRAPH_VERSION || 'v25.0';
const CODE_MINUTES_DEFAULT = 15;

const templateName = () => process.env.PLATFORM_WA_OTP_TEMPLATE || 'traseallo_signup_code';

export function platformWhatsAppReady() {
  return !!(process.env.PLATFORM_WA_PHONE_NUMBER_ID && process.env.PLATFORM_WA_TOKEN);
}

async function graph(path, { method = 'GET', body } = {}) {
  const res = await fetch(`https://graph.facebook.com/${GRAPH_VERSION}/${path}`, {
    method,
    headers: { Authorization: `Bearer ${process.env.PLATFORM_WA_TOKEN}`, ...(body && { 'Content-Type': 'application/json' }) },
    ...(body && { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(8000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) {
    const err = new Error(data.error?.message || `WhatsApp API error ${res.status}`);
    err.code = data.error?.code;
    throw err;
  }
  return data;
}

/**
 * Send a signup code. `to` is the number as typed with its dial code (+971 50 123 4567);
 * `lang` picks the Arabic template for Arabic and Urdu visitors, English otherwise.
 * Resolves to { sent: true, id } or { sent: false, reason }.
 */
export async function sendSignupCode({ to, code, lang }) {
  if (!platformWhatsAppReady()) return { sent: false, reason: 'not_configured' };
  const number = toWhatsAppNumber(to, null);
  if (!number) return { sent: false, reason: 'bad_number' };
  const language = /^(ar|ur)/i.test(String(lang || '')) ? 'ar' : 'en';
  try {
    const data = await graph(`${process.env.PLATFORM_WA_PHONE_NUMBER_ID}/messages`, {
      method: 'POST',
      body: {
        messaging_product: 'whatsapp',
        to: number,
        type: 'template',
        template: {
          name: templateName(),
          language: { code: language },
          // Authentication templates take the code twice: in the body and in the copy-code button
          components: [
            { type: 'body', parameters: [{ type: 'text', text: code }] },
            { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: code }] },
          ],
        },
      },
    });
    return { sent: true, id: data.messages?.[0]?.id };
  } catch (err) {
    // 131026: not a WhatsApp number / can't receive; 132001: template missing or not approved
    console.error(`[Platform WhatsApp] Signup code not sent (${err.code || 'error'}):`, err.message);
    return { sent: false, reason: err.code === 131026 ? 'not_on_whatsapp' : 'send_failed' };
  }
}

/** Create the signup-code template in English and Arabic (skips languages that exist). */
export async function ensureSignupCodeTemplates({ codeMinutes = CODE_MINUTES_DEFAULT } = {}) {
  const waba = process.env.PLATFORM_WA_WABA_ID;
  if (!waba || !process.env.PLATFORM_WA_TOKEN) throw new Error('PLATFORM_WA_WABA_ID and PLATFORM_WA_TOKEN are required');
  const name = templateName();
  const existing = await graph(`${waba}/message_templates?name=${encodeURIComponent(name)}&fields=name,language,status`);
  const have = new Set((existing.data || []).filter((t) => t.name === name).map((t) => t.language));
  const results = [];
  for (const [language, buttonText] of [['en', 'Copy code'], ['ar', 'نسخ الرمز']]) {
    if (have.has(language)) {
      results.push({ language, status: (existing.data.find((t) => t.language === language) || {}).status || 'EXISTS' });
      continue;
    }
    // Meta writes the body itself for authentication templates ("{{1}} is your verification code…")
    const created = await graph(`${waba}/message_templates`, {
      method: 'POST',
      body: {
        name,
        language,
        category: 'AUTHENTICATION',
        components: [
          { type: 'BODY', add_security_recommendation: true },
          { type: 'FOOTER', code_expiration_minutes: codeMinutes },
          { type: 'BUTTONS', buttons: [{ type: 'OTP', otp_type: 'COPY_CODE', text: buttonText }] },
        ],
      },
    });
    results.push({ language, status: created.status || 'PENDING', id: created.id });
  }
  return results;
}

/* ── Merchant sign up alert to a company (release 1.8e, R24; decision D28) ──────────────────────
 * When a merchant signs up through a company's link and confirms their email, the company hears it on
 * WhatsApp from Traseallo's number (tenants.phone), in the UTILITY template traseallo_merchant_signup
 * (en / ar) with one value, the business name, never first or last in the text. A message the system
 * starts needs a template Meta approved, so this stays off until PLATFORM_WA_SIGNUP_TEMPLATE is set too:
 * the owner sets it once both languages show APPROVED (scripts/create-merchant-signup-template.mjs) and a
 * test reached his phone. Until then the M6 sheet says email and notice (lib/merchant-signup.js
 * signupsSummary). Sending never throws.
 */
const SIGNUP_ALERT_DEFAULT = 'traseallo_merchant_signup';
const signupTemplateName = () => String(process.env.PLATFORM_WA_SIGNUP_TEMPLATE || '').trim();

export const MERCHANT_SIGNUP_TEXT = {
  en: 'New merchant sign up: {{1}} signed up through your merchant link and waits for your OK. Open Merchants in your Traseallo dashboard to OK or decline them.',
  ar: 'تسجيل تاجر جديد: {{1}} سجّل من رابط التجار حقكم وينتظر موافقتكم. افتحوا صفحة التجار في لوحة Traseallo للموافقة أو الرفض.',
};

/** On only when the number, its token and the approved template's name are all set */
export function signupWhatsAppReady() {
  return platformWhatsAppReady() && !!signupTemplateName();
}

// Calling codes by the company's country as Settings saves it (the English name), its ISO code, or an
// older short form. An unknown country gives no code: a local number then isn't guessed into another country.
let dialByCountry = null;
function dialFor(country) {
  if (!dialByCountry) {
    dialByCountry = new Map();
    for (const [iso, c] of Object.entries(COUNTRY_DEFAULTS)) {
      dialByCountry.set(iso.toLowerCase(), c.dial);
      dialByCountry.set(c.name.toLowerCase(), c.dial);
    }
    for (const [short, iso] of [['uae', 'AE'], ['ksa', 'SA'], ['usa', 'US'], ['uk', 'GB']]) dialByCountry.set(short, COUNTRY_DEFAULTS[iso].dial);
  }
  return dialByCountry.get(String(country || '').trim().toLowerCase()) || null;
}

/** A company phone as WhatsApp digits: international numbers as they are, local ones with the company country's code */
export function companyWhatsAppNumber(phone, country) {
  return toWhatsAppNumber(phone, dialFor(country));
}

/**
 * Tell a company that a merchant signed up through its link and confirmed their email. `to` is the company
 * phone, `country` the company's country (for a local number), `lang` the company's language (the Arabic
 * template for ar and ur, English otherwise), `name` the business name. Resolves to 'sent',
 * 'not_configured', 'no_phone', 'not_on_whatsapp' or 'send_failed'.
 */
export async function sendMerchantSignupAlert({ to, lang, name, country = null } = {}) {
  try {
    if (!signupWhatsAppReady()) return 'not_configured';
    const number = companyWhatsAppNumber(to, country);
    if (!number) return 'no_phone';
    // A template value can't hold line breaks, tabs or long runs of spaces, and can't be empty
    const business = Array.from(String(name ?? '').replace(/\s+/g, ' ').trim()).slice(0, 60).join('') || '-';
    await graph(`${process.env.PLATFORM_WA_PHONE_NUMBER_ID}/messages`, {
      method: 'POST',
      body: {
        messaging_product: 'whatsapp',
        to: number,
        type: 'template',
        template: {
          name: signupTemplateName(),
          language: { code: /^(ar|ur)/i.test(String(lang || '')) ? 'ar' : 'en' },
          components: [{ type: 'body', parameters: [{ type: 'text', text: business }] }],
        },
      },
    });
    return 'sent';
  } catch (err) {
    // 131026: not a WhatsApp number / can't receive; 132001: template missing or not approved
    console.error(`[Platform WhatsApp] Merchant sign up alert not sent (${err.code || 'error'}):`, err.message);
    return err.code === 131026 ? 'not_on_whatsapp' : 'send_failed';
  }
}

/** Create the merchant sign up template in English and Arabic (skips languages that exist and reports them). */
export async function ensureMerchantSignupTemplates() {
  const waba = process.env.PLATFORM_WA_WABA_ID;
  if (!waba || !process.env.PLATFORM_WA_TOKEN) throw new Error('PLATFORM_WA_WABA_ID and PLATFORM_WA_TOKEN are required');
  const name = signupTemplateName() || SIGNUP_ALERT_DEFAULT;
  const existing = await graph(`${waba}/message_templates?name=${encodeURIComponent(name)}&fields=name,language,status,category`);
  const have = (existing.data || []).filter((t) => t.name === name);
  const results = [];
  for (const [language, example] of [['en', 'Mirdif Mobiles'], ['ar', 'مرديف موبايلز']]) {
    const found = have.find((t) => t.language === language);
    if (found) {
      results.push({ language, name, status: found.status || 'EXISTS', category: found.category || null });
      continue;
    }
    // UTILITY: it tells the company about its own account; Meta may still move it to another category
    const created = await graph(`${waba}/message_templates`, {
      method: 'POST',
      body: {
        name,
        language,
        category: 'UTILITY',
        components: [{ type: 'BODY', text: MERCHANT_SIGNUP_TEXT[language], example: { body_text: [[example]] } }],
      },
    });
    results.push({ language, name, status: created.status || 'PENDING', category: created.category || 'UTILITY', id: created.id });
  }
  return results;
}
