#!/usr/bin/env node
/**
 * Create the WhatsApp signup-code template (AUTHENTICATION, en + ar, copy-code button) on
 * Traseallo's own WhatsApp Business Account, then print its review status. Safe to re-run:
 * languages that already exist are only reported.
 *
 * Run on the server from the backend folder (reads its .env):
 *   node scripts/create-signup-code-template.mjs
 * Needs PLATFORM_WA_WABA_ID and PLATFORM_WA_TOKEN (see src/lib/platform-whatsapp.js).
 */
import 'dotenv/config';
import { ensureSignupCodeTemplates } from '../src/lib/platform-whatsapp.js';
import { SIGNUP_CODE_MINUTES } from '../src/lib/signup-code.js';

try {
  const results = await ensureSignupCodeTemplates({ codeMinutes: SIGNUP_CODE_MINUTES });
  for (const r of results) console.log(`${r.language}: ${r.status}${r.id ? ` (id ${r.id})` : ''}`);
  console.log('Codes are sent once a language shows APPROVED (usually within minutes).');
  process.exit(0);
} catch (err) {
  console.error('Could not create the template:', err.message);
  process.exit(1);
}
