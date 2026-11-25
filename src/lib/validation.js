/**
 * Shared server-side validation helpers (password policy, phone, zone payload).
 * The frontend mirrors the password + phone rules — keep both in sync.
 */
import { readPolygonPoints, polygonAreaM2, polygonCentroid, polygonSelfIntersects, distanceMeters } from './geo.js';

/* ── Password policy ──────────────────────────────────────────────
 * Min 8 chars, at least one letter and one number, not a common password.
 * Letters/digits are matched with Unicode classes so e.g. Arabic letters count.
 */
export const PASSWORD_MIN_LENGTH = 8;
// Lower-case, compared case-insensitively. Same list as the frontend's src/lib/validation.js.
export const COMMON_PASSWORDS = [
  'password', 'password1', 'password12', 'password123', 'password1234', 'passw0rd', 'p@ssw0rd', 'pass1234',
  '12345678', '123456789', '1234567890', '87654321', '11111111', '00000000',
  'qwerty12', 'qwerty123', 'qwerty1234', 'qwe12345', 'asdf1234', '1q2w3e4r', '1qaz2wsx', 'zaq12wsx',
  'abc12345', 'abcd1234', 'abc123456', 'a1234567', 'aa123456', 'test1234', 'admin123', 'admin1234',
  'welcome1', 'welcome123', 'letmein1', 'iloveyou1', 'changeme1', 'trustno1', 'monkey123', 'dragon123',
  'football1', 'baseball1', 'sunshine1', 'princess1', 'master123',
];

export function validatePassword(password) {
  if (typeof password !== 'string' || password.length === 0) {
    return { ok: false, message: 'Password is required' };
  }
  if (password.length < PASSWORD_MIN_LENGTH) {
    return { ok: false, message: `Password must be at least ${PASSWORD_MIN_LENGTH} characters` };
  }
  if (!/\p{L}/u.test(password) || !/\p{Nd}/u.test(password)) {
    return { ok: false, message: 'Password must contain at least one letter and one number' };
  }
  if (COMMON_PASSWORDS.includes(password.toLowerCase())) {
    return { ok: false, message: 'This password is too common. Please choose a stronger password' };
  }
  return { ok: true };
}

/* ── Phone ────────────────────────────────────────────────────────
 * 7–15 digits after stripping everything that isn't a digit (E.164 max is 15).
 * Returns the original trimmed value so callers keep storing what the user typed.
 */
export function validatePhoneDigits(phone, { required = true } = {}) {
  const raw = typeof phone === 'string' ? phone.trim() : (typeof phone === 'number' ? String(phone) : '');
  if (!raw) {
    return required ? { ok: false, message: 'Phone number is required' } : { ok: true, value: null };
  }
  const digits = raw.replace(/\D/g, '');
  if (digits.length < 7 || digits.length > 15) {
    return { ok: false, message: 'Phone number must contain 7 to 15 digits' };
  }
  return { ok: true, value: raw, digits };
}

/* ── Phone numbers by country ─────────────────────────────────────
 * With a country code (+… or 00…): the national number's length for the markets the product
 * serves, so a UAE mobile needs its 9 digits ("+971 123" was accepted as a recipient mobile).
 * A leading 0 typed after the code is forgiven. Without a code: 7 to 15 digits. null = fine.
 */
const NATIONAL_LENGTH = {
  971: [8, 9], 966: [8, 9], 965: [8, 8], 974: [8, 8], 973: [8, 8], 968: [8, 8], 964: [8, 10],
  962: [8, 9], 961: [7, 8], 20: [9, 10], 27: [9, 9], 44: [9, 10], 91: [10, 10], 92: [9, 10], 1: [10, 10],
};
export function phoneProblem(phone) {
  const raw = String(phone ?? '').trim();
  const digits = raw.replace(/\D/g, '');
  if (!raw.startsWith('+') && !raw.startsWith('00')) {
    return digits.length >= 7 && digits.length <= 15 ? null : 'Phone number must contain 7 to 15 digits';
  }
  const intl = raw.startsWith('00') ? digits.slice(2) : digits;
  const code = [3, 2, 1].map(n => intl.slice(0, n)).find(c => NATIONAL_LENGTH[c]);
  if (!code) return intl.length >= 8 && intl.length <= 15 ? null : 'Phone number must contain 8 to 15 digits with its country code';
  let national = intl.slice(code.length);
  if (national.length > 1 && national.startsWith('0')) national = national.slice(1);
  const [min, max] = NATIONAL_LENGTH[code];
  if (national.length < min || national.length > max) {
    return `Phone number has ${national.length} digits after +${code}; numbers there have ${min === max ? min : `${min} to ${max}`}`;
  }
  // A 9 digit UAE number is a mobile, which starts with 5
  if (code === '971' && national.length === 9 && !national.startsWith('5')) return 'A UAE mobile number starts with 5 after +971';
  return null;
}

