/**
 * The platform's emails, built with the email kit to the approved design (Figma
 * RMbNWDCmzpG8aAZkVjf0zA, page Emails 289:5):
 *  - Account (290:9): sign up code, welcome, password reset, team invite.
 *  - Billing (291:51): trial ending, payment failed, receipt (and plan change).
 *  - Operations and support (291:148): order update to the customer, new delivery to the driver,
 *    the scheduled report (all three under the courier company's own logo and name), ticket reply.
 * Plus renderLayout(), the layout behind buildEmailTemplate() for every other email.
 *
 * Pure functions: no database, no config. Each builder returns { subject, preheader, html }
 * (buildOrderStatusEmail returns the HTML only, as it always did).
 * Copy style: no em or en dashes, no hyphenated words. Facts checked in docs/emails-2026-11/NOTES.md.
 */
import { emailKit, raw, esc, ltr, KIT, TRASEALLO, langInfo, kitText } from './email-kit.js';
import { supportText } from './support-ticket-strings.js';
import { TRIAL_DAYS } from './trial-config.js';

/* ── Helpers ───────────────────────────────────────────────────────────── */

function parts(d, tz) {
  const date = d instanceof Date ? d : new Date(d);
  if (Number.isNaN(date.getTime())) return null;
  let timeZone = tz || 'UTC';
  try { new Intl.DateTimeFormat('en-GB', { timeZone }); } catch { timeZone = 'UTC'; }
  const p = {};
  for (const x of new Intl.DateTimeFormat('en-GB', { timeZone, weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }).formatToParts(date)) p[x.type] = x.value;
  return p;
}
/** "Friday 13 November" */
export const dayMonth = (d, tz) => { const p = parts(d, tz); return p ? `${p.weekday} ${p.day} ${p.month}` : ''; };
/** "13 November" */
export const dateLong = (d, tz) => { const p = parts(d, tz); return p ? `${p.day} ${p.month}` : ''; };
/** "Fri 13 Nov 2026" */
export const dateShort = (d, tz) => { const p = parts(d, tz); return p ? `${p.weekday.slice(0, 3)} ${p.day} ${p.month.slice(0, 3)} ${p.year}` : ''; };
/** "10 Nov 2026" */
export const dateMedium = (d, tz) => { const p = parts(d, tz); return p ? `${p.day} ${p.month.slice(0, 3)} ${p.year}` : ''; };
/** "Friday" */
export const weekday = (d, tz) => parts(d, tz)?.weekday || '';

/** "USD 60.00", "AED 11,848.87" */
export const money = (currency, amount) =>
  `${String(currency || '').toUpperCase()} ${Number(amount || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`.trim();
const count = (n, one, many) => `${Number(n || 0).toLocaleString('en-US')} ${Number(n) === 1 ? one : many}`;
const firstName = (name) => String(name || '').trim().split(/\s+/)[0] || '';
const host = (url) => { try { return new URL(url).host; } catch { return url; } };
const cycleWord = (c) => (c === 'yearly' ? 'yearly' : 'monthly');
const article = (word) => (/^[aeiou]/i.test(String(word || '')) ? 'an' : 'a');

/** A company's branding as the templates want it: name, its own logo (or none), phone. */
const company = (b = {}) => ({
  name: b.name || '',
  logoUrl: b.ownLogoUrl !== undefined ? b.ownLogoUrl : (b.isSystem ? null : (b.logoUrl || null)),
  phone: b.phone || '',
});

/* ── Layout for every other email (buildEmailTemplate) ─────────────────── */

/** 'traseallo' or 'company': explicit opts.brand, else the branding object, else the old isSystem flag. */
export function resolveBrand(opts = {}) {
  if (opts.brand === 'company' || opts.brand === 'traseallo') return opts.brand;
  const b = opts.branding || {};
  if (b.kind === 'company' || b.kind === 'traseallo') return b.kind;
  if (opts.isSystem === false || b.isSystem === false) return 'company';
  return 'traseallo';
}

const ARROWS = /(&#8594;|&rarr;|→)(&nbsp;|\s)*/g;
const BUTTON_LINK = /<a\s([^>]*?)style="([^"]*display:\s*inline-block[^"]*background:[^"]*)"([^>]*)>([\s\S]*?)<\/a>/gi;

/** Older bodies style their own buttons (blue, red, orange): they become the kit's coral button. */
function restyleButtons(html, k) {
  return String(html || '').replace(BUTTON_LINK, (m, pre, style, post, text) => {
    const href = /href="([^"]*)"/i.exec(`${pre} ${post}`)?.[1];
    if (!href) return m;
    return k.buttons([{ text: raw(text.replace(ARROWS, '').trim()), url: href.replace(/&amp;/g, '&') }], { top: 8, bottom: 16 });
  });
}

