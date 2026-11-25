#!/usr/bin/env node
/**
 * Create the WhatsApp merchant sign up template (UTILITY, en + ar, one value: the business name) on
 * Traseallo's own WhatsApp Business Account, then print its review status. Safe to run again:
 * languages that already exist are only reported.
 *
 * It tells a company that a merchant signed up through its link and confirmed their email (release
 * 1.8e, R24; docs/simplify-2026-11/RULES-1.8E.md D144). Run on the server from the backend folder
 * (reads its .env):
 *   node scripts/create-merchant-signup-template.mjs
 * Needs PLATFORM_WA_WABA_ID and PLATFORM_WA_TOKEN (see src/lib/platform-whatsapp.js). Nothing is sent
 * until PLATFORM_WA_SIGNUP_TEMPLATE is set too and the backend restarts.
 */
import 'dotenv/config';
import { ensureMerchantSignupTemplates } from '../src/lib/platform-whatsapp.js';

try {
  const results = await ensureMerchantSignupTemplates();
  for (const r of results) {
    const moved = r.category && r.category !== 'UTILITY' ? `, Meta filed it as ${r.category}` : '';
    console.log(`${r.language}: ${r.status}${moved}${r.id ? ` (id ${r.id})` : ''}`);
  }
  const name = results[0]?.name || 'traseallo_merchant_signup';
  console.log(`Once English and Arabic both show APPROVED (usually within minutes), set PLATFORM_WA_SIGNUP_TEMPLATE=${name} in .env, restart the backend and check that a test reaches your phone.`);
  process.exit(0);
} catch (err) {
  console.error('Could not create the template:', err.message);
  process.exit(1);
}