/* ── One-time link tokens ─────────────────────────────────────────
 * Reset / invite / email-verification tokens are crypto.randomBytes(32) hex. Check the
 * shape before the SQL lookup: a JSON object here would be expanded by the query layer
 * into `col` = value (always-true match), and the driver app's 6-digit OTPs share the
 * users.password_reset_token column, so they must never be accepted as a link token.
 */
export function isLinkToken(token) {
  return typeof token === 'string' && /^[a-f0-9]{64}$/.test(token);
}

/* ── Zone payload ─────────────────────────────────────────────────
 * Normalises POST/PUT /api/zones bodies into DB-ready values, or returns a 400 message.
 * Two shapes (pick with `shape`/`type`: 'circle' | 'polygon', else inferred from `polygon`):
 *  - circle:  center_lat, center_lng, radius (metres; `radius_km` accepted as an alternative)
 *  - polygon: polygon = [[lat, lng], ...] (>= 3 points; {lat, lng} objects also accepted).
 *             Stored as [[lat, lng], ...] JSON (what lib/zone-detect.js reads). The center
 *             defaults to the polygon centroid and radius becomes the circumscribing radius,
 *             so anything that still reasons in circles gets a sensible approximation.
 * emirate is free text (any country's region) and falls back to city.
 */
const ZONE_MAX_RADIUS_M = 500000; // 500 km
const ZONE_POLYGON_MAX_POINTS = 500;
const ZONE_POLYGON_MAX_SPAN_DEG = 10;   // ~1,100 km north-south
const ZONE_POLYGON_MIN_AREA_M2 = 100;   // 10 m x 10 m

/** Validate a submitted polygon. Returns { ok, points } or { ok:false, message }. */
export function validateZonePolygon(raw) {
  const fail = (message) => ({ ok: false, message });
  const pts = readPolygonPoints(raw);
  if (!pts) return fail('Polygon must be a list of [lat, lng] points');
  if (pts.length > ZONE_POLYGON_MAX_POINTS + 1) return fail(`A polygon zone can have at most ${ZONE_POLYGON_MAX_POINTS} points`);
  for (let i = 0; i < pts.length; i++) {
    const [lat, lng] = pts[i];
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
      return fail(`Polygon point ${i + 1} has invalid coordinates`);
    }
  }
  // Round to ~1 cm, drop repeated consecutive points and the closing point if the ring is closed.
  const r7 = (v) => Math.round(v * 1e7) / 1e7;
  const ring = [];
  for (const [lat, lng] of pts) {
    const p = [r7(lat), r7(lng)];
    const prev = ring[ring.length - 1];
    if (!prev || prev[0] !== p[0] || prev[1] !== p[1]) ring.push(p);
  }
  if (ring.length > 1 && ring[0][0] === ring[ring.length - 1][0] && ring[0][1] === ring[ring.length - 1][1]) ring.pop();
  if (ring.length < 3) return fail('A polygon zone needs at least 3 different points');
  if (ring.length > ZONE_POLYGON_MAX_POINTS) return fail(`A polygon zone can have at most ${ZONE_POLYGON_MAX_POINTS} points`);
  const lats = ring.map(p => p[0]), lngs = ring.map(p => p[1]);
  if (Math.max(...lats) - Math.min(...lats) > ZONE_POLYGON_MAX_SPAN_DEG
      || Math.max(...lngs) - Math.min(...lngs) > ZONE_POLYGON_MAX_SPAN_DEG) {
    return fail('Polygon is too large. Draw a smaller zone.');
  }
  if (polygonSelfIntersects(ring)) return fail('Polygon edges must not cross each other');
  if (polygonAreaM2(ring) < ZONE_POLYGON_MIN_AREA_M2) return fail('Polygon area is too small. Draw a larger zone.');
  return { ok: true, points: ring };
}
const toNum = (v) => {
  if (v === undefined || v === null) return null;
  if (typeof v === 'number') return v;
  if (typeof v === 'string') return v.trim() === '' ? null : Number(v.trim());
  return NaN;
};
const toText = (v) => (typeof v === 'string' && v.trim() ? v.trim() : (typeof v === 'number' ? String(v) : null));