/**
 * The page every buildEmailTemplate() email gets. Options (all optional):
 *  branding, brand ('traseallo' | 'company'), lang, title, subtitle, bodyHtml (or body), ctaText,
 *  ctaUrl, copyLink, expiryNote, preheader, footerName, logoUrl, isSystem,
 *  footerLines (company emails), reason / unsubscribeUrl (Traseallo emails), legacy.
 */
export function renderLayout(opts = {}) {
  const b = opts.branding || {};
  const k = emailKit(opts.lang);
  const brand = resolveBrand(opts);
  let title = opts.title ?? '';
  let bodyHtml = String(opts.bodyHtml ?? opts.body ?? '');
  // Older two argument calls put the heading in the body: it becomes the title
  if (opts.legacy && !title) {
    const m = /^\s*<h[12][^>]*>([\s\S]*?)<\/h[12]>/i.exec(bodyHtml);
    if (m) { title = raw(m[1].trim()); bodyHtml = bodyHtml.slice(m[0].length); }
  }
  bodyHtml = restyleButtons(bodyHtml, k);

  const name = opts.footerName || b.name || (opts.logoAlt && opts.logoAlt !== 'Traseallo' ? opts.logoAlt : '') || '';
  let logo = company(b).logoUrl;
  if (opts.logoUrl && !String(opts.logoUrl).startsWith('cid:traseallo') && opts.isSystem === false) logo = opts.logoUrl;
  if (logo && String(logo).startsWith('cid:traseallo')) logo = null;

  const header = brand === 'company' ? k.headerCompany({ name, logoUrl: logo }) : k.headerTraseallo();
  const footer = brand === 'company'
    ? k.footerCompany(opts.footerLines || (name ? [`Sent by ${name}.`] : []))
    : k.footerTraseallo({ reason: opts.reason, unsubscribeUrl: opts.unsubscribeUrl });
  const titleText = typeof title === 'object' && title ? title.__html.replace(/<[^>]+>/g, '') : String(title || '');

  const body = [
    title ? k.h1(title) : '',
    opts.subtitle ? k.small(opts.subtitle, { pad: 14 }) : '',
    bodyHtml.trim() ? `<div class="tr-body" style="font-family:${k.L.font};font-size:15px;line-height:${Math.round(24 * k.L.lh)}px;color:${KIT.text};text-align:${k.L.start}">${bodyHtml}</div>` : '',
    opts.ctaText && opts.ctaUrl ? k.buttons([{ text: opts.ctaText, url: opts.ctaUrl }], { top: 8 }) : '',
    opts.copyLink ? k.copyLink(opts.copyLink) : '',
    opts.expiryNote ? k.small(`This link works for ${String(opts.expiryNote).replace(/<[^>]+>/g, '')}.`) : '',
  ].filter(Boolean).join('\n');

  return k.page({ title: opts.pageTitle || titleText, preheader: opts.preheader, header, body, footer });
}

/* ── Account emails (290:9) ─────────────────────────────────────────────── */

/** Step 2 of the sign up: the code alone, since the account doesn't exist yet. */
export function signupCodeEmail({ email, code, minutes = 15, signupUrl }) {
  const k = emailKit('en');
  const subject = `Your Traseallo code is ${code}`;
  const preheader = `Type it on the sign up page. It works for ${minutes} minutes.`;
  const body = [
    k.h1('Confirm your email'),
    k.p(`Type this code on the Traseallo sign up page to confirm ${email}.`),
    k.code({ code, note: `Works for ${minutes} minutes` }),
    signupUrl ? k.small(raw(`Closed the page? ${k.link('Open sign up again', signupUrl).__html} and enter the same address.`)) : '',
    k.small('Did not ask for this? Ignore this email. No account is made without the code.', { pad: 0 }),
  ].join('\n');
  return { subject, preheader, html: k.page({ title: subject, preheader, header: k.headerTraseallo(), body, footer: k.footerTraseallo() }) };
}

/** An old form sign up that was never finished: back to the new sign up, which takes it over. */
export function signupRestartEmail({ signupUrl }) {
  const k = emailKit('en');
  const subject = 'Finish setting up your Traseallo account';
  const preheader = 'Sign up again with this address and choose your password.';
  const body = [
    k.h1('Finish your sign up'),
    k.p('This address was used to start a Traseallo sign up that was never finished. To finish it, sign up with this address and choose your password. It takes a minute, and your free trial starts then.'),
    k.buttons([{ text: 'Finish signing up', url: signupUrl }]),
    k.small('If this was not you, ignore this email.', { pad: 0 }),
  ].join('\n');
  return { subject, preheader, html: k.page({ title: subject, preheader, header: k.headerTraseallo(), body, footer: k.footerTraseallo() }) };
}

