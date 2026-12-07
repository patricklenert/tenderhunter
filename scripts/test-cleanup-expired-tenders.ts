/**
 * Regression test for the GSC "Not found (404)" root cause:
 * cleanupExpiredTenders() used to hard-delete every expired tender row,
 * including qualified (publicly published) ones, turning indexed detail URLs
 * into permanent 404s. Qualified expired rows must survive as archive pages;
 * rows that were never public (rejected) must still be deleted.
 *
 * DB-dependent: run inside a container, e.g.
 *   docker exec -w /app tenderhunter-worker node_modules/.bin/tsx scripts/test-cleanup-expired-tenders.ts
 */
import assert from "node:assert/strict";
import { inArray } from "drizzle-orm";
import { db } from "@/lib/db";
import { tenders } from "@/lib/schema";
import { cleanupExpiredTenders } from "@/lib/pipeline";

const suffix = Date.now().toString();
const source = "cleanup-expired-test";
const expiredDeadline = new Date(Date.now() - 24 * 60 * 60 * 1000);
const openDeadline = new Date(Date.now() + 24 * 60 * 60 * 1000);

const insertedIds: number[] = [];

const insertTender = async (
  qualityStatus: "qualified" | "rejected" | "candidate",
  deadlineAt: Date,
  title: string,
): Promise<number> => {
  const row = await db.insert(tenders).values({
    source,
    url: `https://${source}.example.test/${title}`,
    title,
    deadlineAt,
    qualityStatus,
  }).returning({ id: tenders.id });
  insertedIds.push(row[0].id);
  return row[0].id;
};

const run = async () => {  const qualifiedExpired = await insertTender("qualified", expiredDeadline, `Qualifiziert abgelaufen ${suffix}`);
  const rejectedExpired = await insertTender("rejected", expiredDeadline, `Abgelehnt abgelaufen ${suffix}`);
  const candidateExpired = await insertTender("candidate", expiredDeadline, `Kandidat abgelaufen ${suffix}`);
  const qualifiedOpen = await insertTender("qualified", openDeadline, `Qualifiziert offen ${suffix}`);

  const result = await cleanupExpiredTenders();
  assert.equal(typeof result.deleted, "number");

  const survivors = await db
    .select({ id: tenders.id, qualityStatus: tenders.qualityStatus })
    .from(tenders)
    .where(inArray(tenders.id, insertedIds));
  const statusById = new Map(survivors.map((row) => [row.id, row.qualityStatus]));

  assert.equal(statusById.get(qualifiedExpired), "qualified",
    "qualified expired tender must be kept as archive (indexed URL must not 404)");
  assert.equal(statusById.get(qualifiedOpen), "qualified",
    "qualified open tender must not be touched");
  assert.equal(statusById.has(rejectedExpired), false,
    "rejected expired tender (never public) must be deleted");
  assert.equal(statusById.has(candidateExpired), false,
    "candidate expired tender (never public) must be deleted");

  console.log("[test-cleanup-expired-tenders] OK: qualified expired rows kept as archive, non-public rows deleted.");
};

const cleanup = async () => {
  if (insertedIds.length > 0) {
    await db.delete(tenders).where(inArray(tenders.id, insertedIds));
  }
};

run()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => cleanup().catch((error) => {
    console.error("Cleanup-expired test cleanup failed:", error);
    process.exitCode = 1;
  }));
