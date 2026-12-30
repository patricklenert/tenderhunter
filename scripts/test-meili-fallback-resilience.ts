import assert from "node:assert/strict";
import {
  searchTenderDatabaseFallback,
  searchTenders,
  resetFallbackSnapshotForTests,
  selectTenderSearchFallbackResults,
  getMeiliClient,
  type TenderDocument,
} from "@/lib/meilisearch";
import { db } from "@/lib/db";
import { tenders } from "@/lib/schema";
import { eq, inArray } from "drizzle-orm";

/**
 * SEO regression for the Meilisearch DB fallback (lib/meilisearch.ts):
 *
 * The fallback previously loaded and publicly normalized the ENTIRE qualified
 * catalog on every call (~159s measured for ~4k rows, no shared state). Under
 * crawler load a transient Meilisearch timeout therefore turned every listing
 * request into a 2.5-minute job — TTFB spikes, gateway timeouts and 5xx.
 *
 * Hardened in two steps (these checks run inside the container where
 * PostgreSQL and Meilisearch are reachable):
 * 1. The rebuild is single-flight + memoized (TTL snapshot).
 * 2. A rebuild no longer starves the Node event loop (batch yields) and is
 *    only triggered when NO hit is visible; one stale/unqualified hit among
 *    thirty is routine catalog churn and must not rebuild the world.
 */

type MeiliSearchParams = Parameters<typeof selectTenderSearchFallbackResults>[0];

const paramsFor = (overrides: Partial<MeiliSearchParams> = {}): MeiliSearchParams => ({
  query: "",
  limit: 24,
  page: 1,
  ...overrides,
});

