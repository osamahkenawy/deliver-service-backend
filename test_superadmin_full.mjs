// Comprehensive SuperAdmin Test Suite
// Tests all 62 endpoints across super-admin.js and super-admin-enhanced.js

const API = 'http://localhost:4001/api/super-admin';
let TOKEN = '';
let PASS = 0, FAIL = 0, SKIP = 0;
const results = [];

function log(status, name, detail = '') {
  const icon = status === 'PASS' ? '✅' : status === 'FAIL' ? '❌' : '⏭️';
  if (status === 'PASS') PASS++;
  else if (status === 'FAIL') FAIL++;
  else SKIP++;
  results.push({ status, name, detail });
  console.log(`${icon} ${name}${detail ? ' — ' + detail : ''}`);
}

async function req(method, path, body = null, expectStatus = null) {
  const opts = {
    method,
    headers: { 'Authorization': `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }
  };
  if (body) opts.body = JSON.stringify(body);
  const res = await fetch(`${API}${path}`, opts);
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = text; }
  if (expectStatus && res.status !== expectStatus) {
    throw new Error(`Expected ${expectStatus}, got ${res.status}: ${text.substring(0, 200)}`);
  }
  return { status: res.status, data, ok: res.ok };
}

async function test(name, fn) {
  try {
    await fn();
    log('PASS', name);
  } catch (e) {
    log('FAIL', name, e.message?.substring(0, 150));
  }
}

// ════════════════════════════════════════════════
// SECTION 1: AUTH & SESSION
// ════════════════════════════════════════════════
async function testAuth() {
  console.log('\n══════ 1. AUTH & SESSION ══════');

  await test('1.1 Login with valid credentials', async () => {
    const { data } = await req('POST', '/login', { username: 'info@trasealla.com', password: 'ALPHa251611@' });
    if (!data.token) throw new Error('No token returned');
    TOKEN = data.token;
    if (data.user?.type !== 'super_admin') throw new Error('Wrong user type');
  });

  await test('1.2 Login with invalid password', async () => {
    const { status } = await req('POST', '/login', { username: 'info@trasealla.com', password: 'wrong' });
    if (status !== 401) throw new Error(`Expected 401, got ${status}`);
  });

  await test('1.3 Session check', async () => {
    const { data } = await req('GET', '/session');
    if (!data.user || data.user.type !== 'super_admin') throw new Error('Invalid session');
  });

  await test('1.4 Unauthorized access without token', async () => {
    const saved = TOKEN; TOKEN = '';
    const { status } = await req('GET', '/stats');
    TOKEN = saved;
    if (status !== 401 && status !== 403) throw new Error(`Expected 401/403, got ${status}`);
  });
}

// ════════════════════════════════════════════════
// SECTION 2: DASHBOARD & STATS
// ════════════════════════════════════════════════
async function testStats() {
  console.log('\n══════ 2. DASHBOARD & STATS ══════');

  await test('2.1 Get dashboard stats', async () => {
    const { data } = await req('GET', '/stats');
    if (!data.stats) throw new Error('Missing stats object');
    if (data.stats.total_tenants === undefined) throw new Error('Missing total_tenants in stats');
  });

  await test('2.2 Get analytics', async () => {
    const { data } = await req('GET', '/analytics');
    if (!data.tenants) throw new Error('Missing tenants analytics');
    if (!data.users) throw new Error('Missing users analytics');
  });
}

// ════════════════════════════════════════════════
// SECTION 3: TENANTS CRUD
// ════════════════════════════════════════════════
let testTenantId = null;
async function testTenants() {
  console.log('\n══════ 3. TENANTS ══════');

  await test('3.1 List tenants', async () => {
    const { data } = await req('GET', '/tenants');
    if (!Array.isArray(data.tenants)) throw new Error('tenants not an array');
    if (!data.pagination) throw new Error('Missing pagination');
  });

  await test('3.2 List tenants with search', async () => {
    const { data } = await req('GET', '/tenants?search=Go');
    if (!Array.isArray(data.tenants)) throw new Error('tenants not an array');
  });

  await test('3.3 Create tenant', async () => {
    const { data, status } = await req('POST', '/tenants', {
      name: 'Test Suite Co',
      slug: 'test-suite-co-' + Date.now(),
      email: 'test@testsuite.com',
      type: 'ecommerce',
      admin_username: 'testadmin',
      admin_password: 'Test@12345',
      admin_email: 'admin@testsuite.com'
    });
    if (status !== 201 && !data.tenant) throw new Error(`Create failed: ${JSON.stringify(data).substring(0, 100)}`);
    testTenantId = data.tenant?.id || data.id;
    if (!testTenantId) throw new Error('No tenant ID returned');
  });

  await test('3.4 Get single tenant', async () => {
    const { data } = await req('GET', `/tenants/${testTenantId}`);
    if (!data.tenant) throw new Error('No tenant object');
    if (data.tenant.name !== 'Test Suite Co') throw new Error('Wrong name');
  });

  await test('3.5 Tenant has allowed_modules field', async () => {
    const { data } = await req('GET', '/tenants');
    const t = data.tenants[0];
    if (!t.hasOwnProperty('allowed_modules')) throw new Error('Missing allowed_modules on tenant');
  });

  await test('3.6 Update tenant', async () => {
    const { data, ok } = await req('PUT', `/tenants/${testTenantId}`, { city: 'Dubai', industry: 'logistics' });
    if (!ok) throw new Error('Update failed');
  });

  await test('3.7 Toggle tenant status', async () => {
    const { data } = await req('POST', `/tenants/${testTenantId}/toggle-status`, { status: 'suspended' });
    if (!data.success) throw new Error('Toggle failed');
  });

  await test('3.8 Set max users', async () => {
    const { data } = await req('POST', `/tenants/${testTenantId}/max-users`, { max_users: 25 });
    if (!data.success) throw new Error('Set max users failed');
  });

  await test('3.9 Set tenant modules', async () => {
    const { data } = await req('POST', `/tenants/${testTenantId}/modules`, { modules: ['dashboard', 'orders', 'drivers'] });
    if (!data.success) throw new Error('Set modules failed');
  });

  await test('3.10 Verify modules persisted', async () => {
    const { data } = await req('GET', `/tenants/${testTenantId}`);
    const mods = data.tenant.allowed_modules;
    if (!Array.isArray(mods)) throw new Error('allowed_modules not array: ' + typeof mods);
    if (mods.length !== 3) throw new Error(`Expected 3 modules, got ${mods.length}`);
    if (!mods.includes('dashboard')) throw new Error('Missing dashboard module');
  });

  await test('3.11 Get tenant usage', async () => {
    const { data, ok } = await req('GET', `/tenants/${testTenantId}/usage`);
    if (!ok) throw new Error('Get usage failed');
  });

  await test('3.12 Get modules list', async () => {
    const { data } = await req('GET', '/modules');
    if (!Array.isArray(data)) throw new Error('Not an array');
    if (data.length < 10) throw new Error(`Only ${data.length} modules`);
    if (!data[0].id || !data[0].name) throw new Error('Module missing id/name');
  });

  await test('3.13 Impersonate tenant (reactivate first)', async () => {
    // Reactivate the tenant first since we suspended it
    await req('POST', `/tenants/${testTenantId}/toggle-status`, { status: 'active' });
    const { data, ok } = await req('POST', `/tenants/${testTenantId}/impersonate`);
    if (!ok) throw new Error('Impersonate failed: ' + JSON.stringify(data).substring(0, 100));
    if (!data.token) throw new Error('No impersonation token');
  });
}

// ════════════════════════════════════════════════
// SECTION 4: PLATFORM USERS
// ════════════════════════════════════════════════
async function testPlatformUsers() {
  console.log('\n══════ 4. PLATFORM USERS ══════');

  await test('4.1 Get platform users', async () => {
    const { data } = await req('GET', '/platform-users');
    if (!Array.isArray(data)) throw new Error('Not an array');
  });
}

// ════════════════════════════════════════════════
// SECTION 5: SETTINGS
// ════════════════════════════════════════════════
async function testSettings() {
  console.log('\n══════ 5. SETTINGS ══════');

  await test('5.1 Get settings', async () => {
    const { data, ok } = await req('GET', '/settings');
    if (!ok) throw new Error('Get settings failed');
  });

  await test('5.2 Update settings', async () => {
    const { ok } = await req('PUT', '/settings', { platform_name: 'Trasealla Delivery' });
    if (!ok) throw new Error('Update settings failed');
  });
}

// ════════════════════════════════════════════════
// SECTION 6: AUDIT LOG (enhanced)
// ════════════════════════════════════════════════
async function testAuditLog() {
  console.log('\n══════ 6. AUDIT LOG ══════');

  await test('6.1 Get audit log', async () => {
    const { data, ok } = await req('GET', '/audit-log');
    if (!ok) throw new Error('Get audit log failed');
    if (!data.logs) throw new Error('Missing logs array');
  });

  await test('6.2 Get audit log stats', async () => {
    const { data, ok } = await req('GET', '/audit-log/stats');
    if (!ok) throw new Error('Get audit stats failed');
  });
}

// ════════════════════════════════════════════════
// SECTION 7: PLANS & SUBSCRIPTIONS (enhanced)
// ════════════════════════════════════════════════
let testPlanId = null;
async function testPlans() {
  console.log('\n══════ 7. PLANS & SUBSCRIPTIONS ══════');

  await test('7.1 Get plans', async () => {
    const { data } = await req('GET', '/plans');
    if (!Array.isArray(data)) throw new Error('Plans not an array');
    if (data.length < 3) throw new Error(`Only ${data.length} plans`);
    // Verify new plan structure
    const starter = data.find(p => p.slug === 'starter');
    if (!starter) throw new Error('Starter plan not found');
    if (Number(starter.price_aed) !== 750) throw new Error(`Starter price ${starter.price_aed} != 750`);
    if (!starter.description) throw new Error('Missing description');
    if (!starter.max_users) throw new Error('Missing max_users');
  });

  await test('7.2 Verify Pro plan', async () => {
    const { data } = await req('GET', '/plans');
    const pro = data.find(p => p.name === 'Pro');
    if (!pro) throw new Error('Pro plan not found');
    if (Number(pro.price_aed) !== 1350) throw new Error(`Pro price ${pro.price_aed} != 1350`);
    if (pro.max_users !== 15) throw new Error(`Pro max_users ${pro.max_users} != 15`);
  });

  await test('7.3 Verify Enterprise plan', async () => {
    const { data } = await req('GET', '/plans');
    const ent = data.find(p => p.slug === 'enterprise');
    if (!ent) throw new Error('Enterprise plan not found');
    if (Number(ent.price_aed) !== 2500) throw new Error(`Enterprise price ${ent.price_aed} != 2500`);
  });

  await test('7.4 Plan features are arrays', async () => {
    const { data } = await req('GET', '/plans');
    for (const p of data) {
      if (!Array.isArray(p.features)) throw new Error(`${p.name} features not array: ${typeof p.features}`);
    }
  });

  await test('7.5 Create test plan', async () => {
    const { data, ok } = await req('POST', '/plans', {
      name: 'Test Plan', slug: 'test-plan-' + Date.now(), description: 'For testing',
      max_drivers: 3, max_users: 2, max_orders_per_month: 100, price_aed: 99,
      setup_fee_aed: 5000, features: ['feat1', 'feat2']
    });
    if (!ok && !data.id) throw new Error('Create plan failed');
    testPlanId = data.id;
  });

  await test('7.6 Delete test plan', async () => {
    if (!testPlanId) throw new Error('No test plan to delete');
    const { ok } = await req('DELETE', `/plans/${testPlanId}`);
    if (!ok) throw new Error('Delete plan failed');
  });

  await test('7.7 Get subscriptions', async () => {
    const { data, ok } = await req('GET', '/subscriptions');
    if (!ok) throw new Error('Get subscriptions failed');
  });

  await test('7.8 Get invoices', async () => {
    const { data, ok } = await req('GET', '/invoices');
    if (!ok) throw new Error('Get invoices failed');
  });
}

// ════════════════════════════════════════════════
// SECTION 8: ANNOUNCEMENTS (enhanced)
// ════════════════════════════════════════════════
let testAnnouncementId = null;
async function testAnnouncements() {
  console.log('\n══════ 8. ANNOUNCEMENTS ══════');

  await test('8.1 Create announcement', async () => {
    const { data, ok } = await req('POST', '/announcements', {
      title: 'Test Announcement',
      message: 'This is a test announcement from the test suite.',
      type: 'info',
      target: 'all'
    });
    if (!ok && !data.id) throw new Error('Create announcement failed: ' + JSON.stringify(data).substring(0, 100));
    testAnnouncementId = data.id;
  });

  await test('8.2 Get announcements', async () => {
    const { data, ok } = await req('GET', '/announcements');
    if (!ok) throw new Error('Get announcements failed');
    if (!data.announcements) throw new Error('Missing announcements array');
  });

  await test('8.3 Update announcement', async () => {
    if (!testAnnouncementId) throw new Error('No announcement to update');
    const { ok } = await req('PUT', `/announcements/${testAnnouncementId}`, {
      title: 'Updated Announcement', is_active: true
    });
    if (!ok) throw new Error('Update failed');
  });

  await test('8.4 Delete announcement', async () => {
    if (!testAnnouncementId) throw new Error('No announcement to delete');
    const { ok } = await req('DELETE', `/announcements/${testAnnouncementId}`);
    if (!ok) throw new Error('Delete failed');
  });
}

// ════════════════════════════════════════════════
// SECTION 9: BULK OPERATIONS (enhanced)
// ════════════════════════════════════════════════
async function testBulkOps() {
  console.log('\n══════ 9. BULK OPERATIONS ══════');

  await test('9.1 Bulk toggle status (reactivate test tenant)', async () => {
    if (!testTenantId) throw new Error('No test tenant');
    const { data, ok } = await req('POST', '/bulk/toggle-status', {
      tenant_ids: [testTenantId], status: 'active'
    });
    if (!ok) throw new Error('Bulk toggle failed: ' + JSON.stringify(data).substring(0, 100));
  });

  await test('9.2 Bulk assign modules', async () => {
    if (!testTenantId) throw new Error('No test tenant');
    const { ok } = await req('POST', '/bulk/assign-modules', {
      tenant_ids: [testTenantId], modules: ['dashboard', 'orders']
    });
    if (!ok) throw new Error('Bulk assign modules failed');
  });

  await test('9.3 Bulk assign plan', async () => {
    if (!testTenantId) throw new Error('No test tenant');
    const { data } = await req('GET', '/plans');
    const starterSlug = data.find(p => p.slug === 'starter')?.slug;
    if (!starterSlug) throw new Error('Starter plan not found');
    const { ok, data: result } = await req('POST', '/bulk/assign-plan', {
      tenant_ids: [testTenantId], plan: starterSlug
    });
    if (!ok) throw new Error('Bulk assign plan failed: ' + JSON.stringify(result).substring(0, 100));
  });
}

// ════════════════════════════════════════════════
// SECTION 10: SYSTEM HEALTH (enhanced)
// ════════════════════════════════════════════════
async function testSystemHealth() {
  console.log('\n══════ 10. SYSTEM HEALTH ══════');

  await test('10.1 Get system health', async () => {
    const { data, ok } = await req('GET', '/system-health');
    if (!ok) throw new Error('Get health failed');
    if (!data.server) throw new Error('Missing server info');
    if (!data.database) throw new Error('Missing database info');
  });

  await test('10.2 Get table sizes', async () => {
    const { data, ok } = await req('GET', '/system-health/tables');
    if (!ok) throw new Error('Get tables failed');
  });
}

// ════════════════════════════════════════════════
// SECTION 11: EMAIL TEMPLATES (enhanced)
// ════════════════════════════════════════════════
async function testEmailTemplates() {
  console.log('\n══════ 11. EMAIL TEMPLATES ══════');

  await test('11.1 Get email templates', async () => {
    const { data, ok } = await req('GET', '/email-templates');
    if (!ok) throw new Error('Get templates failed');
    if (!Array.isArray(data)) throw new Error('Not an array');
    if (data.length < 1) throw new Error('No templates found');
  });
}

// ════════════════════════════════════════════════
// SECTION 12: REVENUE (enhanced)
// ════════════════════════════════════════════════
async function testRevenue() {
  console.log('\n══════ 12. REVENUE DASHBOARD ══════');

  await test('12.1 Get revenue data', async () => {
    const { data, ok } = await req('GET', '/revenue');
    if (!ok) throw new Error('Get revenue failed');
    if (data.mrr === undefined) throw new Error('Missing mrr');
  });
}

// ════════════════════════════════════════════════
// SECTION 13: EXPORTS (enhanced)
// ════════════════════════════════════════════════
async function testExports() {
  console.log('\n══════ 13. BACKUP & EXPORTS ══════');

  await test('13.1 Export tenants CSV', async () => {
    const { ok, status } = await req('GET', '/export/tenants-csv');
    if (!ok) throw new Error(`Export CSV failed: ${status}`);
  });

  await test('13.2 Export tenant detail', async () => {
    if (!testTenantId) throw new Error('No test tenant');
    const { ok } = await req('GET', `/export/tenant/${testTenantId}`);
    if (!ok) throw new Error('Export tenant detail failed');
  });

  await test('13.3 Export audit logs', async () => {
    const { ok } = await req('GET', '/export/audit-logs');
    if (!ok) throw new Error('Export audit logs failed');
  });

  await test('13.4 Export platform summary', async () => {
    const { ok } = await req('GET', '/export/platform-summary');
    if (!ok) throw new Error('Export platform summary failed');
  });
}

// ════════════════════════════════════════════════
// SECTION 14: SUPPORT TICKETS (enhanced)
// ════════════════════════════════════════════════
let testTicketId = null;
async function testTickets() {
  console.log('\n══════ 14. SUPPORT TICKETS ══════');

  await test('14.1 Create ticket', async () => {
    const { data, ok } = await req('POST', '/tickets', {
      tenant_id: testTenantId, subject: 'Test Ticket',
      description: 'Testing ticket from test suite', priority: 'medium', category: 'technical'
    });
    if (!ok && !data.id) throw new Error('Create ticket failed');
    testTicketId = data.id;
  });

  await test('14.2 Get tickets list', async () => {
    const { data, ok } = await req('GET', '/tickets');
    if (!ok) throw new Error('Get tickets failed');
    if (!data.tickets) throw new Error('Missing tickets array');
  });

  await test('14.3 Get single ticket', async () => {
    if (!testTicketId) throw new Error('No test ticket');
    const { data, ok } = await req('GET', `/tickets/${testTicketId}`);
    if (!ok) throw new Error('Get ticket detail failed');
  });

  await test('14.4 Reply to ticket', async () => {
    if (!testTicketId) throw new Error('No test ticket');
    const { ok } = await req('POST', `/tickets/${testTicketId}/reply`, {
      message: 'Test reply from superadmin', is_admin: true
    });
    if (!ok) throw new Error('Reply failed');
  });

  await test('14.5 Update ticket status', async () => {
    if (!testTicketId) throw new Error('No test ticket');
    const { ok } = await req('PUT', `/tickets/${testTicketId}`, { status: 'resolved' });
    if (!ok) throw new Error('Update ticket failed');
  });

  await test('14.6 Delete ticket', async () => {
    if (!testTicketId) throw new Error('No test ticket');
    const { ok } = await req('DELETE', `/tickets/${testTicketId}`);
    if (!ok) throw new Error('Delete ticket failed');
  });
}

// ════════════════════════════════════════════════
// SECTION 15: BRANDING (enhanced)
// ════════════════════════════════════════════════
async function testBranding() {
  console.log('\n══════ 15. CUSTOM BRANDING ══════');

  await test('15.1 Get all branding', async () => {
    const { ok } = await req('GET', '/branding');
    if (!ok) throw new Error('Get branding list failed');
  });

  await test('15.2 Set tenant branding', async () => {
    if (!testTenantId) throw new Error('No test tenant');
    const { ok } = await req('PUT', `/branding/${testTenantId}`, {
      primary_color: '#1a56db', secondary_color: '#f97316',
      font_family: 'Inter', custom_css: ''
    });
    if (!ok) throw new Error('Set branding failed');
  });

  await test('15.3 Get tenant branding', async () => {
    if (!testTenantId) throw new Error('No test tenant');
    const { data, ok } = await req('GET', `/branding/${testTenantId}`);
    if (!ok) throw new Error('Get branding failed');
  });

  await test('15.4 Delete tenant branding', async () => {
    if (!testTenantId) throw new Error('No test tenant');
    const { ok } = await req('DELETE', `/branding/${testTenantId}`);
    if (!ok) throw new Error('Delete branding failed');
  });
}

// ════════════════════════════════════════════════
// SECTION 16: ONBOARDING WIZARD (enhanced)
// ════════════════════════════════════════════════
async function testOnboarding() {
  console.log('\n══════ 16. ONBOARDING WIZARD ══════');

  await test('16.1 Onboard new tenant', async () => {
    const ts = Date.now() + '-' + Math.random().toString(36).substring(2, 8);
    const { data, ok, status } = await req('POST', '/onboard-tenant', {
      name: 'Onboard Test Co ' + ts,
      slug: 'onboard-test-' + ts,
      type: 'restaurant',
      email: `onboard-${ts}@test.com`,
      city: 'Abu Dhabi',
      emirate: 'Abu Dhabi',
      plan_id: null,
      modules: ['dashboard', 'orders', 'drivers'],
      admin_username: 'onbadm' + ts.substring(0, 10),
      admin_password: 'Onboard@123',
      admin_email: `admin-${ts}@onboard.com`,
      admin_full_name: 'Onboard Admin',
      branding: { primary_color: '#3b82f6' }
    });
    if (status !== 201 && !data.tenant) throw new Error(`Onboard failed (${status}): ${JSON.stringify(data).substring(0, 150)}`);
  });
}

// ════════════════════════════════════════════════
// CLEANUP: Delete test tenant
// ════════════════════════════════════════════════
async function cleanup() {
  console.log('\n══════ CLEANUP ══════');

  await test('Cleanup: Delete test tenant', async () => {
    if (!testTenantId) throw new Error('No test tenant');
    const { ok } = await req('DELETE', `/tenants/${testTenantId}`);
    if (!ok) throw new Error('Delete failed');
  });
}

// ════════════════════════════════════════════════
// RUN ALL
// ════════════════════════════════════════════════
async function runAll() {
  console.log('═══════════════════════════════════════════════════');
  console.log('  TRASEALLA SUPERADMIN — COMPREHENSIVE TEST SUITE');
  console.log('═══════════════════════════════════════════════════');
  console.log(`  Started: ${new Date().toISOString()}`);

  await testAuth();
  await testStats();
  await testTenants();
  await testPlatformUsers();
  await testSettings();
  await testAuditLog();
  await testPlans();
  await testAnnouncements();
  await testBulkOps();
  await testSystemHealth();
  await testEmailTemplates();
  await testRevenue();
  await testExports();
  await testTickets();
  await testBranding();
  await testOnboarding();
  await cleanup();

  console.log('\n═══════════════════════════════════════════════════');
  console.log(`  RESULTS: ${PASS} ✅ PASS  |  ${FAIL} ❌ FAIL  |  ${SKIP} ⏭️ SKIP`);
  console.log(`  Total: ${PASS + FAIL + SKIP} tests`);
  console.log('═══════════════════════════════════════════════════');

  if (FAIL > 0) {
    console.log('\n❌ FAILURES:');
    results.filter(r => r.status === 'FAIL').forEach(r => console.log(`   ${r.name}: ${r.detail}`));
  }

  process.exit(FAIL > 0 ? 1 : 0);
}

runAll().catch(e => { console.error('Fatal:', e); process.exit(1); });