/** Sent instead of a code when the address typed on the sign up page already has an account. */
export function signupAccountExistsEmail({ loginUrl, forgotUrl }) {
  const k = emailKit('en');
  const subject = 'You already have a Traseallo account';
  const preheader = 'There is no code to enter: just sign in.';
  const body = [
    k.h1('You already have an account'),
    k.p('Someone tried to start a new trial with this address, and it is already linked to a Traseallo account. There is no code to enter: just sign in.'),
    k.buttons([{ text: 'Sign in', url: loginUrl }]),
    k.small(raw(`Forgot your password? ${k.link('Reset it here', forgotUrl).__html}.`)),
    k.small('If this was not you, ignore this email.', { pad: 0 }),
  ].join('\n');
  return { subject, preheader, html: k.page({ title: subject, preheader, header: k.headerTraseallo(), body, footer: k.footerTraseallo() }) };
}

/** Older accounts still waiting for their address to be confirmed: a link that works for 24 hours. */
export function verifyEmailLinkEmail({ adminName, companyName, url, expiry = '24 hours' }) {
  const k = emailKit('en');
  const subject = 'Verify your email for Traseallo';
  const preheader = `One click and ${companyName || 'your account'} is ready. The link works for ${expiry}.`;
  const first = firstName(adminName);
  const body = [
    k.h1('Verify your email'),
    k.p(`${first ? `Hi ${first}, ` : ''}verify this address to start using ${companyName || 'Traseallo'}.`),
    k.buttons([{ text: 'Verify my email', url }]),
    k.copyLink(url),
    k.small(`The link works for ${expiry}.`, { pad: 16 }),
    k.callout('Did not sign up for Traseallo? Ignore this email.', 'info'),
  ].join('\n');
  return { subject, preheader, html: k.page({ title: subject, preheader, header: k.headerTraseallo(), body, footer: k.footerTraseallo() }) };
}

/** Welcome: the trial has started (sent once the address is proved). */
export function welcomeEmail({ adminName, companyName, email, trialDays = TRIAL_DAYS, trialEnd, dispatchUrl, timeZone }) {
  const k = emailKit('en');
  const subject = `Welcome to Traseallo, your ${trialDays} day trial has started`;
  const preheader = `${companyName} is ready. Three things to do first.`;
  const first = firstName(adminName);
  const body = [
    k.h1(first ? `Welcome, ${first}` : 'Welcome to Traseallo'),
    k.p(`${companyName} is ready to dispatch. Your free trial runs until ${dayMonth(trialEnd, timeZone)}.`),
    k.h2('Three things to do first'),
    k.steps([
      ['Add a driver', 'They sign in on the Traseallo driver app with the login you create.'],
      ['Create an order', 'Press New order in Dispatch. A phone number you used before fills in the customer.'],
      ['Assign it and follow it', 'Pick a driver and watch the order move on the map.'],
    ]),
    k.buttons([{ text: 'Open Dispatch', url: dispatchUrl }]),
    k.details([
      ['Company', companyName],
      ['Sign in email', email],
      ['Trial ends', dateShort(trialEnd, timeZone)],
    ], { bottom: 8 }),
  ].join('\n');
  return { subject, preheader, html: k.page({ title: subject, preheader, header: k.headerTraseallo(), body, footer: k.footerTraseallo() }) };
}

/** Dashboard password reset: a link (it works for 1 hour). */
export function passwordResetLinkEmail({ email, url, expiry = '1 hour' }) {
  const k = emailKit('en');
  const subject = 'Reset your Traseallo password';
  const preheader = `Use the button to set a new password. The link works for ${expiry}.`;
  const body = [
    k.h1('Reset your password'),
    k.p(email ? `Use this button to set a new password for ${email}.` : 'Use this button to set a new password.'),
    k.buttons([{ text: 'Set a new password', url }]),
    k.copyLink(url),
    k.small(`The link works for ${expiry}.`, { pad: 16 }),
    k.callout('Did not ask for a new password? Ignore this email. Your password stays the same.', 'warning'),
  ].join('\n');
  return { subject, preheader, html: k.page({ title: subject, preheader, header: k.headerTraseallo(), body, footer: k.footerTraseallo() }) };
}

