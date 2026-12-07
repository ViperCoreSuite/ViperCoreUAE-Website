// Test harness: a minimal D1Database shim backed by node:sqlite (built into
// Node 22), plus helpers to build fresh per-edition databases and drive the
// real worker fetch() handler. This exercises the full licensing/onboarding
// backend without deploying to Cloudflare.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';

// node:sqlite is a very new built-in that Vite's resolver doesn't recognise;
// load it through Node's real require to bypass the bundler.
const nodeRequire = createRequire(import.meta.url);
const { DatabaseSync } = nodeRequire('node:sqlite');

const __dirname = dirname(fileURLToPath(import.meta.url));
const siteRoot = join(__dirname, '..', '..');

class D1Prepared {
  constructor(db, sql, params = []) {
    this.db = db;
    this.sql = sql;
    this.params = params;
  }
  bind(...params) {
    return new D1Prepared(this.db, this.sql, params);
  }
  async first() {
    const row = this.db.prepare(this.sql).get(...this.params);
    return row === undefined ? null : row;
  }
  async run() {
    const info = this.db.prepare(this.sql).run(...this.params);
    return { success: true, meta: { changes: info.changes, last_row_id: Number(info.lastInsertRowid) } };
  }
  async all() {
    return { results: this.db.prepare(this.sql).all(...this.params), success: true };
  }
}

class D1Shim {
  constructor(db) {
    this.db = db;
  }
  prepare(sql) {
    return new D1Prepared(this.db, sql);
  }
}

function freshDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(join(siteRoot, 'schema-full.sql'), 'utf8'));
  db.exec(readFileSync(join(siteRoot, 'schema.sql'), 'utf8'));
  return db;
}

// Minimal R2Bucket stand-in: only the `.get(key)` the worker uses.
class R2Mock {
  constructor() {
    this.objects = new Map();
    this.meta = new Map();
  }
  put(key, bytes, opts) {
    const value = bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : bytes;
    this.objects.set(key, value);
    this.meta.set(key, { customMetadata: opts?.customMetadata || {}, uploaded: new Date() });
    return Promise.resolve({ key });
  }
  async get(key) {
    const v = this.objects.get(key);
    if (!v) return null;
    return { body: v, size: v.length, httpEtag: '"test-etag"', customMetadata: this.meta.get(key)?.customMetadata || {} };
  }
  async list({ prefix = '' } = {}) {
    const objects = [...this.objects.entries()]
      .filter(([k]) => k.startsWith(prefix))
      .map(([key, v]) => ({ key, size: v.length, uploaded: this.meta.get(key)?.uploaded || new Date() }));
    return { objects, truncated: false };
  }
  async delete(keys) {
    for (const k of [].concat(keys)) {
      this.objects.delete(k);
      this.meta.delete(k);
    }
  }
}

/**
 * Build a worker Env with independent databases + R2 buckets for all four
 * shipping editions (UAE restaurant/retail, India restaurant/retail).
 */
export function makeEnv() {
  const restaurant = freshDb();
  const retail = freshDb();
  const indiaRestaurant = freshDb();
  const indiaRetail = freshDb();
  const r2Restaurant = new R2Mock();
  const r2Retail = new R2Mock();
  const r2IndiaRestaurant = new R2Mock();
  const r2IndiaRetail = new R2Mock();
  const env = {
    DB_RESTAURANT: new D1Shim(restaurant),
    DB_RETAIL: new D1Shim(retail),
    DB_INDIA_RESTAURANT: new D1Shim(indiaRestaurant),
    DB_INDIA_RETAIL: new D1Shim(indiaRetail),
    R2_RESTAURANT: r2Restaurant,
    R2_RETAIL: r2Retail,
    R2_INDIA_RESTAURANT: r2IndiaRestaurant,
    R2_INDIA_RETAIL: r2IndiaRetail,
    ALLOWED_ORIGIN: '*',
    DOWNLOAD_TOKEN_SECRET: 'test-download-secret',
  };
  return {
    env,
    restaurant,
    retail,
    indiaRestaurant,
    indiaRetail,
    r2Restaurant,
    r2Retail,
    r2IndiaRestaurant,
    r2IndiaRetail,
  };
}

/** Seed an active download key into a raw db handle (defaults to latest version). */
export function seedDownloadKey(db, { keyCode, product, version = null, status = 'active' }) {
  db.prepare('INSERT INTO download_keys (key_code, product, version, status) VALUES (?, ?, ?, ?)').run(keyCode, product, version, status);
}

/** GET helper returning { status, headers, body }. */
export async function get(worker, env, path) {
  const res = await worker.fetch(new Request(`https://worker.test/${path}`, { method: 'GET' }), env);
  const ct = res.headers.get('Content-Type') || '';
  const body = ct.includes('application/json') ? await res.json() : await res.text();
  return { status: res.status, headers: res.headers, body };
}

/** Seed an available activation key into a raw db handle. */
export function seedKey(db, keyCode) {
  db.prepare("INSERT INTO activation_keys (key_code, status) VALUES (?, 'available')").run(keyCode);
}

/** Seed an active stable release into a raw db handle. */
export function seedRelease(db, { version, mandatory = 0, rollout = 100, downloadUrl, fileName } = {}) {
  const file = fileName || `ViperCore-${version}.exe`;
  // Default the stored download_url to the stale/broken shape the CI pipeline
  // has historically written, so tests prove the worker ignores it and
  // recomputes a working URL rather than passing this through.
  const storedUrl = downloadUrl ?? `https://vipercore.app/api/download/x/${file}`;
  db.prepare(
    `INSERT INTO app_releases (channel, platform, arch, version, file_name, sha256, mandatory, rollout_percent, download_url, active, published_at)
     VALUES ('stable', 'win32', 'x64', ?, ?, 'abc', ?, ?, ?, 1, datetime('now'))`
  ).run(version, file, mandatory, rollout, storedUrl);
}

/** POST a JSON body to a worker route and return { status, body }. */
export async function post(worker, env, path, payload) {
  const res = await worker.fetch(
    new Request(`https://worker.test/${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),
    env
  );
  let body = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  return { status: res.status, body };
}

/** A valid initialize-tenant payload for a given product + key. */
export function tenantPayload(product, activationKey, overrides = {}) {
  return {
    product,
    activationKey,
    tenantId: `tenant-${product}-1`,
    tenantName: 'Test Business',
    tenantLocation: 'Dubai',
    contactName: 'Owner',
    contactPhone: '+971500000000',
    contactEmail: 'owner@example.com',
    contactAddress: 'Dubai, UAE',
    appInstanceId: 'device-1',
    appVersion: '1.0.0',
    platform: 'win32',
    arch: 'x64',
    masterPin: '1234',
    adminName: 'Admin User',
    adminUsername: 'admin',
    adminPassword: 'secret123',
    ...overrides,
  };
}
