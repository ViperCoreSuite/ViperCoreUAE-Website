/**
 * Cloud backup (R2), authenticated by the till's licence lease.
 *
 *   PUT  /cloud/backup?product=…        body: the encrypted database; header
 *                                        X-VC-Key: the database key sealed with
 *                                        the owner's recovery code (opaque here)
 *   GET  /cloud/backups?product=…       list this tenant's backups
 *   GET  /cloud/backup/<date>?product=… download one (body + X-VC-Key)
 *
 * The Worker never sees anything it can decrypt: the database is SQLCipher-
 * encrypted and its key is sealed client-side with a code only the owner has.
 * One backup per day per tenant (same day overwrites), newest KEEP kept.
 */
import { authTill, CloudError, type CloudEnv } from "./cloud";

export const KEEP = 14;
const MAX_BYTES = 90 * 1024 * 1024;

function leaseFrom(request: Request) {
  return (request.headers.get("Authorization") || "").replace(/^Lease\s+/i, "");
}

const prefix = (tenantRowId: number) => `backups/${tenantRowId}/`;

export async function putBackup(request: Request, db: D1Database, bucket: R2Bucket | null, env: CloudEnv, product: string) {
  const { tenantRowId, till } = await authTill(db, env, product, leaseFrom(request));
  if (!bucket) throw new CloudError("Backups are not available for this edition.", 503);
  const sealedKey = request.headers.get("X-VC-Key") || "";
  if (!sealedKey || sealedKey.length > 2000) throw new CloudError("Missing sealed key.");
  const body = await request.arrayBuffer();
  if (!body.byteLength) throw new CloudError("Empty backup.");
  if (body.byteLength > MAX_BYTES) throw new CloudError("Backup is too large for cloud backup.", 413);
  const date = new Date().toISOString().slice(0, 10);
  await bucket.put(`${prefix(tenantRowId)}${date}.vcb`, body, {
    customMetadata: { sealedKey, till, createdAt: new Date().toISOString() },
  });
  // Keep the newest KEEP days.
  const listed = await bucket.list({ prefix: prefix(tenantRowId) });
  const keys = (listed.objects || []).map((o) => o.key).sort();
  const stale = keys.slice(0, Math.max(0, keys.length - KEEP));
  if (stale.length) await bucket.delete(stale);
  return { success: true, date, size: body.byteLength, kept: Math.min(keys.length, KEEP) };
}

export async function listBackups(request: Request, db: D1Database, bucket: R2Bucket | null, env: CloudEnv, product: string) {
  const { tenantRowId } = await authTill(db, env, product, leaseFrom(request));
  if (!bucket) return { success: true, backups: [] };
  const listed = await bucket.list({ prefix: prefix(tenantRowId) });
  const backups = (listed.objects || [])
    .map((o) => ({ date: o.key.slice(prefix(tenantRowId).length).replace(/\.vcb$/, ""), size: o.size, uploaded: o.uploaded }))
    .sort((a, b) => (a.date < b.date ? 1 : -1));
  return { success: true, backups };
}

export async function getBackup(request: Request, db: D1Database, bucket: R2Bucket | null, env: CloudEnv, product: string, date: string, cors: Record<string, string>) {
  const { tenantRowId } = await authTill(db, env, product, leaseFrom(request));
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new CloudError("Pick a backup date.");
  const obj = bucket ? await bucket.get(`${prefix(tenantRowId)}${date}.vcb`) : null;
  if (!obj) throw new CloudError("No backup for that day.", 404);
  return new Response(obj.body, {
    status: 200,
    headers: {
      "Content-Type": "application/octet-stream",
      "X-VC-Key": obj.customMetadata?.sealedKey || "",
      "Cache-Control": "no-store",
      ...cors,
      "Access-Control-Expose-Headers": "X-VC-Key",
    },
  });
}
