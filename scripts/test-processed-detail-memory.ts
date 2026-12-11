import assert from "node:assert/strict";
import {
  createPublicSourceCursorV2,
  cursorPendingDetails,
  cursorProcessedDetailKeys,
  mergeProcessedDetailKeys,
  MAX_PROCESSED_DETAIL_KEYS,
  publicDetailReference,
} from "../lib/public-pagination";
import { processDetailQueue, type DetailOutcome } from "../lib/public-tender-scraper";

// Simulates the exact pattern the treadmill scrapers now use:
// listing walk consults processedDetailKeys + pendingDetails before
// rebuilding detail refs, then persists succeeded keys via sourceCursorResult.
// (sourceCursorResult itself is not exported; its merge logic is mirrored here
// because the scrapers pass [...pendingRun.succeededKeys, ...detailRun.succeededKeys]
// and the cursor merge happens in mergeProcessedDetailKeys.)

const listingRows = ["100001", "100002", "100003"];
const detailKey = (pid: string) => `nrw:test:pid:${pid}`;

// The handler accepts every reference that is actually attempted.
const handler = async (reference: { key: string }): Promise<DetailOutcome> => {
  assert.equal(detailKeyHasPrefix(reference.key), true);
  return {
    tender: {
      title: `Tender ${reference.key}`,
      client: "",
      deadline: null,
      description: "test",
      descriptionMarkdown: "test",
      referenceNumber: null,
      location: null,
      category: "Sonstiges",
      sourceUrl: "https://example.test/detail",
      source: "test",
      pdfUrls: [],
    },
  };
};
const detailKeyHasPrefix = (key: string) => key.startsWith("nrw:test:pid:");

// Run 1: fresh cursor (null). Listing walk builds refs for every row,
// processDetailQueue succeeds them, memory records the keys.
async function main() {
const run1Pending = cursorPendingDetails(null);
const run1Processed = new Set(cursorProcessedDetailKeys(null));
for (const reference of run1Pending) run1Processed.add(reference.key);
const run1Refs = listingRows
  .filter((pid) => !run1Processed.has(detailKey(pid)))
  .map((pid) => publicDetailReference(detailKey(pid), `https://example.test/detail/${pid}`, pid));
assert.equal(run1Refs.length, 3);
const run1Detail = await processDetailQueue(run1Refs, 10, handler);
assert.equal(run1Detail.detailAttempted, 3);
assert.equal(run1Detail.pendingDetails.length, 0);
assert.deepEqual(run1Detail.succeededKeys.sort(), [
  "nrw:test:pid:100001",
  "nrw:test:pid:100002",
  "nrw:test:pid:100003",
]);

// Persist: cursor v2 with empty pending + processed memory (as the patched
// sourceCursorResult calls now do).
const cursor2 = createPublicSourceCursorV2(
  "nrw-cpv-page",
  { cpvIndex: 1 },
  true,
  run1Detail.pendingDetails,
  {
    processedDetailKeys: mergeProcessedDetailKeys(
      cursorProcessedDetailKeys(null),
      run1Detail.succeededKeys,
    ),
  },
);

// Run 2 (the old treadmill step): same listing page re-walked. Every row is
// already processed → the walk must rebuild ZERO detail refs.
const run2Pending = cursorPendingDetails(cursor2);
const run2Processed = new Set(cursorProcessedDetailKeys(cursor2));
for (const reference of run2Pending) run2Processed.add(reference.key);
const run2Refs = listingRows
  .filter((pid) => !run2Processed.has(detailKey(pid)))
  .map((pid) => publicDetailReference(detailKey(pid), `https://example.test/detail/${pid}`, pid));
assert.equal(run2Refs.length, 0, "treadmill: re-walk must not rebuild processed refs");

// Fresh content still flows through.
const run2RefsWithNew = [
  ...run2Refs,
  publicDetailReference(detailKey("200001"), "https://example.test/detail/200001", "200001"),
];
const run2Detail = await processDetailQueue(run2RefsWithNew, 10, handler);
assert.equal(run2Detail.detailAttempted, 1);
assert.equal(run2Detail.succeededKeys.length, 1);

// Pending refs from a drained-but-not-finished queue must also be filtered by
// the next walk (they are queued for retry, not lost).
const pendingRef = { ...publicDetailReference(detailKey("300001"), "https://example.test/detail/300001", "300001"), attempts: 1, nextAttemptAt: new Date(Date.now() + 600_000).toISOString() };
const cursor3 = createPublicSourceCursorV2("nrw-cpv-page", { cpvIndex: 2 }, false, [pendingRef]);
const run3Processed = new Set(cursorProcessedDetailKeys(cursor3));
for (const reference of cursorPendingDetails(cursor3)) run3Processed.add(reference.key);
assert.equal(run3Processed.has(detailKey("300001")), true, "queued retry refs must count as processed");

// FIFO cap on the merged memory.
const many = Array.from({ length: MAX_PROCESSED_DETAIL_KEYS + 10 }, (_, i) => `k:${i}`);
assert.equal(mergeProcessedDetailKeys([], many).length, MAX_PROCESSED_DETAIL_KEYS);
assert.equal(mergeProcessedDetailKeys([], many)[0], "k:10", "FIFO keeps the most recent keys");

console.log("Processed-detail-memory (treadmill) tests passed.");
}

void main();
