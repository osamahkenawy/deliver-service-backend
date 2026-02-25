import xss from 'xss';

/**
 * Sanitize a string value to strip HTML/XSS characters.
 * Returns the cleaned string, or null/undefined if input is falsy.
 */
export function sanitize(value) {
  if (value === null || value === undefined || value === '') return value;
  if (typeof value !== 'string') return value;
  return xss(value, {
    whiteList: {},       // allow zero HTML tags
    stripIgnoreTag: true,
    stripIgnoreTagBody: ['script'],
  }).trim();
}

/**
 * Sanitize only the text fields in an object whose keys match textFields list.
 */
export function sanitizeFields(obj, textFields) {
  const out = { ...obj };
  for (const key of textFields) {
    if (out[key] !== null && out[key] !== undefined) {
      out[key] = sanitize(out[key]);
    }
  }
  return out;
}

/**
 * Express middleware — sanitizes all string values in req.body recursively.
 * Apply to routes that accept user-supplied text.
 */
export function sanitizeBody(req, _res, next) {
  if (req.body && typeof req.body === 'object') {
    req.body = deepSanitize(req.body);
  }
  next();
}

function deepSanitize(obj) {
  if (Array.isArray(obj)) return obj.map(deepSanitize);
  if (obj && typeof obj === 'object') {
    const result = {};
    for (const [k, v] of Object.entries(obj)) {
      result[k] = deepSanitize(v);
    }
    return result;
  }
  if (typeof obj === 'string') {
    return xss(obj, {
      whiteList: {},
      stripIgnoreTag: true,
      stripIgnoreTagBody: ['script'],
    }).trim();
  }
  return obj;
}
