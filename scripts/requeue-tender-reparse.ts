/**
 * Targeted requeue: bump version + re-queue processing for tenders whose
 * parsed notice PDF was wrongly discarded pre-fix. Used instead of the full
 * backfill-missing-content-reparse.ts sweep when only a few tenders remain.
 */
import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "../lib/db";
import { tenders } from "../lib/schema";
import { queueTenderProcessing } from "../lib/pipeline";

const ids = process.argv.slice(2).map(Number).filter((n) => Number.isFinite(n) && n > 0);

const main = async (): Promise<void> => {
  if (ids.length === 0) {
    console.error("usage: tsx scripts/requeue-tender-reparse.ts <tender_id>...");
    process.exit(1);
  }

  const rows = await db
    .select({ id: tenders.id, version: tenders.version })
    .from(tenders)
    .where(and(inArray(tenders.id, ids), sql`true`));

  for (const row of rows) {
    const updated = await db
      .update(tenders)
      .set({
        version: sql`${tenders.version} + 1`,
        readinessStatus: "pending",
        readinessReason: "backfill-reparse",
        readinessUpdatedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(and(eq(tenders.id, row.id), eq(tenders.version, row.version)))
      .returning({ version: tenders.version });
    if (updated.length === 0) {
      console.warn(`#${row.id} uebersprungen (Version veraendert sich parallel).`);
      continue;
    }
    await queueTenderProcessing(row.id);
    console.log(`#${row.id} v${row.version} -> v${updated[0].version} neu eingeplant`);
  }
};

void main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error("requeue fehlgeschlagen:", error);
    process.exit(1);
  });
