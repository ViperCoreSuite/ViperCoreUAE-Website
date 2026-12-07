import { describe, it, expect } from 'vitest';
import worker from '../src/index';
import { makeEnv, seedKey, seedRelease, seedDownloadKey, post, get, tenantPayload } from './harness.mjs';

const KEY = 'ABCDE-FGHIJ-KLMNO-PQRST-UVWXY';

describe('customer onboarding — activation', () => {
  it('activates a valid key: creates tenant, admin, device, and the subscription on the key', async () => {
    const { env, restaurant } = makeEnv();
    seedKey(restaurant, KEY);

    const { status, body } = await post(worker, env, 'initialize-tenant', tenantPayload('restaurant', KEY));
    expect(status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.tenant.tenant_id).toBe('tenant-restaurant-1');
    expect(body.adminUser.username).toBe('admin');

    // Key is now consumed.
    const key = restaurant.prepare('SELECT status FROM activation_keys WHERE key_code = ?').get(KEY);
    expect(key.status).toBe('used');

    // The subscription the key was sold with starts (default: monthly).
    const tenant = restaurant.prepare("SELECT id FROM tenants WHERE tenant_id = 'tenant-restaurant-1'").get();
    const sub = restaurant.prepare('SELECT status, plan_name FROM tenant_subscriptions WHERE tenant_id = ?').get(tenant.id);
    expect(sub.status).toBe('active');
    expect(sub.plan_name).toBe('monthly');
  });

  it('rejects a malformed activation key (400)', async () => {
    const { env } = makeEnv();
    const { status, body } = await post(worker, env, 'initialize-tenant', tenantPayload('restaurant', 'not-a-key'));
    expect(status).toBe(400);
    expect(body.success).toBe(false);
  });

  it('rejects reusing an already-used key (409)', async () => {
    const { env, restaurant } = makeEnv();
    seedKey(restaurant, KEY);
    await post(worker, env, 'initialize-tenant', tenantPayload('restaurant', KEY));
    const second = await post(worker, env, 'initialize-tenant', tenantPayload('restaurant', KEY, { tenantId: 'tenant-restaurant-2', appInstanceId: 'device-2' }));
    expect(second.status).toBe(409);
  });

  it('idempotent retry: same installation re-activating with its own consumed key succeeds', async () => {
    // Scenario: worker activation succeeded but the app's LOCAL persistence failed;
    // the customer retries with the same key from the same appInstanceId. Must not brick.
    const { env, restaurant } = makeEnv();
    seedKey(restaurant, KEY);
    const first = await post(worker, env, 'initialize-tenant', tenantPayload('restaurant', KEY));
    expect(first.status).toBe(200);

    const retry = await post(worker, env, 'initialize-tenant', tenantPayload('restaurant', KEY));
    expect(retry.status).toBe(200);
    expect(retry.body.success).toBe(true);
    expect(retry.body.idempotentRetry).toBe(true);
    expect(retry.body.tenant.tenant_id).toBe('tenant-restaurant-1');
    expect(retry.body.adminUser.username).toBe('admin');

    // No duplicate tenant was created.
    const n = restaurant.prepare('SELECT COUNT(*) AS n FROM tenants').get();
    expect(n.n).toBe(1);
  });

  it('rejects a request with no/invalid product (400)', async () => {
    const { env, restaurant } = makeEnv();
    seedKey(restaurant, KEY);
    const { status, body } = await post(worker, env, 'initialize-tenant', tenantPayload('', KEY));
    expect(status).toBe(400);
    expect(String(body.message)).toMatch(/product/i);
  });

  it('rejects a too-short PIN and a weak admin password', async () => {
    const { env, restaurant } = makeEnv();
    seedKey(restaurant, KEY);
    const badPin = await post(worker, env, 'initialize-tenant', tenantPayload('restaurant', KEY, { masterPin: '12' }));
    expect(badPin.status).toBe(400);
    seedKey(restaurant, 'AAAAA-BBBBB-CCCCC-DDDDD-EEEEE');
    const badPw = await post(worker, env, 'initialize-tenant', tenantPayload('restaurant', 'AAAAA-BBBBB-CCCCC-DDDDD-EEEEE', { adminPassword: '123' }));
    expect(badPw.status).toBe(400);
  });
});

