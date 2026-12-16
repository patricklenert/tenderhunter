import { and, eq, gt, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { catalogState, tenders } from "@/lib/schema";

const STALE_SYNC_AFTER_MS = 30 * 60 * 1_000;

/**
 * Bumps the catalog revision. With tender ids the rows are flagged for the
 * incremental Meili sync; without ids the change cannot be replayed row-wise
 * and the next sync does a full walk.
 */
export async function markCatalogDirty(tenderIds?: number[]): Promise<number> {
  // One transaction: a sync sees the flags together with the revision bump or
  // neither, so a flagged row can never sit behind an already-synced revision.
  return db.transaction(async (tx) => {
    if (tenderIds && tenderIds.length > 0) {
      await tx.update(tenders).set({ catalogDirty: true }).where(inArray(tenders.id, tenderIds));
    }
    const rows = await tx
      .insert(catalogState)
      .values({ id: 1, revision: 1, syncedRevision: 0, syncRunning: false })
      .onConflictDoUpdate({
        target: catalogState.id,
        set: {
          revision: sql`${catalogState.revision} + 1`,
          updatedAt: new Date(),
          ...(tenderIds && tenderIds.length > 0 ? {} : { fullSyncRequired: true }),
        },
      })
      .returning({ revision: catalogState.revision });
    return rows[0]?.revision ?? 0;
  });
}

/** Tenders flagged by markCatalogDirty(ids), ordered by id. */
export async function getDirtyTenderIds(afterId = 0, limit?: number): Promise<number[]> {
  const query = db
    .select({ id: tenders.id })
    .from(tenders)
    .where(and(eq(tenders.catalogDirty, true), gt(tenders.id, afterId)))
    .orderBy(tenders.id);
  const rows = limit === undefined ? await query : await query.limit(limit);
  return rows.map((row) => row.id);
}

/** Drop the dirty flag of exactly these tenders after a sync step replayed them. */
export async function clearCatalogDirty(tenderIds: number[]): Promise<void> {
  await db.update(tenders)
    .set({ catalogDirty: false })
    .where(and(inArray(tenders.id, tenderIds), eq(tenders.catalogDirty, true)));
}

/** Keep a live sync lock alive while batches are still making progress. */
export async function touchCatalogSync(): Promise<void> {
  await db.update(catalogState).set({
    syncStartedAt: new Date(),
    updatedAt: new Date(),
  }).where(and(eq(catalogState.id, 1), eq(catalogState.syncRunning, true)));
}

export async function getCatalogState() {
  const rows = await db.select().from(catalogState).where(eq(catalogState.id, 1)).limit(1);
  if (rows[0]) return rows[0];
  await db.insert(catalogState).values({ id: 1 }).onConflictDoNothing();
  return (await db.select().from(catalogState).where(eq(catalogState.id, 1)).limit(1))[0];
}

export async function acquireCatalogSync(): Promise<number | null> {
  const staleBefore = new Date(Date.now() - STALE_SYNC_AFTER_MS);
  const rows = await db
    .update(catalogState)
    .set({ syncRunning: true, syncStartedAt: new Date(), updatedAt: new Date() })
    .where(and(
      eq(catalogState.id, 1),
      or(
        eq(catalogState.syncRunning, false),
        and(
          eq(catalogState.syncRunning, true),
          or(isNull(catalogState.syncStartedAt), lt(catalogState.syncStartedAt, staleBefore)),
        ),
      ),
    ))
    .returning({ revision: catalogState.revision });
  return rows[0]?.revision ?? null;
}

export async function finishCatalogSync(syncedRevision: number): Promise<void> {
  await db.update(catalogState).set({
    syncedRevision,
    syncRunning: false,
    syncStartedAt: null,
    updatedAt: new Date(),
  }).where(eq(catalogState.id, 1));
}

export async function releaseCatalogSync(): Promise<void> {
  await db.update(catalogState).set({ syncRunning: false, syncStartedAt: null, updatedAt: new Date() }).where(eq(catalogState.id, 1));
}

/** Release a lock left behind by a killed worker process. */
export async function releaseStaleCatalogSync(): Promise<boolean> {
  const staleBefore = new Date(Date.now() - STALE_SYNC_AFTER_MS);
  const rows = await db.update(catalogState).set({
    syncRunning: false,
    syncStartedAt: null,
    updatedAt: new Date(),
  }).where(and(
    eq(catalogState.id, 1),
    eq(catalogState.syncRunning, true),
    or(
      isNull(catalogState.syncStartedAt),
      lt(catalogState.syncStartedAt, staleBefore),
    ),
  )).returning({ id: catalogState.id });
  return rows.length > 0;
}

/** Release a catalog lock when no sync job still owns it. */
export async function releaseOrphanedCatalogSync(): Promise<boolean> {
  const rows = await db.execute(sql`
    UPDATE catalog_state
    SET sync_running = false, sync_started_at = NULL, updated_at = NOW()
    WHERE id = 1
      AND sync_running = true
      AND NOT EXISTS (
        SELECT 1
        FROM jobs
        WHERE type = 'sync_meilisearch'
          AND status = 'running'
      )
    RETURNING id
  `);
  return rows.length > 0;
}
