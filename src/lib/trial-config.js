/**
 * Free-trial length for every new signup — the one place it is set.
 *
 * The marketing site, the dashboard and the emails all say "free for one month"
 * (landing + dashboard locale files), so change that copy too if this changes.
 * Existing trials keep the length stored on their own subscription row
 * (subscriptions.trial_days / trial_end); this only applies to new trials.
 * History: 7 days until 2026-10-08, 3 days until 2026-11-19, then one month (owner).
 */
export const TRIAL_DAYS = 30;

/**
 * Orders a tenant can create per month while on the free trial (owner decision 2026-10-19).
 * Small on purpose: enough for a real test with live deliveries, and every paid plan is then a step up.
 * Applies to every trial at once, whatever the plans table says for 'trial'.
 */
export const TRIAL_MAX_ORDERS = 200;

const DAY_MS = 24 * 60 * 60 * 1000;

/** When a trial that starts at `start` ends. */
export const trialEndFrom = (start, days = TRIAL_DAYS) => new Date(start.getTime() + days * DAY_MS);
