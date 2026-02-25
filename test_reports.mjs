const TOKEN = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpZCI6MSwidXNlcm5hbWUiOiJhZG1pbiIsInJvbGUiOiJhZG1pbiIsInRlbmFudF9pZCI6MSwiaWF0IjoxNzcxOTU3NDU4LCJleHAiOjE3NzI1NjIyNTh9._ai81jdedBmnOh74I30zAt855yEIRoTSaQcJjaW71Y0';
const H = { 'Authorization': 'Bearer ' + TOKEN };
const BASE = 'http://localhost:4001/api';

async function t(label, url, expectStatus = 200, expectSuccess = true) {
  const r = await fetch(BASE + url, { headers: H });
  const j = await r.json();
  const ok = r.status === expectStatus && j.success === expectSuccess;
  console.log(ok ? '✅' : '❌', label, '→', r.status, j.message || (j.success ? 'ok' : 'failed'));
}

console.log('\n=== Reports SQL Injection Fix Tests ===\n');
await t('period=30 (default)',          '/reports?period=30');
await t('period=7',                     '/reports?period=7');
await t('period clamped (99999999)',    '/reports?period=99999999');
await t('valid date_from/to',          '/reports?date_from=2026-01-01&date_to=2026-02-25');
await t('invalid date (slashes)',      '/reports?date_from=01/01/2026&date_to=02/25/2026', 400, false);
await t('injection in date_from',      '/reports?date_from=2026-01-01%27%20OR%20%271%27%3D%271&date_to=2026-02-25', 400, false);
await t('injection in period (NaN)',   '/reports?period=abc');
console.log('\nDone!');