describe('editions are isolated', () => {
  it('a restaurant activation is invisible to the retail database', async () => {
    const { env, restaurant } = makeEnv();
    seedKey(restaurant, KEY);
    await post(worker, env, 'initialize-tenant', tenantPayload('restaurant', KEY));

    // Same tenantId, but asking as retail → not found (separate DB).
    const { status } = await post(worker, env, 'check-update', {
      product: 'retail',
      tenantId: 'tenant-restaurant-1',
      appInstanceId: 'device-1',
      currentVersion: '1.0.0',
    });
    expect(status).toBe(404);
  });

  it('the same key code can be issued independently per edition', async () => {
    const { env, restaurant, retail } = makeEnv();
    seedKey(restaurant, KEY);
    seedKey(retail, KEY);
    const r1 = await post(worker, env, 'initialize-tenant', tenantPayload('restaurant', KEY));
    const r2 = await post(worker, env, 'initialize-tenant', tenantPayload('retail', KEY, { tenantId: 'tenant-retail-1' }));
    expect(r1.body.success).toBe(true);
    expect(r2.body.success).toBe(true);
  });
});

describe('subscription-status', () => {
  it('reports the subscription the key started, with remaining days', async () => {
    const { env, restaurant } = makeEnv();
    seedKey(restaurant, KEY);
    await post(worker, env, 'initialize-tenant', tenantPayload('restaurant', KEY));

    const { status, body } = await post(worker, env, 'subscription-status', {
      product: 'restaurant',
      tenantId: 'tenant-restaurant-1',
    });
    expect(status).toBe(200);
    expect(body.subscription.status).toBe('active');
    expect(body.subscription.remainingDays).toBeGreaterThanOrEqual(29);
    expect(body.subscription.remainingDays).toBeLessThanOrEqual(30);
  });
});

async function activate(env: any, db: any, product = 'restaurant') {
  seedKey(db, KEY);
  await post(worker, env, 'initialize-tenant', tenantPayload(product, KEY));
}

