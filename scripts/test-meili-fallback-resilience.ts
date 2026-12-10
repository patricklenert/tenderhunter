import assert from "node:assert/strict";
import {
  searchTenderDatabaseFallback,
  selectTenderSearchFallbackResults,
  type TenderDocument,
} from "@/lib/meilisearch";

/**
 * SEO regression for the Meilisearch DB fallback (lib/meilisearch.ts):
 *
 * The fallback previously loaded and publicly normalized the ENTIRE qualified
 * catalog on every call (~159s measured for ~4k rows, no shared state). Under
 * crawler load a transient Meilisearch timeout therefore turned every listing
 * request into a 2.5-minute job — TTFB spikes, gateway timeouts and 5xx.
 *
 * The fallback is now memoized (single-flight rebuild + TTL). These checks run
 * inside the container where PostgreSQL is reachable.
 */

type MeiliSearchParams = Parameters<typeof selectTenderSearchFallbackResults>[0];

const paramsFor = (overrides: Partial<MeiliSearchParams> = {}): MeiliSearchParams => ({
  query: "",
  limit: 24,
  page: 1,
  ...overrides,
});

async function main(): Promise<void> {
  // Two requests with different filters share one catalog snapshot.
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

  console.log("test-meili-fallback-resilience: OK");
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