const token = `staleness-test-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
const source = "meili-staleness-test";
const openDeadline = new Date(Date.now() + 24 * 60 * 60 * 1000);
const insertedIds: number[] = [];
const meiliDocIds: number[] = [];

const makeDoc = (id: number, title: string): TenderDocument => ({
  id,
  title,
  description: "",
  client: "",
  procedureType: null,
  category: "Bauarbeiten",
  bundesland: null,
  city: null,
  location: "",
  source,
  sourceUrl: "",
  deadlineAt: Math.floor(openDeadline.getTime() / 1000),
  firstSeenAt: Math.floor(Date.now() / 1000),
  hasDeadline: true,
  pdfCount: 0,
  readinessStatus: "ready",
  contractValueMax: null,
  slug: null,
  smallVendorFit: null,
  priceWeightPct: null,
  lowEntryBarrier: false,
  remoteFriendly: false,
  isItDomain: false,
  isLot: false,
});

const run = async (): Promise<void> => {
  // -- Partial staleness: one visible hit must be served, never a full-catalog
  //    fallback. The snapshot is reset first so any fallback would pay the
  //    (expensive) rebuild and make this check fail on time.
  resetFallbackSnapshotForTests();
  const index = getMeiliClient().index("tenders");

  // -- A legitimately empty Meili result (no hits at all) must return right
  //    away; only stale/unqualified hits justify the DB fallback rebuild.
  const emptyStarted = Date.now();
  const emptyResult = await searchTenders({ query: `"${token}-kein-treffer"`, limit: 10 });
  const emptyMs = Date.now() - emptyStarted;
  assert.equal(emptyResult.hits.length, 0, "unknown phrase must return no hits");
  assert.ok(emptyMs < 2_000, `empty Meili result must not trigger a fallback rebuild (took ${emptyMs}ms)`);

  const insertedA = await db.insert(tenders).values({
    source,
    url: `https://${source}.example.test/a-${token}`,
    title: `${token} sichtbar`,
    deadlineAt: openDeadline,
    qualityStatus: "qualified",
    rawText: "Testtext für die öffentliche Detailseite.",
  }).returning({ id: tenders.id });
  const idA = insertedA[0].id;
  insertedIds.push(idA);

  const insertedB = await db.insert(tenders).values({
    source,
    url: `https://${source}.example.test/b-${token}`,
    title: `${token} veraltet`,
    deadlineAt: openDeadline,
    qualityStatus: "qualified",
    rawText: "Testtext für die öffentliche Detailseite.",
  }).returning({ id: tenders.id });
  const idB = insertedB[0].id;
  insertedIds.push(idB);

  const client = getMeiliClient();
  const addedTask = await index.addDocuments([makeDoc(idA, `${token} sichtbar`), makeDoc(idB, `${token} veraltet`)]);
  const added = await client.tasks.waitForTask(addedTask.taskUid);
  assert.equal(added.status, "succeeded", `Meili addDocuments failed: ${added.status}`);
  meiliDocIds.push(idA, idB);

  // Dequalify B in the DB WITHOUT syncing Meili: the index doc becomes stale.
  await db.update(tenders).set({ qualityStatus: "candidate" }).where(eq(tenders.id, idB));

  const staleStarted = Date.now();
  const staleResult = await searchTenders({ query: `"${token}"`, limit: 10 });
  const staleMs = Date.now() - staleStarted;

  assert.ok(staleResult.hits.length > 0, "phrase query must return at least the visible tender");
  assert.ok(staleResult.hits.some((hit) => hit.id === idA), "the qualified tender must be served");
  assert.ok(staleResult.hits.every((hit) => hit.id !== idB), "the stale/unqualified Meili hit must be dropped");
  assert.ok(staleMs < 30_000, `partial staleness must not trigger a full-catalog fallback rebuild (took ${staleMs}ms)`);

  // -- Event-loop responsiveness during a forced snapshot rebuild: batch yields
  //    must keep the app serving while the catalog normalizes.
  resetFallbackSnapshotForTests();
  let maxLag = 0;
  let buildDone = false;
  const probe = (async () => {
    while (!buildDone) {
      const t0 = Date.now();
      await new Promise((resolve) => setImmediate(resolve));
      maxLag = Math.max(maxLag, Date.now() - t0);
    }
  })();
  const rebuildStarted = Date.now();
  const rebuild = await searchTenderDatabaseFallback(paramsFor());
  const rebuildMs = Date.now() - rebuildStarted;
  buildDone = true;
  await probe;

  assert.ok(rebuild.hits.length > 0, "rebuild must produce hits");
  assert.ok(maxLag < 1_500, `rebuild must not starve the event loop (max lag ${maxLag}ms)`);

  // -- Two requests with different filters share one catalog snapshot.
  const [first, concurrent, categoryPage, portalPage] = await Promise.all([
    searchTenderDatabaseFallback(paramsFor()),
    searchTenderDatabaseFallback(paramsFor()),
    searchTenderDatabaseFallback(paramsFor({ category: "Bauarbeiten", limit: 1 })),
    searchTenderDatabaseFallback(paramsFor({ source: ["TED"] })),
  ]);

  assert.ok(first.processingTimeMs >= 0);
  // Concurrent same-params calls must return the identical result set.
  assert.deepEqual(first.hits.map((h) => h.id), concurrent.hits.map((h) => h.id));
  assert.equal(first.estimatedTotalHits, concurrent.estimatedTotalHits, "concurrent calls share one snapshot");

  // Per-request filters still apply on the shared snapshot.
  assert.ok(first.hits.length > 0, "fallback must produce hits");
  assert.ok(categoryPage.hits.length <= 1, "limit must be applied");
  for (const hit of categoryPage.hits) {
    assert.equal(hit.category, "Bauarbeiten", "category filter must be applied per request");
  }
  for (const hit of portalPage.hits) {
    assert.equal(hit.source, "TED", "source filter must be applied per request");
  }

  // A repeat call within the TTL window must be fast (snapshot reuse).
  const started = Date.now();
  const repeat = await searchTenderDatabaseFallback(paramsFor());
  const repeatMs = Date.now() - started;
  assert.ok(repeatMs < 2_000, `repeat fallback call must reuse the snapshot (took ${repeatMs}ms)`);
  assert.deepEqual(repeat.hits.map((h) => h.id), first.hits.map((h) => h.id));
  assert.equal(repeat.estimatedTotalHits, first.estimatedTotalHits);

  // Sanity: the pure selection helper keeps its contract on synthetic docs.
  const synthetic: TenderDocument[] = [
    {
      id: 1, title: "A", description: "", client: "", procedureType: null, category: "Bauarbeiten",
      bundesland: null, city: null, location: "", source: "TED", sourceUrl: "", deadlineAt: 9_000_000_000,
      firstSeenAt: 100, hasDeadline: true, pdfCount: 0, readinessStatus: "ready", contractValueMax: null,
      slug: null, smallVendorFit: null, priceWeightPct: null, lowEntryBarrier: false, remoteFriendly: false,
      isItDomain: false, isLot: false,
    },
  ];
  const syntheticResult = selectTenderSearchFallbackResults(paramsFor({ category: "Bauarbeiten" }), synthetic, 5_000_000_000);
  assert.equal(syntheticResult.estimatedTotalHits, 1);
  assert.equal(syntheticResult.hits[0]?.id, 1);

  console.log(
    `test-meili-fallback-resilience: OK (staleness ${staleMs}ms, rebuild ${rebuildMs}ms, maxLag ${maxLag}ms)`,
  );
};

const cleanup = async (): Promise<void> => {
  if (meiliDocIds.length > 0) {
    try {
      const deleteTask = await getMeiliClient().index("tenders").deleteDocuments(meiliDocIds);
      await getMeiliClient().tasks.waitForTask(deleteTask.taskUid);
    } catch (error) {
      console.error("Meili cleanup failed:", error);
      process.exitCode = 1;
    }
  }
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
    console.error("Cleanup failed:", error);
    process.exitCode = 1;
  }));