describe('check-update — subscription-gated updates', () => {
  it('reports no update when none is configured (app still works)', async () => {
    const { env, restaurant } = makeEnv();
    await activate(env, restaurant);
    const { status, body } = await post(worker, env, 'check-update', {
      product: 'restaurant', tenantId: 'tenant-restaurant-1', appInstanceId: 'device-1', currentVersion: '1.0.0',
    });
    expect(status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.updateAvailable).toBe(false);
  });

  it('offers a newer version while maintenance is active', async () => {
    const { env, restaurant } = makeEnv();
    await activate(env, restaurant);
    seedRelease(restaurant, { version: '1.1.0' });
    const { body } = await post(worker, env, 'check-update', {
      product: 'restaurant', tenantId: 'tenant-restaurant-1', appInstanceId: 'device-1', currentVersion: '1.0.0',
    });
    expect(body.updateAvailable).toBe(true);
    expect(body.latestVersion).toBe('1.1.0');
    expect(body.updatesEntitled).toBe(true);
    expect(body.downloadUrl).toBeTruthy();
    // Regression guard: the download URL must be the worker's own R2-streaming
    // /download route, NOT the stale app_releases.download_url column the CI
    // pipeline writes (https://vipercore.app/api/download/... — a dead path on
    // the now-static site). See buildDownloadUrl() in the worker.
    expect(body.downloadUrl).toContain('/download/restaurant/');
    expect(body.downloadUrl).not.toContain('/api/download/');
    expect(body.downloadUrl).not.toContain('vipercore.app');
  });

  it('recomputes the download URL even when the stored column is a dead /api/download link, and it streams from R2', async () => {
    const { env, restaurant, r2Restaurant } = makeEnv();
    await activate(env, restaurant);
    const fileName = 'ViperCore-Restaurant-setup-1.1.0.exe';
    // Seed exactly the broken shape observed in production D1.
    seedRelease(restaurant, {
      version: '1.1.0',
      fileName,
      downloadUrl: `https://vipercore.app/api/download/restaurant/${fileName}`,
    });
    // Put the actual installer bytes in R2 so the recomputed URL can serve them.
    r2Restaurant.put(`releases/${fileName}`, new Uint8Array([1, 2, 3, 4, 5]));

    const { body } = await post(worker, env, 'check-update', {
      product: 'restaurant', tenantId: 'tenant-restaurant-1', appInstanceId: 'device-1', currentVersion: '1.0.0',
    });
    expect(body.updateAvailable).toBe(true);
    // Base path is the worker's own /download route; check-update appends a
    // short-lived ?token= so the gated route lets the (entitled) app through.
    expect(body.downloadUrl).toContain(`/download/restaurant/${fileName}`);
    expect(body.downloadUrl).toContain('token=');

    // The tokened URL must actually stream the installer from R2 through the gate
    // (this is the exact fetch the desktop updateService performs).
    const dl = await worker.fetch(new Request(body.downloadUrl, { method: 'GET' }), env as any);
    expect(dl.status).toBe(200);
    expect(new Uint8Array(await dl.arrayBuffer()).length).toBe(5);
  });

  it('withholds the update but does NOT lock the app when maintenance has lapsed', async () => {
    const { env, restaurant } = makeEnv();
    await activate(env, restaurant);
    seedRelease(restaurant, { version: '1.1.0' });
    // Expire the maintenance plan.
    const tenant = restaurant.prepare("SELECT id FROM tenants WHERE tenant_id = 'tenant-restaurant-1'").get();
    restaurant.prepare("UPDATE tenant_subscriptions SET expires_at = datetime('now','-1 day') WHERE tenant_id = ?").run(tenant.id);

    const { status, body } = await post(worker, env, 'check-update', {
      product: 'restaurant', tenantId: 'tenant-restaurant-1', appInstanceId: 'device-1', currentVersion: '1.0.0',
    });
    expect(status).toBe(200);           // not a lockout
    expect(body.success).toBe(true);
    expect(body.updateAvailable).toBe(false);
    expect(body.maintenanceExpired).toBe(true);
    expect(body.updatesEntitled).toBe(false);
  });

  it('reports already-on-latest when versions match', async () => {
    const { env, restaurant } = makeEnv();
    await activate(env, restaurant);
    seedRelease(restaurant, { version: '1.0.0' });
    const { body } = await post(worker, env, 'check-update', {
      product: 'restaurant', tenantId: 'tenant-restaurant-1', appInstanceId: 'device-1', currentVersion: '1.0.0',
    });
    expect(body.updateAvailable).toBe(false);
  });
});

describe('admin password recovery + brute-force lockout', () => {
  it('recovers the password with the correct master PIN', async () => {
    const { env, restaurant } = makeEnv();
    await activate(env, restaurant);
    const { status, body } = await post(worker, env, 'admin-reset-password-self', {
      product: 'restaurant', tenantId: 'tenant-restaurant-1', adminUsername: 'admin', masterPin: '1234', newPassword: 'newsecret1',
    });
    expect(status).toBe(200);
    expect(body.success).toBe(true);
  });

  it('locks out after repeated wrong PINs (429)', async () => {
    const { env, restaurant } = makeEnv();
    await activate(env, restaurant);
    let last;
    for (let i = 0; i < 5; i++) {
      last = await post(worker, env, 'admin-reset-password-self', {
        product: 'restaurant', tenantId: 'tenant-restaurant-1', adminUsername: 'admin', masterPin: '0000', newPassword: 'newsecret1',
      });
      expect(last.status).toBe(401);
    }
    // 6th attempt is now locked out — even the correct PIN is refused.
    const locked = await post(worker, env, 'admin-reset-password-self', {
      product: 'restaurant', tenantId: 'tenant-restaurant-1', adminUsername: 'admin', masterPin: '1234', newPassword: 'newsecret1',
    });
    expect(locked.status).toBe(429);
  });
});

