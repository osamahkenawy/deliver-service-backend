/**
 * ═══════════════════════════════════════════════════════════════════
 *  Traseallo — Free Trial Signup Flow — End-to-End Test Suite
 * ═══════════════════════════════════════════════════════════════════
 *
 *  Tests all 4 public endpoints + login integration:
 *    POST /api/public/signup
 *    GET  /api/public/verify-email
 *    POST /api/public/resend-verification
 *    POST /api/public/check-availability
 *    POST /api/auth/login (verification enforcement)
 *
 *  Usage:   node test_signup_flow.mjs
 *  Prereq:  Backend running on port 4001, MySQL accessible
 * ═══════════════════════════════════════════════════════════════════
 */

import mysql from 'mysql2/promise';

const API = 'http://localhost:4001/api';
const DB_CONFIG = {
  host: 'localhost',
  port: 3306,
  user: 'root',
  password: 'RootPassword123!',
  database: 'traseallo_delivery',
};

// ── Helpers ──────────────────────────────────────────────────────
let passed = 0;
let failed = 0;
let skipped = 0;
const failures = [];

function assert(condition, testName) {
  if (condition) {
    passed++;
    console.log(`  ✅ ${testName}`);
  } else {
    failed++;
    failures.push(testName);
    console.log(`  ❌ ${testName}`);
  }
}