/** Driver app password reset: a code, under the driver's company. The code stays out of the subject. */
export function passwordResetCodeEmail({ name, code, minutes = 15, branding }) {
  const k = emailKit('en');
  const c = company(branding);
  const subject = 'Your password reset code';
  const preheader = `Use it in the driver app to set a new password. It works for ${minutes} minutes.`;
  const body = [
    k.h1('Reset your password'),
    k.p(name ? `Hi ${name}, use this code in the driver app to set a new password.` : 'Use this code in the driver app to set a new password.'),
    k.code({ code, note: `Works for ${minutes} minutes` }),
    k.callout('Did not ask for a new password? Ignore this email. Your password stays the same.', 'warning'),
  ].join('\n');
  return {
    subject, preheader,
    html: k.page({ title: subject, preheader, header: k.headerCompany(c), body, footer: k.footerCompany([c.name ? `Sent by ${c.name} to its drivers.` : '']) }),
  };
}

/**
 * Team invite (Settings › Team). The admin sets the first password, so it is in the email; the
 * dashboard has no change password screen for team members, so they use Forgot password.
 */
export function teamInviteEmail({ inviterName, companyName, fullName, username, password, roleName, loginUrl, forgotUrl }) {
  const k = emailKit('en');
  const subject = inviterName ? `${inviterName} added you to ${companyName} on Traseallo` : `You are on the ${companyName} team on Traseallo`;
  const preheader = 'Your sign in details are inside.';
  const role = roleName || 'Team member';
  const who = inviterName || 'Your admin';
  const body = [
    k.h1(`You are on the ${companyName} team`),
    k.p(`${fullName ? `Hi ${firstName(fullName)}, ` : ''}${who} added you as ${article(role)} ${role}. Sign in with the details below.`),
    k.details([
      ['Sign in at', host(loginUrl)],
      ['Username', ltr(username)],
      password ? ['Password', raw(`<span dir="ltr" style="font-family:'Courier New',monospace;font-weight:600;font-size:15px">${esc(password)}</span>`)] : null,
      ['Role', role],
    ]),
    k.buttons([{ text: 'Sign in', url: loginUrl }], { top: 0 }),
    k.callout(forgotUrl
      ? raw(`To choose your own password, use ${k.link('Forgot password', forgotUrl, '#1e4f9c').__html} on the sign in page.`)
      : 'To choose your own password, use Forgot password on the sign in page.', 'info'),
  ].join('\n');
  return { subject, preheader, html: k.page({ title: subject, preheader, header: k.headerTraseallo(), body, footer: k.footerTraseallo() }) };
}

/* ── Billing emails (291:51) ────────────────────────────────────────────── */

/** Trial ending: what they did so far, and the way to keep going. */
export function trialEndingEmail({ companyName, trialEnd, daysLeft, orders = 0, delivered = 0, ordersLimit, drivers, plansUrl, timeZone }) {
  const k = emailKit('en');
  const subject = daysLeft <= 1 ? 'Your Traseallo trial ends tomorrow' : `Your Traseallo trial ends in ${daysLeft} days`;
  const preheader = `Pick a plan to keep ${companyName} running.`;
  const when = dayMonth(trialEnd, timeZone);
  const intro = orders > 0
    ? `${companyName} made ${count(orders, 'order', 'orders')} and delivered ${Number(delivered || 0).toLocaleString('en-US')} of them since you started. Pick a plan before ${when} to keep everything running.`
    : `Pick a plan before ${when} to keep ${companyName} running.`;
  const body = [
    k.h1(`Your trial ends on ${weekday(trialEnd, timeZone)}`),
    k.p(intro),
    k.details([
      ['Trial orders used', ordersLimit ? `${Number(orders || 0).toLocaleString('en-US')} of ${Number(ordersLimit).toLocaleString('en-US')}` : Number(orders || 0).toLocaleString('en-US')],
      drivers != null ? ['Drivers', String(drivers)] : null,
      ['Trial ends', dateShort(trialEnd, timeZone)],
    ]),
    k.buttons([
      { text: 'Choose a plan', url: plansUrl },
      { text: 'Ask us on WhatsApp', url: TRASEALLO.whatsappUrl, variant: 'secondary' },
    ], { top: 0, bottom: 8 }),
  ].join('\n');
  return { subject, preheader, html: k.page({ title: subject, preheader, header: k.headerTraseallo(), body, footer: k.footerTraseallo() }) };
}

