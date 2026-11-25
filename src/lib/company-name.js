/**
 * company-name.js: when two company names are the same company (owner, Nov 17 2026: "we have a serious issue how one
 * company registered twice?" after "Sourdough & Crumb" and "Sourdough and crumb" both signed up, same person, two emails,
 * 6 minutes apart; the signup check compared exact names only).
 *
 * companyNameKey folds a name to what is left when the small differences people type are gone: lower case, "&" and the
 * Arabic "و" read as "and", accents dropped, everything that is not a letter or a digit dropped. Two names with the same
 * key are the same company to the signup. "Sourdough & Crumb" and "sourdough and crumb" both become "sourdoughandcrumb".
 * Words are NOT touched beyond that: "Sourdough Crumb LLC" stays apart from "Sourdough Crumb" on purpose, a company's
 * legal suffix is part of its name.
 */
export function companyNameKey(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/(^|\s)و(\s)/g, '$1 and $2')
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .replace(/[^\p{L}\p{N}]+/gu, '');
}

/** The tenant whose name is the same company as `name`, or null. ownTenantId: the caller's own (unclaimed) tenant. */
export async function findCompanyByName(query, name, ownTenantId = 0) {
  const key = companyNameKey(name);
  if (!key) return null;
  // Every company on the platform (hundreds, not millions): compared in code, since the key is not a column
  const rows = await query('SELECT id, name FROM tenants WHERE id <> ?', [ownTenantId || 0]);
  return rows.find((t) => companyNameKey(t.name) === key) || null;
}
