import assert from "node:assert/strict";
import {
  getFullWalkClearIds,
  planDirtyBatch,
  planReconcileSync,
  selectCatalogSyncMode,
} from "@/lib/meilisearch";

/**
 * Pure-logic checks for the incremental Meilisearch catalog sync
 * (lib/meilisearch.ts + lib/catalog.ts):
 *
 * - Mode selection: only rows flagged by markCatalogDirty(ids) are replayed;
 *   the 24 h interval runs a cheap reconcile (missing/dirty upserts + stale
 *   deletes), while an explicit global change (no ids) or empty index runs a
 *   full re-index.
 * - Incremental batches upsert eligible flagged tenders and delete flagged ids
 *   that vanished or lost eligibility, then clear only that batch's flags.
 * - A full walk clears only the dirty flags it saw at its start; rows flagged
 *   while it walked stay dirty for the revision-scheduled follow-up sync.
 */

const hoursAgo = (hours: number, now: Date): Date => new Date(now.getTime() - hours * 60 * 60 * 1_000);
const now = new Date("2026-12-16T12:00:00Z");

// -- Mode selection
assert.equal(
  selectCatalogSyncMode({ fullSyncRequired: false, lastFullSyncAt: hoursAgo(1, now) }, now, 9_000),
  "incremental",
  "dirty-only revision with a recent full walk must run incrementally",
);
assert.equal(
  selectCatalogSyncMode({ fullSyncRequired: true, lastFullSyncAt: hoursAgo(1, now) }, now, 9_000),
  "full",
  "markCatalogDirty() without ids must force a full walk",
);
assert.equal(
  selectCatalogSyncMode({ fullSyncRequired: false, lastFullSyncAt: hoursAgo(26, now) }, now, 9_000),
  "reconcile",
  "a reconcile older than 24 h must run again, without re-normalizing unchanged docs",
);
assert.equal(
  selectCatalogSyncMode({ fullSyncRequired: false, lastFullSyncAt: null }, now, 9_000),
  "reconcile",
  "no baseline yet must run a reconcile",
);
assert.equal(
  selectCatalogSyncMode(null, now, 9_000),
  "full",
  "missing catalog_state must run a full walk",
);
assert.equal(
  selectCatalogSyncMode({ fullSyncRequired: false, lastFullSyncAt: hoursAgo(1, now) }, now, 0),
  "full",
  "an empty index must be rebuilt from a full walk",
);
assert.equal(
  selectCatalogSyncMode({ fullSyncRequired: false, lastFullSyncAt: hoursAgo(24, now) }, now, 9_000),
  "incremental",
  "exactly 24 h is still within the interval",
);

// -- Delete-vs-upsert decision per dirty batch
const mixed = planDirtyBatch([10, 11, 12, 13], [11, 13]);
assert.deepEqual(mixed.upsertIds, [11, 13], "eligible flagged tenders are upserted");
assert.deepEqual(mixed.deleteIds, [10, 12], "ineligible or vanished flagged ids are deleted from the index");
assert.deepEqual(mixed.clearIds, [10, 11, 12, 13], "the batch clears exactly its own dirty ids");

const allIneligible = planDirtyBatch([20, 21], []);
assert.deepEqual(allIneligible.upsertIds, []);
assert.deepEqual(allIneligible.deleteIds, [20, 21], "rejected/deleted rows without any eligible survivor are deleted");
assert.deepEqual(allIneligible.clearIds, [20, 21]);

const allEligible = planDirtyBatch([30, 31], [30, 31, 99]);
assert.deepEqual(allEligible.upsertIds, [30, 31], "only flagged ids are replayed, never unrelated eligible rows");
assert.deepEqual(allEligible.deleteIds, []);
assert.deepEqual(allEligible.clearIds, [30, 31], "clear list never contains ids outside the batch");

// -- Reconcile: only missing or dirty ids are upserted, vanished ids deleted
const reconcile = planReconcileSync([1, 2, 3, 4], new Set([2, 3, 9]), [3, 5]);
assert.deepEqual(reconcile.upsertIds, [1, 3, 4], "missing ids and dirty eligible ids are upserted, unchanged ones skipped");
assert.deepEqual(reconcile.staleIds, [9], "index ids no longer eligible are deleted");

const reconcileNothing = planReconcileSync([1, 2], new Set([1, 2]), []);
assert.deepEqual(reconcileNothing.upsertIds, []);
assert.deepEqual(reconcileNothing.staleIds, [], "a healthy index does no document work during reconcile");

// -- Full walk: flags added during the walk stay dirty
assert.deepEqual(
  getFullWalkClearIds([1, 2], [1, 2, 3]),
  [1, 2],
  "ids marked during a full walk keep their dirty flag",
);
assert.deepEqual(
  getFullWalkClearIds([1, 2], [2]),
  [2],
  "only still-dirty rows from the start snapshot are cleared",
);
assert.deepEqual(getFullWalkClearIds([], [1, 2]), []);
assert.deepEqual(getFullWalkClearIds([1, 2], []), []);

console.log("test-meili-incremental: OK");