/** Payment failed (the daily reminder while the subscription is past due). */
export function paymentFailedEmail({ companyName, planName, billingCycle, amount, currency, triedOn, deadline, updateUrl }) {
  const k = emailKit('en');
  const subject = 'Action needed: your Traseallo payment did not go through';
  const by = dateLong(deadline);
  const preheader = by ? `Update your card by ${by} to keep your account active.` : 'Update your card to keep your account active.';
  const tried = triedOn ? `We tried to take your payment on ${dateLong(triedOn)} and it did not go through.` : 'Your last payment did not go through.';
  const body = [
    k.h1('We could not take your payment'),
    k.callout(`${tried} ${by ? `Update your card by ${by} to keep ${companyName} active.` : `Update your card to keep ${companyName} active.`}`, 'danger'),
    k.details([
      planName ? ['Plan', `${planName}, ${cycleWord(billingCycle)}`] : null,
      amount ? ['Amount', money(currency, amount)] : null,
    ]),
    k.buttons([{ text: 'Update payment', url: updateUrl }], { top: 0, bottom: 16 }),
    k.small('Your orders, drivers and data stay as they are while you sort this out.', { pad: 0 }),
  ].join('\n');
  return { subject, preheader, html: k.page({ title: subject, preheader, header: k.headerTraseallo(), body, footer: k.footerTraseallo() }) };
}

/** Receipt for a payment (renewals, the first payment of a plan). */
export function receiptEmail({ amount, currency, invoiceNumber, paidAt = new Date(), planName, billingCycle, invoiceUrl, nextPayment, planNote }) {
  const k = emailKit('en');
  const total = money(currency, amount);
  const subject = `Receipt for your Traseallo payment, invoice ${invoiceNumber}`;
  const preheader = `${total} paid on ${dateLong(paidAt)}. Thanks for staying with us.`;
  const body = [
    k.h1('Thanks, your payment is in'),
    k.amount('Paid', total),
    k.details([
      ['Invoice', ltr(invoiceNumber)],
      ['Date', dateMedium(paidAt)],
      planName ? ['Plan', `${planName}, ${cycleWord(billingCycle)}`] : null,
      nextPayment ? ['Next payment', dateMedium(nextPayment)] : null,
    ]),
    planNote ? k.callout(planNote, 'success') : '',
    invoiceUrl ? k.buttons([{ text: 'Download the invoice', url: invoiceUrl, variant: 'secondary' }], { top: 0, bottom: 8 }) : '',
  ].join('\n');
  return { subject, preheader, html: k.page({ title: subject, preheader, header: k.headerTraseallo(), body, footer: k.footerTraseallo() }) };
}

/**
 * The launch offer ends (pricing v2, 2026-11-10): sent 7, 3 and 1 days before the first renewal at the
 * regular price. Amounts are monthly; yearly is 10 × the offer price (lib/billing-config.js).
 */
export function offerEndingEmail({ companyName, planName, offerPrice, regularPrice, yearlyPrice, currency, renewsOn, daysLeft, manageUrl }) {
  const k = emailKit('en');
  const subject = daysLeft <= 1 ? 'Your Traseallo launch offer ends tomorrow' : `Your Traseallo launch offer ends in ${daysLeft} days`;
  const when = dateLong(renewsOn);
  const preheader = `From ${when}, ${planName} is ${money(currency, regularPrice)} a month.`;
  const body = [
    k.h1(`Your launch offer ends on ${when}`),
    k.p(`Thanks for running ${companyName} on Traseallo. Your first 3 months were at the launch offer price. From ${when}, ${planName} renews at its regular price.`),
    k.details([
      ['Plan', `${planName}, monthly`],
      ['Launch offer price', `${money(currency, offerPrice)} a month`],
      [`From ${dateMedium(renewsOn)}`, `${money(currency, regularPrice)} a month`],
    ]),
    yearlyPrice ? k.p(`Prefer to pay yearly? A full year of ${planName} is ${money(currency, yearlyPrice)}. Reply to this email before ${when} and we will switch you.`) : '',
    k.buttons([
      { text: 'Manage your plan', url: manageUrl },
      { text: 'Ask us on WhatsApp', url: TRASEALLO.whatsappUrl, variant: 'secondary' },
    ], { top: 0, bottom: 8 }),
    k.small('Nothing else changes: your orders, drivers and settings stay as they are.', { pad: 0 }),
  ].join('\n');
  return { subject, preheader, html: k.page({ title: subject, preheader, header: k.headerTraseallo(), body, footer: k.footerTraseallo() }) };
}