function assertEq(actual, expected, testName) {
  if (actual === expected) {
    passed++;
    console.log(`  ✅ ${testName}`);
  } else {
    failed++;
    failures.push(`${testName} (expected: ${JSON.stringify(expected)}, got: ${JSON.stringify(actual)})`);
    console.log(`  ❌ ${testName} — expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function api(method, path, body = null) {
  await sleep(300); // pace requests to avoid rate limiter (60/15min)
  const opts = {
    method,
    headers: { 'Content-Type': 'application/json' },
  };
  if (body) opts.body = JSON.stringify(body);
  const res = await fetch(`${API}${path}`, opts);
  const json = await res.json().catch(() => null);
  return { status: res.status, body: json };
}

// ── Unique test data (timestamped to avoid collisions) ──
const TS = Date.now();
const COMPANY = {
  company_name: `TestCo-${TS}`,
  company_email: `testco-${TS}@yopmail.com`,
  company_phone: '+971501234567',
};
const ADMIN = {
  admin_full_name: `Admin-${TS}`,
  admin_email: `admin-${TS}@yopmail.com`,
  admin_phone: '+971509876543',
  password: 'SecurePass123!',
};
const SIGNUP_DATA = { ...COMPANY, ...ADMIN };

let db;
let createdTenantId;
let verificationToken;

// ═══════════════════════════════════════════════════════════════
//  TEST SUITE
// ═══════════════════════════════════════════════════════════════

async function run() {
  console.log('\n╔══════════════════════════════════════════════════════════════╗');
  console.log('║   Traseallo Signup Flow — End-to-End Test Suite             ║');
  console.log('╚══════════════════════════════════════════════════════════════╝\n');

  // Connect to DB for verification queries
  db = await mysql.createConnection(DB_CONFIG);

  try {
    await testHealthCheck();
    await testSignupValidation();
    await testSignupEmailFormat();
    await testSignupSuccess();
    await testSignupDbState();
    await testSignupDuplicates();
    await testCheckAvailability();
    await testLoginBlockedBeforeVerification();
    await testResendVerification();
    await testVerifyEmailValidation();
    await testVerifyEmailExpired();
    await testVerifyEmailSuccess();
    await testVerifyEmailDbState();
    await testVerifyEmailAlreadyVerified();
    await testLoginAfterVerification();
    await testResendAfterVerification();
    await testCheckAvailabilityAfterSignup();
  } catch (err) {
    console.error('\n💥 Test suite crashed:', err.message);
  } finally {
    await cleanup();
    await db.end();
  }

  // ── Summary ──
  console.log('\n══════════════════════════════════════════════════════════════');
  console.log(`  Results: ${passed} passed, ${failed} failed, ${skipped} skipped`);
  if (failures.length) {
    console.log('\n  Failures:');
    failures.forEach(f => console.log(`    • ${f}`));
  }
  console.log('══════════════════════════════════════════════════════════════\n');
  process.exit(failed > 0 ? 1 : 0);
}

// ───────────────────────────────────────────────────
//  0. Health Check
// ───────────────────────────────────────────────────
async function testHealthCheck() {
  console.log('\n── 0. Health Check ──');
  const r = await api('GET', '/health');
  assertEq(r.status, 200, 'GET /health returns 200');
  assert(r.body?.success === true, 'Health check success=true');
}

// ───────────────────────────────────────────────────
//  1. Signup — Required Field Validation
// ───────────────────────────────────────────────────
async function testSignupValidation() {
  console.log('\n── 1. Signup — Required Field Validation ──');

  // Empty body
  const r1 = await api('POST', '/public/signup', {});
  assertEq(r1.status, 400, 'Empty body → 400');
  assertEq(r1.body?.field, 'company_name', 'First missing field is company_name');

  // Only company_name
  const r2 = await api('POST', '/public/signup', { company_name: 'Test' });
  assertEq(r2.body?.field, 'company_email', 'Missing company_email detected');

  // company_name + company_email
  const r3 = await api('POST', '/public/signup', { company_name: 'Test', company_email: 'a@b.com' });
  assertEq(r3.body?.field, 'company_phone', 'Missing company_phone detected');

  // company info filled, no admin
  const r4 = await api('POST', '/public/signup', { ...COMPANY });
  assertEq(r4.body?.field, 'admin_full_name', 'Missing admin_full_name detected');

  // company + admin name only
  const r5 = await api('POST', '/public/signup', { ...COMPANY, admin_full_name: 'Test' });
  assertEq(r5.body?.field, 'admin_email', 'Missing admin_email detected');

  // everything except password
  const r6 = await api('POST', '/public/signup', {
    ...COMPANY, admin_full_name: 'Test', admin_email: 'test@test.com',
  });
  assertEq(r6.body?.field, 'password', 'Missing password detected');

  // Whitespace-only company_name
  const r7 = await api('POST', '/public/signup', { company_name: '   ' });
  assertEq(r7.body?.field, 'company_name', 'Whitespace-only company_name rejected');
}

// ───────────────────────────────────────────────────
//  2. Signup — Email Format Validation
// ───────────────────────────────────────────────────
async function testSignupEmailFormat() {
  console.log('\n── 2. Signup — Email Format Validation ──');

  const r1 = await api('POST', '/public/signup', {
    ...COMPANY, company_email: 'not-an-email', ...ADMIN,
  });
  assertEq(r1.status, 400, 'Invalid company_email format → 400');
  assertEq(r1.body?.field, 'company_email', 'Field=company_email for invalid format');

  const r2 = await api('POST', '/public/signup', {
    ...COMPANY, ...ADMIN, admin_email: 'bademail',
  });
  assertEq(r2.status, 400, 'Invalid admin_email format → 400');
  assertEq(r2.body?.field, 'admin_email', 'Field=admin_email for invalid format');
}

// ───────────────────────────────────────────────────
//  3. Signup — Successful Registration
// ───────────────────────────────────────────────────
async function testSignupSuccess() {
  console.log('\n── 3. Signup — Successful Registration ──');

  const r = await api('POST', '/public/signup', SIGNUP_DATA);
  assertEq(r.status, 201, 'Signup returns 201');
  assert(r.body?.success === true, 'Signup success=true');
  assert(r.body?.message?.includes('check your email'), 'Response mentions email verification');
}

// ───────────────────────────────────────────────────
//  4. Signup — DB State Verification
// ───────────────────────────────────────────────────
async function testSignupDbState() {
  console.log('\n── 4. Signup — DB State Verification ──');

  // Tenant
  const [tenants] = await db.execute('SELECT * FROM tenants WHERE LOWER(name) = LOWER(?)', [COMPANY.company_name]);
  assert(tenants.length === 1, 'Tenant row created');
  const tenant = tenants[0];
  createdTenantId = tenant?.id;

  assertEq(tenant?.status, 'pending_verification', 'Tenant status = pending_verification');
  assert(tenant?.slug?.length > 0, 'Tenant slug generated');
  assertEq(tenant?.email, COMPANY.company_email.toLowerCase(), 'Tenant email matches (lowercase)');
  assert(tenant?.trial_ends_at != null, 'Tenant trial_ends_at set');

  // User
  const [users] = await db.execute('SELECT * FROM users WHERE tenant_id = ?', [createdTenantId]);
  assert(users.length === 1, 'Admin user created');
  const user = users[0];

  assertEq(user?.full_name, ADMIN.admin_full_name, 'User full_name matches');
  assertEq(user?.email, ADMIN.admin_email.toLowerCase(), 'User email matches (lowercase)');
  assertEq(user?.role, 'admin', 'User role = admin');
  assert(user?.is_owner === 1, 'User is_owner = true');
  assertEq(user?.email_verified, 0, 'User email_verified = 0');
  assert(user?.email_verification_token?.length === 64, 'Verification token is 64-char hex');
  assert(user?.email_verification_expires != null, 'Token expiry set');
  assert(user?.password?.startsWith('$2'), 'Password is bcrypt-hashed');

  // Token expiry is ~24 hours from now (allow timezone offset tolerance)
  if (user?.email_verification_expires) {
    const expiryMs = new Date(user.email_verification_expires).getTime() - Date.now();
    const expiryHours = expiryMs / (1000 * 60 * 60);
    // Backend stores UTC via toISOString(), mysql2 may interpret as local TZ (Asia/Dubai = +4)
    // So actual value can appear as 24-4=20h. Valid if between 18-28 hours.
    assert(expiryHours > 18 && expiryHours < 28, `Token expiry is ~24 hours from now (${expiryHours.toFixed(1)}h)`);
  }

  verificationToken = user?.email_verification_token;

  // Subscription
  const [subs] = await db.execute('SELECT * FROM subscriptions WHERE tenant_id = ?', [createdTenantId]);
  assert(subs.length === 1, 'Subscription created');
  const sub = subs[0];

  assertEq(sub?.plan, 'trial', 'Subscription plan = trial');
  assertEq(sub?.status, 'trialing', 'Subscription status = trialing');
  assertEq(sub?.trial_days, 7, 'Trial days = 7');
  assertEq(sub?.max_users, 5, 'Max users = 5');
  assert(sub?.trial_start != null, 'Trial start set');
  assert(sub?.trial_end != null, 'Trial end set');

  // Trial end is ~7 days from trial start
  if (sub?.trial_start && sub?.trial_end) {
    const diffDays = (new Date(sub.trial_end) - new Date(sub.trial_start)) / (1000 * 60 * 60 * 24);
    assert(diffDays >= 6.9 && diffDays <= 7.1, 'Trial period = 7 days');
  }
}

// ───────────────────────────────────────────────────
//  5. Signup — Duplicate Prevention
// ───────────────────────────────────────────────────
async function testSignupDuplicates() {
  console.log('\n── 5. Signup — Duplicate Prevention ──');

  // Same company_name
  const r1 = await api('POST', '/public/signup', {
    ...SIGNUP_DATA,
    company_name: COMPANY.company_name,
    company_email: `unique-${TS}@yop.com`,
    admin_email: `unique-${TS}@yop.com`,
  });
  assertEq(r1.status, 409, 'Duplicate company_name → 409');
  assertEq(r1.body?.field, 'company_name', 'Field=company_name for duplicate');

  // Same company_name case-insensitive
  const r1b = await api('POST', '/public/signup', {
    ...SIGNUP_DATA,
    company_name: COMPANY.company_name.toUpperCase(),
    company_email: `unique2-${TS}@yop.com`,
    admin_email: `unique2-${TS}@yop.com`,
  });
  assertEq(r1b.status, 409, 'Case-insensitive company_name duplicate → 409');

  // Same company_email
  const r2 = await api('POST', '/public/signup', {
    ...SIGNUP_DATA,
    company_name: `Unique-${TS}`,
    company_email: COMPANY.company_email,
    admin_email: `unique3-${TS}@yop.com`,
  });
  assertEq(r2.status, 409, 'Duplicate company_email → 409');
  assertEq(r2.body?.field, 'company_email', 'Field=company_email for duplicate');

  // Same admin_email
  const r3 = await api('POST', '/public/signup', {
    ...SIGNUP_DATA,
    company_name: `Unique2-${TS}`,
    company_email: `unique4-${TS}@yop.com`,
    admin_email: ADMIN.admin_email,
  });
  assertEq(r3.status, 409, 'Duplicate admin_email → 409');
  assertEq(r3.body?.field, 'admin_email', 'Field=admin_email for duplicate');
}

// ───────────────────────────────────────────────────
//  6. Check Availability
// ───────────────────────────────────────────────────
async function testCheckAvailability() {
  console.log('\n── 6. Check Availability ──');

  // All taken
  const r1 = await api('POST', '/public/check-availability', {
    company_name: COMPANY.company_name,
    company_email: COMPANY.company_email,
    admin_email: ADMIN.admin_email,
  });
  assertEq(r1.status, 200, 'Check-availability returns 200');
  assert(r1.body?.available === false, 'available=false when all taken');
  assert(r1.body?.errors?.company_name != null, 'Error for company_name');
  assert(r1.body?.errors?.company_email != null, 'Error for company_email');
  assert(r1.body?.errors?.admin_email != null, 'Error for admin_email');

  // All fresh
  const r2 = await api('POST', '/public/check-availability', {
    company_name: `fresh-${TS}`,
    company_email: `fresh-${TS}@yop.com`,
    admin_email: `fresh-${TS}@yop.com`,
  });
  assert(r2.body?.available === true, 'available=true when all fresh');
  assertEq(Object.keys(r2.body?.errors || {}).length, 0, 'No errors for fresh data');

  // Partial check — only company_name
  const r3 = await api('POST', '/public/check-availability', {
    company_name: COMPANY.company_name,
  });
  assert(r3.body?.errors?.company_name != null, 'Partial check: company_name flagged');
  assert(r3.body?.errors?.company_email == null, 'Partial check: company_email not checked');
  assert(r3.body?.errors?.admin_email == null, 'Partial check: admin_email not checked');

  // Empty body
  const r4 = await api('POST', '/public/check-availability', {});
  assert(r4.body?.available === true, 'Empty body → available=true (nothing to check)');
}

// ───────────────────────────────────────────────────
//  7. Login Blocked Before Email Verification
// ───────────────────────────────────────────────────
async function testLoginBlockedBeforeVerification() {
  console.log('\n── 7. Login Blocked Before Verification ──');

  const r = await api('POST', '/auth/login', {
    username: ADMIN.admin_email,
    password: ADMIN.password,
  });
  assertEq(r.status, 403, 'Login returns 403 before verification');
  assertEq(r.body?.code, 'EMAIL_NOT_VERIFIED', 'Login code = EMAIL_NOT_VERIFIED');
  assert(r.body?.message?.includes('verify your email'), 'Login message mentions email verification');
}

// ───────────────────────────────────────────────────
//  8. Resend Verification
// ───────────────────────────────────────────────────
async function testResendVerification() {
  console.log('\n── 8. Resend Verification ──');

  // Valid email
  const r1 = await api('POST', '/public/resend-verification', {
    email: ADMIN.admin_email,
  });
  assertEq(r1.status, 200, 'Resend returns 200');
  assert(r1.body?.success === true, 'Resend success=true');

  // Verify token was regenerated in DB
  const [users] = await db.execute(
    'SELECT email_verification_token FROM users WHERE email = ?',
    [ADMIN.admin_email.toLowerCase()]
  );
  const newToken = users[0]?.email_verification_token;
  assert(newToken != null, 'New token generated');
  assert(newToken !== verificationToken, 'Token changed from original');
  verificationToken = newToken; // update for later tests

  // Non-existent email — generic success (no info leak)
  const r2 = await api('POST', '/public/resend-verification', {
    email: 'nonexistent@nowhere.com',
  });
  assertEq(r2.status, 200, 'Non-existent email → 200 (no leak)');
  assert(r2.body?.success === true, 'Non-existent email → success=true');

  // Empty email
  const r3 = await api('POST', '/public/resend-verification', {});
  assertEq(r3.status, 400, 'Empty email → 400');
}

// ───────────────────────────────────────────────────
//  9. Verify Email — Validation
// ───────────────────────────────────────────────────
async function testVerifyEmailValidation() {
  console.log('\n── 9. Verify Email — Validation ──');

  // No token
  const r1 = await api('GET', '/public/verify-email');
  assertEq(r1.status, 400, 'No token → 400');

  // Invalid token
  const r2 = await api('GET', '/public/verify-email?token=invalidgarbage');
  assertEq(r2.status, 400, 'Invalid token → 400');
  assert(r2.body?.message?.includes('Invalid'), 'Message says invalid');
}

// ───────────────────────────────────────────────────
//  10. Verify Email — Expired Token
// ───────────────────────────────────────────────────
async function testVerifyEmailExpired() {
  console.log('\n── 10. Verify Email — Expired Token ──');

  // Temporarily set expiry to past
  await db.execute(
    'UPDATE users SET email_verification_expires = ? WHERE email = ?',
    ['2020-01-01 00:00:00', ADMIN.admin_email.toLowerCase()]
  );

  const r = await api('GET', `/public/verify-email?token=${verificationToken}`);
  assertEq(r.status, 400, 'Expired token → 400');
  assert(r.body?.message?.includes('expired'), 'Message says expired');

  // Restore valid expiry
  const futureExpiry = new Date(Date.now() + 24 * 60 * 60 * 1000);
  const fmt = d => d.toISOString().slice(0, 19).replace('T', ' ');
  await db.execute(
    'UPDATE users SET email_verification_expires = ? WHERE email = ?',
    [fmt(futureExpiry), ADMIN.admin_email.toLowerCase()]
  );
}

// ───────────────────────────────────────────────────
//  11. Verify Email — Success
// ───────────────────────────────────────────────────
async function testVerifyEmailSuccess() {
  console.log('\n── 11. Verify Email — Success ──');

  const r = await api('GET', `/public/verify-email?token=${verificationToken}`);
  assertEq(r.status, 200, 'Verify returns 200');
  assert(r.body?.success === true, 'Verify success=true');
  assert(r.body?.message?.includes('verified'), 'Message confirms verification');
}

// ───────────────────────────────────────────────────
//  12. Verify Email — DB State After Verification
// ───────────────────────────────────────────────────
async function testVerifyEmailDbState() {
  console.log('\n── 12. Verify Email — DB State After Verification ──');

  // User
  const [users] = await db.execute('SELECT * FROM users WHERE email = ?', [ADMIN.admin_email.toLowerCase()]);
  const user = users[0];
  assertEq(user?.email_verified, 1, 'User email_verified = 1');
  assert(user?.email_verification_token == null, 'Token cleared');
  assert(user?.email_verification_expires == null, 'Token expiry cleared');

  // Tenant
  const [tenants] = await db.execute('SELECT * FROM tenants WHERE id = ?', [createdTenantId]);
  assertEq(tenants[0]?.status, 'trial', 'Tenant status changed to trial');
}

// ───────────────────────────────────────────────────
//  13. Verify Email — Already Verified (Idempotent)
// ───────────────────────────────────────────────────
async function testVerifyEmailAlreadyVerified() {
  console.log('\n── 13. Verify Email — Already Verified ──');

  // The token was cleared, so the old token returns invalid
  const r = await api('GET', `/public/verify-email?token=${verificationToken}`);
  assertEq(r.status, 400, 'Cleared token → 400');
  assert(r.body?.message?.includes('Invalid'), 'Old token now invalid');
}

// ───────────────────────────────────────────────────
//  14. Login — After Verification
// ───────────────────────────────────────────────────
async function testLoginAfterVerification() {
  console.log('\n── 14. Login — After Verification ──');

  const r = await api('POST', '/auth/login', {
    username: ADMIN.admin_email,
    password: ADMIN.password,
  });
  assertEq(r.status, 200, 'Login returns 200 after verification');
  assert(r.body?.success === true, 'Login success=true');
  assert(r.body?.data?.token?.length > 50, 'JWT token returned');
  assertEq(r.body?.data?.email, ADMIN.admin_email.toLowerCase(), 'Login email matches');
  assertEq(r.body?.data?.role, 'admin', 'Login role = admin');
  assertEq(r.body?.data?.is_owner, 1, 'Login is_owner = 1');
  assertEq(r.body?.data?.email_verified, 1, 'Login email_verified = 1');
  assertEq(r.body?.data?.tenant_status, 'trial', 'Login tenant_status = trial');
  assertEq(r.body?.data?.tenant?.name, COMPANY.company_name, 'Login tenant name matches');

  // Wrong password
  const r2 = await api('POST', '/auth/login', {
    username: ADMIN.admin_email,
    password: 'WrongPass',
  });
  assert(r2.status === 401 || r2.status === 400, 'Wrong password → 401/400');
  assert(r2.body?.success === false, 'Wrong password → success=false');
}

// ───────────────────────────────────────────────────
//  15. Resend Verification — After Already Verified
// ───────────────────────────────────────────────────
async function testResendAfterVerification() {
  console.log('\n── 15. Resend Verification — After Already Verified ──');

  const r = await api('POST', '/public/resend-verification', {
    email: ADMIN.admin_email,
  });
  assertEq(r.status, 200, 'Resend after verification → 200');
  assert(
    r.body?.message?.includes('already verified') || r.body?.message?.includes('log in'),
    'Message indicates already verified'
  );
}

// ───────────────────────────────────────────────────
//  16. Check Availability — Post-Signup
// ───────────────────────────────────────────────────
async function testCheckAvailabilityAfterSignup() {
  console.log('\n── 16. Check Availability — Post-Signup ──');

  // These should all be unavailable now
  const r = await api('POST', '/public/check-availability', {
    company_name: COMPANY.company_name,
    company_email: COMPANY.company_email,
    admin_email: ADMIN.admin_email,
  });
  assert(r.body?.available === false, 'All fields still unavailable after verification');
  assert(Object.keys(r.body?.errors || {}).length === 3, 'All 3 fields flagged');
}

// ── Cleanup ──────────────────────────────────────────────────────
async function cleanup() {
  console.log('\n── Cleanup ──');
  if (createdTenantId) {
    try {
      await db.execute('DELETE FROM subscriptions WHERE tenant_id = ?', [createdTenantId]);
      await db.execute('DELETE FROM users WHERE tenant_id = ?', [createdTenantId]);
      await db.execute('DELETE FROM tenants WHERE id = ?', [createdTenantId]);
      // Clean trial_requests too
      await db.execute('DELETE FROM trial_requests WHERE email = ?', [ADMIN.admin_email.toLowerCase()]).catch(() => {});
      console.log(`  🧹 Cleaned up tenant ${createdTenantId} and related records`);
    } catch (err) {
      console.error(`  ⚠️  Cleanup error: ${err.message}`);
    }
  }
}

// ── Run ──
run();
