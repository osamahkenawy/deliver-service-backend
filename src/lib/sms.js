import twilio from 'twilio';

const SID   = process.env.TWILIO_SID;
const TOKEN = process.env.TWILIO_TOKEN;
const FROM  = process.env.TWILIO_FROM;   // e.g. +12125551234 or whatsapp:+14155238886

let client = null;
function getClient() {
  if (!client && SID && TOKEN) client = twilio(SID, TOKEN);
  return client;
}

/** True when the SMS sender is set up on this server (Twilio keys and a sender number). */
export function smsConfigured() {
  return !!(SID && TOKEN && FROM);
}

/**
 * Send an SMS (or WhatsApp) message.
 * @param {string} to    - recipient phone in E.164 format e.g. +971501234567
 * @param {string} body  - message text
 * @returns {{ success: boolean, sid?: string, error?: string }}
 */
export async function sendSMS(to, body) {
  if (!SID || !TOKEN || !FROM) {
    console.warn('[SMS] Twilio env vars not configured – skipping send');
    return { success: false, error: 'SMS not configured' };
  }
  if (!to) return { success: false, error: 'No recipient phone' };

  // Normalize: ensure E.164, default UAE country code if needed
  let phone = to.replace(/\s+/g, '');
  if (!phone.startsWith('+')) phone = '+971' + phone.replace(/^0/, '');

  try {
    const msg = await getClient().messages.create({ from: FROM, to: phone, body });
    return { success: true, sid: msg.sid };
  } catch (err) {
    console.error('[SMS] Twilio error:', err.message);
    return { success: false, error: err.message };
  }
}

/**
 * Interpolate template placeholders: {name}, {order_number}, etc.
 */
export function interpolate(template, vars = {}) {
  return template.replace(/\{(\w+)\}/g, (_, k) => vars[k] ?? '');
}