/** A plan change in place: Stripe charges only the difference for the rest of the period. */
export function planChangeEmail({ fromPlan, toPlan, billingCycle, newPrice, currency, invoiceNumber, changedAt = new Date(), isUpgrade, planNote }) {
  const k = emailKit('en');
  const subject = `Your Traseallo plan is now ${toPlan}`;
  const preheader = 'You paid only the difference for the days left in this billing period.';
  const per = billingCycle === 'yearly' ? 'year' : 'month';
  const body = [
    k.h1(isUpgrade ? `You moved up to ${toPlan}` : `Your plan is now ${toPlan}`),
    k.p(`Your plan changed from ${fromPlan} to ${toPlan}. Stripe charged only the difference for the days left in this billing period. From the next one you pay ${money(currency, newPrice)} a ${per}.`),
    k.details([
      ['Invoice', ltr(invoiceNumber)],
      ['Date', dateMedium(changedAt)],
      ['Plan', `${toPlan}, ${cycleWord(billingCycle)}`],
    ]),
    planNote ? k.callout(planNote, 'success') : '',
    k.small('Stripe also sends a receipt to your billing email.', { pad: 0 }),
  ].join('\n');
  return { subject, preheader, html: k.page({ title: subject, preheader, header: k.headerTraseallo(), body, footer: k.footerTraseallo() }) };
}

/* ── Operations emails (291:148), under the courier company's own name ── */

const ORDER_STEPS = ['Received', 'Picked up', 'On the way', 'Delivered'];
const STATUS = {
  pending:           { step: 0, title: 'We have your order' },
  confirmed:         { step: 0, title: 'Your order is confirmed' },
  assigned:          { step: 0, title: 'A driver has your order' },
  accepted:          { step: 0, title: 'A driver has your order' },
  pickup_assigned:   { step: 0, title: 'A driver is on the way to pick up your order' },
  picked_up:         { step: 1, title: 'Your order is picked up' },
  in_transit:        { step: 2, title: 'Your order is on its way' },
  delivery_assigned: { step: 2, title: 'Your order is on its way' },
  out_for_delivery:  { step: 2, title: 'Your order is out for delivery' },
  delivered:         { step: 3, title: 'Your order is delivered', done: true },
  failed:            { title: 'We could not deliver your order', tone: 'warning' },
  returned:          { title: 'Your order went back to the sender', tone: 'info' },
  cancelled:         { title: 'Your order is cancelled', tone: 'info' },
};

/** The subject of an order update to the customer. */
export function orderEmailSubject(status, { orderNumber, merchant } = {}) {
  const from = merchant ? `Your order from ${merchant}` : `Your order ${orderNumber}`;
  return {
    pending: `${from} is with us`,
    confirmed: `${from} is confirmed`,
    assigned: `${from} has a driver`,
    accepted: `${from} has a driver`,
    pickup_assigned: `${from} has a driver`,
    picked_up: `${from} is picked up`,
    in_transit: `${from} is on its way`,
    delivery_assigned: `${from} is on its way`,
    out_for_delivery: `${from} is out for delivery`,
    delivered: `${from} is delivered`,
    failed: `We could not deliver ${merchant ? `your order from ${merchant}` : `your order ${orderNumber}`}`,
    returned: `${from} went back to the sender`,
    cancelled: `${from} is cancelled`,
  }[status] || `${from}: ${status}`;
}

/**
 * Order update email (customer, or the merchant with audience 'merchant'). Same arguments as
 * before; merchantName, audience and clientName are new and optional.
 */
