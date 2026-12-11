#!/usr/bin/env node
// Take on a customer by hand, without Razorpay (they paid you by UPI, cash or
// bank transfer). Uses your own `wrangler login`, so no API token is needed.
//
//   node scripts/customer.mjs issue --days 30 --notes "Cafe Aroma, paid UPI 11 Dec"
//       Prints a download key and an activation key. --days is the period paid
//       for (30 = a month, 365 = a year). --tills N allows more than one till.
//
//   node scripts/customer.mjs list
//       Every customer with their plan, status and paid-until date.
//
//   node scripts/customer.mjs extend --tenant "Cafe Aroma" --days 30
//       Adds days after a renewal. --tenant takes the tenant id or part of the
//       business name; it must match exactly one customer. The till picks the
//       new date up the next time it is online.
//
// Add --product india-retail (default india-restaurant) for another edition,
// and --local to work on the `wrangler dev` database instead of the live one.
import { spawnSync } from 'node:child_process';
import { randomInt } from 'node:crypto';

const args = process.argv.slice(2);
const command = args[0];
const flag = (name) => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? undefined : args[i + 1];
};
const has = (name) => args.includes(`--${name}`);

const DATABASES = {
  'india-restaurant': 'vipercore-releases-india-restaurant',
  'india-retail': 'vipercore-releases-india-retail',
  restaurant: 'vipercore-releases-uae-restaurant',
  retail: 'vipercore-releases-uae-retail',
};
const product = flag('product') || 'india-restaurant';
const database = DATABASES[product];
if (!database) fail(`Unknown --product "${product}". Use one of: ${Object.keys(DATABASES).join(', ')}`);

function fail(message) {
  console.error(message);
  process.exit(1);
}

// Values are embedded as SQL string literals, so quote them properly.
const sql = (v) => `'${String(v).replace(/'/g, "''")}'`;

function query(statement) {
  const res = spawnSync(
    'npx',
    ['wrangler', 'd1', 'execute', database, has('local') ? '--local' : '--remote', '--json', '--command', `"${statement.replace(/"/g, '\\"')}"`],
    { encoding: 'utf8', shell: true }
  );
  const out = res.stdout || '';
  try {
    const parsed = JSON.parse(out.slice(out.indexOf('[')));
    if (!parsed[0]?.success) throw new Error(JSON.stringify(parsed));
    return parsed[parsed.length - 1].results || [];
  } catch (e) {
    fail(`The database command failed.\n${(res.stderr || out || e.message).trim().slice(0, 800)}`);
  }
}

// Same shape and alphabet as the keys the Worker issues after a Razorpay signup.
const CHARSET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const group = (n = 5) => Array.from({ length: n }, () => CHARSET[randomInt(CHARSET.length)]).join('');
const positiveInt = (value, name, max) => {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > max) fail(`--${name} must be a whole number from 1 to ${max}.`);
  return n;
};

if (command === 'issue') {
  const days = positiveInt(flag('days') ?? 30, 'days', 3660);
  const tills = positiveInt(flag('tills') ?? 1, 'tills', 100);
  const plan = days >= 360 ? 'yearly' : 'monthly';
  const notes = flag('notes') || 'Issued by hand';
  const activationKey = [group(), group(), group(), group(), group()].join('-');
  const downloadKey = ['DL' + group(3), group(), group(), group(), group()].join('-');
  query(
    `INSERT INTO activation_keys (key_code, status, plan_name, period_days, max_devices, notes) VALUES (${sql(activationKey)}, 'available', ${sql(plan)}, ${days}, ${tills}, ${sql(notes)}); ` +
      `INSERT INTO download_keys (key_code, product, version, status, notes) VALUES (${sql(downloadKey)}, ${sql(product)}, NULL, 'active', ${sql(notes)});`
  );
  console.log(`Edition:        ${product}${has('local') ? ' (local test database)' : ''}`);
  console.log(`Paid period:    ${days} days from the day they activate, ${tills} till${tills > 1 ? 's' : ''}`);
  console.log(`Download key:   ${downloadKey}`);
  console.log(`Activation key: ${activationKey}`);
  console.log('Send both to the customer. The download key works on the website download page.');
} else if (command === 'list') {
  const rows = query(
    `SELECT t.tenant_id, t.tenant_name, t.contact_phone, s.plan_name, s.status, s.expires_at, s.max_devices FROM tenants t LEFT JOIN tenant_subscriptions s ON s.tenant_id = t.id ORDER BY s.expires_at`
  );
  if (!rows.length) console.log('No customers have activated yet.');
  for (const r of rows) {
    console.log(`${r.tenant_name || '(no name)'}  |  ${r.contact_phone || '-'}  |  ${r.plan_name || '-'} ${r.status || '-'}  |  paid until ${r.expires_at || '-'} UTC  |  ${r.tenant_id}`);
  }
} else if (command === 'extend') {
  const days = positiveInt(flag('days'), 'days', 3660);
  const who = flag('tenant');
  if (!who) fail('Give --tenant: the tenant id or part of the business name.');
  const matches = query(`SELECT id, tenant_id, tenant_name FROM tenants WHERE tenant_id = ${sql(who)} OR tenant_name LIKE ${sql(`%${who}%`)}`);
  if (matches.length !== 1) {
    fail(matches.length ? `"${who}" matches ${matches.length} customers: ${matches.map((m) => m.tenant_name).join(', ')}. Be more specific.` : `No customer matches "${who}".`);
  }
  const id = Number(matches[0].id);
  // Days are added after the current paid-until date, or from now if it has passed.
  query(
    `UPDATE tenant_subscriptions SET status = 'active', grace_until = NULL, plan_name = CASE WHEN ${days} >= 360 THEN 'yearly' ELSE plan_name END, ` +
      `expires_at = datetime(CASE WHEN expires_at IS NULL OR expires_at < datetime('now') THEN datetime('now') ELSE expires_at END, '+${days} days'), updated_at = datetime('now') WHERE tenant_id = ${id}`
  );
  const [after] = query(`SELECT status, expires_at FROM tenant_subscriptions WHERE tenant_id = ${id}`);
  if (!after) fail(`${matches[0].tenant_name} has no subscription row to extend.`);
  console.log(`${matches[0].tenant_name}: ${after.status}, paid until ${after.expires_at} UTC`);
} else {
  fail('Usage: node scripts/customer.mjs issue|list|extend [options]. See the top of this file.');
}