describe('public release routes (website download page)', () => {
  it('latest-release: reports no release when none is published', async () => {
    const { env } = makeEnv();
    const { status, body } = await get(worker, env, 'latest-release?product=restaurant');
    expect(status).toBe(200);
    expect(body.available).toBe(false);
  });

  it('latest-release: returns version + a worker download URL', async () => {
    const { env, restaurant } = makeEnv();
    seedRelease(restaurant, { version: '1.2.0' });
    const { status, body } = await get(worker, env, 'latest-release?product=restaurant');
    expect(status).toBe(200);
    expect(body.available).toBe(true);
    expect(body.version).toBe('1.2.0');
    expect(body.downloadUrl).toContain('/download/restaurant/');
  });

  it('latest-release: 400 on unknown product', async () => {
    const { env } = makeEnv();
    expect((await get(worker, env, 'latest-release?product=bogus')).status).toBe(400);
  });

  it('latest-release: accepts legacy ?app= param', async () => {
    const { env, retail } = makeEnv();
    seedRelease(retail, { version: '2.0.0' });
    const { body } = await get(worker, env, 'latest-release?app=retail');
    expect(body.version).toBe('2.0.0');
  });

  it('download: streams the installer from R2 with attachment headers (with a valid key)', async () => {
    const { env, restaurant, r2Restaurant } = makeEnv();
    seedRelease(restaurant, { version: '1.0.0', fileName: 'ViperCore-Restaurant-setup-1.0.0.exe' });
    seedDownloadKey(restaurant, { keyCode: 'DLK-1', product: 'restaurant' }); // NULL version -> latest
    r2Restaurant.put('releases/ViperCore-Restaurant-setup-1.0.0.exe', new Uint8Array([1, 2, 3, 4, 5]));
    const res = await worker.fetch(
      new Request('https://worker.test/download/restaurant/ViperCore-Restaurant-setup-1.0.0.exe?key=DLK-1', { method: 'GET' }),
      env as any
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Disposition')).toContain('attachment');
    expect(res.headers.get('Content-Length')).toBe('5');
    expect(new Uint8Array(await res.arrayBuffer()).length).toBe(5);
  });

  it('download: 404 when the file is not in the bucket (auth passes first)', async () => {
    const { env, restaurant } = makeEnv();
    seedRelease(restaurant, { version: '1.0.0', fileName: 'missing.exe' }); // key resolves to this file...
    seedDownloadKey(restaurant, { keyCode: 'DLK-1', product: 'restaurant' });
    expect((await get(worker, env, 'download/restaurant/missing.exe?key=DLK-1')).status).toBe(404); // ...but it's not in R2
  });

  it('download: 400 on a path-traversal / bad filename', async () => {
    const { env } = makeEnv();
    expect((await get(worker, env, 'download/restaurant/..%2f..%2fsecret')).status).toBe(400);
  });

  it('download: 400 on unknown product', async () => {
    const { env } = makeEnv();
    expect((await get(worker, env, 'download/bogus/x.exe')).status).toBe(400);
  });
});

describe('download-key gating', () => {
  const FILE = 'ViperCore-Restaurant-setup-1.1.0.exe';

  it('download: 401 with NO key or token (not a free public download)', async () => {
    const { env, r2Restaurant } = makeEnv();
    r2Restaurant.put(`releases/${FILE}`, new Uint8Array([1, 2, 3]));
    expect((await get(worker, env, `download/restaurant/${FILE}`)).status).toBe(401);
  });

  it('download: 401 with an unknown key', async () => {
    const { env, r2Restaurant } = makeEnv();
    r2Restaurant.put(`releases/${FILE}`, new Uint8Array([1, 2, 3]));
    expect((await get(worker, env, `download/restaurant/${FILE}?key=NOPE`)).status).toBe(401);
  });

  it('download: 401 with a revoked key', async () => {
    const { env, restaurant, r2Restaurant } = makeEnv();
    seedDownloadKey(restaurant, { keyCode: 'DLK-REV', product: 'restaurant', status: 'revoked' });
    r2Restaurant.put(`releases/${FILE}`, new Uint8Array([1, 2, 3]));
    expect((await get(worker, env, `download/restaurant/${FILE}?key=DLK-REV`)).status).toBe(401);
  });

  it('download: 401 when a restaurant key is used against the retail edition', async () => {
    const { env, restaurant, r2Retail } = makeEnv();
    seedDownloadKey(restaurant, { keyCode: 'DLK-R', product: 'restaurant' });
    r2Retail.put(`releases/${FILE}`, new Uint8Array([1, 2, 3]));
    // Key lives only in the restaurant DB, so it does not authorize a retail download.
    expect((await get(worker, env, `download/retail/${FILE}?key=DLK-R`)).status).toBe(401);
  });

  it('download: a valid key streams the file AND increments its usage counter', async () => {
    const { env, restaurant, r2Restaurant } = makeEnv();
    seedRelease(restaurant, { version: '1.1.0', fileName: FILE });
    seedDownloadKey(restaurant, { keyCode: 'DLK-OK', product: 'restaurant' });
    r2Restaurant.put(`releases/${FILE}`, new Uint8Array([9, 9, 9, 9]));
    const res = await worker.fetch(new Request(`https://worker.test/download/restaurant/${FILE}?key=DLK-OK`, { method: 'GET' }), env as any);
    expect(res.status).toBe(200);
    expect(new Uint8Array(await res.arrayBuffer()).length).toBe(4);
    const row = restaurant.prepare("SELECT download_count FROM download_keys WHERE key_code = 'DLK-OK'").get();
    expect(row.download_count).toBe(1);
  });

  it('download: a version-pinned key can fetch ONLY its version, not another build', async () => {
    const { env, restaurant, r2Restaurant } = makeEnv();
    seedRelease(restaurant, { version: '1.0.0', fileName: 'ViperCore-Restaurant-setup-1.0.0.exe' });
    seedRelease(restaurant, { version: '1.1.0', fileName: 'ViperCore-Restaurant-setup-1.1.0.exe' });
    seedDownloadKey(restaurant, { keyCode: 'DLK-PIN', product: 'restaurant', version: '1.0.0' });
    r2Restaurant.put('releases/ViperCore-Restaurant-setup-1.0.0.exe', new Uint8Array([1, 1]));
    r2Restaurant.put('releases/ViperCore-Restaurant-setup-1.1.0.exe', new Uint8Array([2, 2]));
    // Its own pinned build: allowed.
    expect((await get(worker, env, 'download/restaurant/ViperCore-Restaurant-setup-1.0.0.exe?key=DLK-PIN')).status).toBe(200);
    // A different (newer) build with the same key: refused, even though the file exists.
    expect((await get(worker, env, 'download/restaurant/ViperCore-Restaurant-setup-1.1.0.exe?key=DLK-PIN')).status).toBe(401);
  });

  it('download: a recalled (active=0) latest build is no longer served to a latest key', async () => {
    const { env, restaurant, r2Restaurant } = makeEnv();
    seedRelease(restaurant, { version: '1.1.0', fileName: FILE });
    seedDownloadKey(restaurant, { keyCode: 'DLK-LAT', product: 'restaurant' }); // NULL = latest
    r2Restaurant.put(`releases/${FILE}`, new Uint8Array([5, 5, 5]));
    expect((await get(worker, env, `download/restaurant/${FILE}?key=DLK-LAT`)).status).toBe(200);
    // Recall the build.
    restaurant.prepare("UPDATE app_releases SET active = 0 WHERE version = '1.1.0'").run();
    expect((await get(worker, env, `download/restaurant/${FILE}?key=DLK-LAT`)).status).toBe(401);
  });

  it('download: rejects a tampered/expired token', async () => {
    const { env, r2Restaurant } = makeEnv();
    r2Restaurant.put(`releases/${FILE}`, new Uint8Array([1, 2, 3]));
    expect((await get(worker, env, `download/restaurant/${FILE}?token=9999999999999.deadbeef`)).status).toBe(401);
  });

  it('verify-download-key: a version-pinned key returns that edition + installer + keyed URL', async () => {
    const { env, restaurant } = makeEnv();
    seedRelease(restaurant, { version: '1.0.0' });
    seedRelease(restaurant, { version: '1.1.0' });
    seedDownloadKey(restaurant, { keyCode: 'DLK-V', product: 'restaurant', version: '1.0.0' });
    const { status, body } = await post(worker, env, 'verify-download-key', { downloadKey: 'DLK-V' });
    expect(status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.product).toBe('restaurant');
    expect(body.version).toBe('1.0.0'); // pinned version, not the newer 1.1.0
    expect(body.downloadUrl).toContain('/download/restaurant/');
    expect(body.downloadUrl).toContain('key=DLK-V');
  });

  it('verify-download-key: a NULL-version key serves the latest active release', async () => {
    const { env, retail } = makeEnv();
    seedRelease(retail, { version: '2.0.0' });
    seedRelease(retail, { version: '2.1.0' });
    seedDownloadKey(retail, { keyCode: 'DLK-LATEST', product: 'retail', version: null });
    const { body } = await post(worker, env, 'verify-download-key', { downloadKey: 'DLK-LATEST' });
    expect(body.success).toBe(true);
    expect(body.product).toBe('retail');
    expect(body.version).toBe('2.1.0'); // latest
  });

  it('verify-download-key: 403 for an unknown or revoked key', async () => {
    const { env, restaurant } = makeEnv();
    seedDownloadKey(restaurant, { keyCode: 'DLK-REV', product: 'restaurant', status: 'revoked' });
    expect((await post(worker, env, 'verify-download-key', { downloadKey: 'DLK-REV' })).status).toBe(403);
    expect((await post(worker, env, 'verify-download-key', { downloadKey: 'ghost' })).status).toBe(403);
  });

  it('verify-download-key: 404 when the pinned version has no release', async () => {
    const { env, restaurant } = makeEnv();
    seedDownloadKey(restaurant, { keyCode: 'DLK-NOVER', product: 'restaurant', version: '9.9.9' });
    expect((await post(worker, env, 'verify-download-key', { downloadKey: 'DLK-NOVER' })).status).toBe(404);
  });

  it('verify-download-key: end-to-end — the returned URL actually downloads', async () => {
    const { env, restaurant, r2Restaurant } = makeEnv();
    seedRelease(restaurant, { version: '1.1.0', fileName: FILE });
    seedDownloadKey(restaurant, { keyCode: 'DLK-E2E', product: 'restaurant', version: '1.1.0' });
    r2Restaurant.put(`releases/${FILE}`, new Uint8Array([7, 7, 7, 7, 7, 7]));
    const { body } = await post(worker, env, 'verify-download-key', { downloadKey: 'DLK-E2E' });
    const dl = await worker.fetch(new Request(body.downloadUrl, { method: 'GET' }), env as any);
    expect(dl.status).toBe(200);
    expect(new Uint8Array(await dl.arrayBuffer()).length).toBe(6);
  });
});

describe('transport', () => {
  it('handles CORS preflight', async () => {
    const { env } = makeEnv();
    const res = await worker.fetch(new Request('https://worker.test/check-update', { method: 'OPTIONS' }), env as any);
    expect(res.status).toBe(200);
    expect(res.headers.get('Access-Control-Allow-Methods')).toContain('POST');
  });

  it('returns 404 for an unknown GET path', async () => {
    const { env } = makeEnv();
    const res = await worker.fetch(new Request('https://worker.test/check-update', { method: 'GET' }), env as any);
    expect(res.status).toBe(404);
  });

  it('rejects unsupported methods (405)', async () => {
    const { env } = makeEnv();
    const res = await worker.fetch(new Request('https://worker.test/check-update', { method: 'DELETE' }), env as any);
    expect(res.status).toBe(405);
  });
});