export function buildOrderStatusEmail({ order = {}, status, trackingUrl, branding = {}, currency = 'AED', merchantName, audience = 'customer', clientName, note = null }) {
  const k = emailKit('en');
  const c = company(branding);
  const s = STATUS[status] || { step: 0, title: `Your order is ${String(status || '').replace(/_/g, ' ')}` };
  const merchant = merchantName || '';
  const fromMerchant = merchant ? ` from ${merchant}` : '';
  const driver = order.driver_name && order.driver_name !== 'your driver' ? order.driver_name : '';
  const hi = audience === 'merchant'
    ? (clientName ? `Hi ${clientName}, ` : '')
    : (order.recipient_name ? `Hi ${order.recipient_name}, ` : '');
  const ref = audience === 'merchant' ? `order ${order.order_number}${order.recipient_name ? ` for ${order.recipient_name}` : ''}` : `your order${fromMerchant}`;
  const lines = {
    pending: `${hi}${c.name || 'we'} ${c.name ? 'has' : 'have'} ${ref} and will bring it soon.`,
    confirmed: `${hi}${ref} is confirmed. We will tell you when it is on its way.`,
    assigned: driver ? `${hi}${driver} will bring ${ref}.` : `${hi}a driver will bring ${ref}.`,
    accepted: driver ? `${hi}${driver} will bring ${ref}.` : `${hi}a driver will bring ${ref}.`,
    pickup_assigned: `${hi}a driver is on the way to pick up ${ref}.`,
    picked_up: `${hi}${ref} is picked up and on its way to ${audience === 'merchant' ? 'the customer' : 'you'} soon.`,
    in_transit: `${hi}${ref} is on its way.`,
    delivery_assigned: driver ? `${hi}${driver} will bring ${ref}.` : `${hi}${ref} is on its way.`,
    out_for_delivery: driver ? `${hi}${driver} is bringing ${ref} today.` : `${hi}${ref} is out for delivery today.`,
    delivered: `${hi}${ref} was delivered. Thank you.`,
    failed: `${hi}${c.name || 'We'} could not deliver ${ref} this time.${c.phone ? ` Call ${c.name || 'us'} to arrange a new delivery.` : ''}`,
    returned: `${hi}${ref} went back to the sender.`,
    cancelled: `${hi}${ref} is cancelled.`,
  };
  let intro = lines[status] || `${hi}${ref} is now ${String(status || '').replace(/_/g, ' ')}.`;
  intro = intro.charAt(0).toUpperCase() + intro.slice(1);
  const cod = order.payment_method === 'cod' && parseFloat(order.cod_amount) > 0 ? money(currency, order.cod_amount) : '';
  // Area or city only: recipient_emirate defaults to 'Dubai' even for companies outside the UAE
  const address = [order.recipient_address, order.recipient_area || order.recipient_city].filter(Boolean).join(', ');
  const body = [
    k.h1(s.title),
    k.p(intro),
    s.tone ? (order.failure_reason && status === 'failed' ? k.callout(`Reason: ${order.failure_reason}`, 'warning') : '') : k.progress(ORDER_STEPS, s.step, { done: !!s.done }),
    // A line for the merchant, such as "That was the last of its 2 tries, so it is coming back to you" (release 1.8d-c)
    note ? k.callout(note, 'warning') : '',
    k.details([
      ['Order', ltr(order.order_number)],
      address ? ['Deliver to', address] : null,
      cod && !['delivered', 'cancelled', 'returned'].includes(status) ? [audience === 'merchant' ? 'Cash to collect' : 'Cash to pay', cod] : null,
      cod && status === 'delivered' ? ['Cash paid', cod] : null,
      driver && !['delivered', 'failed', 'returned', 'cancelled'].includes(status) ? ['Driver', order.driver_phone ? raw(`${esc(driver)}, ${ltr(order.driver_phone).__html}`) : driver] : null,
    ]),
    trackingUrl ? k.buttons([{ text: 'Track your order', url: trackingUrl }], { top: 0, bottom: 8 }) : '',
  ].join('\n');
  const footer = k.footerCompany([
    c.name ? (audience === 'merchant' ? `Sent by ${c.name} about your order.` : `Sent by ${c.name} for your order${fromMerchant}.`) : '',
    c.name && c.phone ? raw(`Questions? Call ${esc(c.name)} on ${ltr(c.phone).__html}.`) : '',
  ]);
  return k.page({ title: s.title, preheader: intro, header: k.headerCompany(c), body, footer });
}

/** New delivery for a driver. */
export function driverNewDeliveryEmail({ driverName, branding, order = {}, pickup, dropoff, currency = 'AED', appUrl }) {
  const k = emailKit('en');
  const c = company(branding);
  const cod = order.cod_amount && parseFloat(order.cod_amount) > 0 ? money(currency, order.cod_amount) : '';
  const subject = `New delivery: ${order.order_number}`;
  const preheader = [pickup ? `Pick up at ${pickup}.` : '', cod ? `Collect ${cod}.` : ''].filter(Boolean).join(' ') || `${c.name || 'Your company'} gave you a new order.`;
  const body = [
    k.h1('New delivery for you'),
    k.p(`${driverName ? `Hi ${firstName(driverName)}, ` : ''}${c.name || 'Your company'} gave you a new order. It is in your driver app now.`),
    k.details([
      ['Order', ltr(order.order_number)],
      pickup ? ['Pick up', pickup] : null,
      dropoff ? ['Drop off', dropoff] : null,
      cod ? ['Cash to collect', cod] : null,
      // The note for the driver; never order.notes, the team's own note
      order.special_instructions ? ['Note for the driver', order.special_instructions] : null,
    ]),
    appUrl ? k.buttons([{ text: 'See my deliveries', url: appUrl }], { top: 0, bottom: 8 }) : '',
  ].join('\n');
  return {
    subject, preheader,
    html: k.page({ title: subject, preheader, header: k.headerCompany(c), body, footer: k.footerCompany([c.name ? `Sent by ${c.name} to its drivers.` : '']) }),
  };
}