export function validateZonePayload(body = {}, { requireCenter = true } = {}) {
  const fail = (message) => ({ ok: false, message });

  const name = toText(body.name);
  if (!name) return fail('Zone name is required');
  if (name.length > 255) return fail('Zone name must be 255 characters or less');

  const city = toText(body.city);
  if (city && city.length > 255) return fail('City must be 255 characters or less');
  const emirate = toText(body.emirate) || city || null;
  if (emirate && emirate.length > 100) return fail('Region must be 100 characters or less');

  // Shape: explicit shape/type wins, otherwise a non-empty polygon means polygon.
  const shapeIn = [body.shape, body.type].find(v => typeof v === 'string' && v.trim());
  const shapeKey = shapeIn ? shapeIn.trim().toLowerCase() : null;
  if (shapeKey && shapeKey !== 'circle' && shapeKey !== 'polygon') return fail('Zone shape must be circle or polygon');
  const hasPolygon = body.polygon !== undefined && body.polygon !== null && body.polygon !== ''
    && !(Array.isArray(body.polygon) && body.polygon.length === 0);
  const shape = shapeKey || (hasPolygon ? 'polygon' : 'circle');
  let polygonPoints = null;
  if (shape === 'polygon') {
    if (!hasPolygon) return fail('Draw at least 3 points for a polygon zone');
    const pv = validateZonePolygon(body.polygon);
    if (!pv.ok) return fail(pv.message);
    polygonPoints = pv.points;
  }

  let lat = toNum(body.center_lat);
  let lng = toNum(body.center_lng);
  if (lat === null || lng === null) {
    if (polygonPoints && lat === lng) {
      [lat, lng] = polygonCentroid(polygonPoints).map(v => Math.round(v * 1e7) / 1e7);
    } else if (requireCenter || lat !== lng) {
      return fail('Zone center coordinates are required. Set a location on the map.');
    }
  } else if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    return fail('Invalid coordinates. Latitude must be -90 to 90, longitude -180 to 180.');
  }

  let radius;
  if (polygonPoints) {
    // Circumscribing radius around the center, so circle-based fallbacks still cover the polygon.
    radius = Math.max(1, Math.ceil(Math.max(...polygonPoints.map(([pl, pg]) => distanceMeters(lat, lng, pl, pg)))));
    if (radius > ZONE_MAX_RADIUS_M) return fail('Polygon is too large. Keep the zone within 500 km.');
  } else {
    radius = toNum(body.radius);
    if (radius === null && body.radius_km !== undefined) {
      const km = toNum(body.radius_km);
      radius = km === null ? null : km * 1000;
    }
    if (radius === null) radius = 5000;
    if (!Number.isFinite(radius) || radius <= 0) return fail('Radius must be a positive number (metres)');
    if (radius > ZONE_MAX_RADIUS_M) return fail('Radius cannot exceed 500 km');
  }

  const money = (key, label, { max = 1000000, nullable = false, integer = false } = {}) => {
    const n = toNum(body[key]);
    if (n === null) return { value: nullable ? null : 0 };
    if (!Number.isFinite(n) || n < 0) return { error: `${label} must be a number of 0 or more` };
    if (n > max) return { error: `${label} cannot exceed ${max}` };
    return { value: integer ? Math.round(n) : n };
  };
  const base = money('base_delivery_fee', 'Base delivery fee');
  if (base.error) return fail(base.error);
  const extra = money('extra_km_fee', 'Extra per-km fee');
  if (extra.error) return fail(extra.error);
  const weight = money('max_weight_kg', 'Max weight', { max: 999999, nullable: true });
  if (weight.error) return fail(weight.error);
  const minutes = money('estimated_minutes', 'Estimated minutes', { max: 100000, nullable: true, integer: true });
  if (minutes.error) return fail(minutes.error);

  let color = '#3B82F6';
  if (body.color !== undefined && body.color !== null && body.color !== '') {
    if (typeof body.color !== 'string' || !/^#[0-9a-fA-F]{3,8}$/.test(body.color.trim())) {
      return fail('Color must be a hex value like #3B82F6');
    }
    color = body.color.trim();
  }

  const notes = toText(body.notes);
  const isActive = !(body.is_active === false || body.is_active === 0 || body.is_active === '0' || body.is_active === 'false');

  return {
    ok: true,
    value: {
      name, emirate, city,
      base_delivery_fee: base.value, extra_km_fee: extra.value,
      max_weight_kg: weight.value, estimated_minutes: minutes.value,
      shape,
      polygon: polygonPoints ? JSON.stringify(polygonPoints) : null,
      radius, center_lat: lat, center_lng: lng,
      color, notes, is_active: isActive,
    },
  };
}