/**
 * The scheduled report email. Labels come from the dashboard's language (Reports page), so the
 * caller passes them in; the kit adds the footer line in the same language.
 *  tiles: [[label, value], …]  sections: [{ title, rows: [[label, value], …] }]
 *  drivers: { title, rows: [[name, value], …] }
 */
export function reportEmail({ lang = 'en', branding, title, range, tiles = [], sections = [], drivers, note, openLabel = 'Open Reports', openUrl, preheader }) {
  const k = emailKit(lang);
  const c = company(branding);
  const body = [
    k.h1(title),
    range ? k.small(range, { pad: 14 }) : '',
    tiles.length ? k.stats(tiles) : '',
    ...sections.map(s => `${s.title ? k.h2(s.title) : ''}${k.details(s.rows, { bottom: 12 })}`),
    drivers?.rows?.length ? `${k.h2(drivers.title)}${k.details(drivers.rows, { bottom: 12 })}` : '',
    note ? k.small(note, { pad: 16 }) : '',
    openUrl ? k.buttons([{ text: openLabel, url: openUrl }], { top: 4, bottom: 8 }) : '',
  ].join('\n');
  return k.page({
    title, preheader: preheader || range, header: k.headerCompany(c), body,
    footer: k.footerCompany([c.name ? kitText(lang, 'report_footer', { company: c.name }) : '']),
  });
}

/* ── Support ─────────────────────────────────────────────────────────────── */

/**
 * Ticket emails to the company users, in the ticket's language: received, replied (support's reply,
 * maybe resolved with it) or resolved. Traseallo's own email.
 */
export function ticketCustomerEmail({ lang = 'en', kind, number, subject, name, message = '', fileCount = 0, resolvedToo = false, url }) {
  const L = (key, vars) => supportText(lang, key, vars);
  const k = emailKit(lang);
  const title = { received: L('received_title'), replied: L('replied_title'), resolved: L('resolved_title') }[kind] || L('ticket');
  const nl2br = (s) => raw(esc(s).replace(/\r?\n/g, '<br>'));
  const firstLine = String(message || '').split(/\r?\n/).find(l => l.trim()) || '';
  const parts = [k.h1(title), name ? k.p(L('hi', { name })) : ''];
  if (kind === 'received') parts.push(k.p(L('received_body', { number })));
  if (kind === 'replied') {
    parts.push(k.p(L('replied_intro', { number }), { pad: 10 }));
    parts.push(k.quote(nl2br(message), L('team')));
    if (fileCount) parts.push(k.small(L('files', { count: fileCount })));
    if (resolvedToo) parts.push(k.p(L('resolved_also')));
  }
  if (kind === 'resolved') parts.push(k.p(L('resolved_body', { number })));
  parts.push(k.details([[L('ticket'), ltr(number)], [L('subject_label'), subject]]));
  parts.push(k.buttons([{ text: L('view'), url }], { top: 0, bottom: kind === 'replied' ? 12 : 8 }));
  if (kind === 'replied') parts.push(k.small(L('reply_hint'), { pad: 0 }));
  const preheader = kind === 'replied' && firstLine ? firstLine.slice(0, 140) : title;
  return {
    subject: `[${L('ticket')} ${number}] ${subject}`,
    preheader,
    html: k.page({ title, preheader, header: k.headerTraseallo(), body: parts.join('\n'), footer: k.footerTraseallo() }),
  };
}

/** New ticket, customer reply or reopened ticket, to the support inbox (English, internal). */
export function ticketInboxEmail({ heading, number, subject, rows = [], message = '', files = [], url }) {
  const k = emailKit('en');
  const body = [
    k.small(`${heading} · ${number}`, { pad: 6, color: KIT.coral }),
    k.h1(subject),
    k.details(rows),
    message ? k.quote(raw(esc(message).replace(/\r?\n/g, '<br>'))) : '',
    files.length ? k.small(`Files: ${files.join(', ')}`) : '',
    k.buttons([{ text: 'Open in the super admin panel', url }], { top: 4, bottom: 12 }),
    k.small('Reply in the super admin panel so the answer is saved on the ticket and the customer is notified. Replying to this email writes to the customer directly and is not saved on the ticket.', { pad: 0 }),
  ].join('\n');
  return k.page({ title: subject, preheader: `${heading} ${number}`, header: k.headerTraseallo(), body, footer: k.footerTraseallo({ reason: `Sent to the support inbox for ticket ${number}.` }) });
}

export { langInfo };
