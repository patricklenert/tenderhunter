import assert from "node:assert/strict";
import {
  beginPublicPortalRun,
  endPublicPortalRun,
  processDetailQueue,
  publicPortalDeadlineRemainingMs,
  shouldPauseBeforeListing,
} from "../lib/public-tender-scraper";
import type { PublicDetailReference } from "../lib/public-pagination";

const reference = (overrides: Partial<PublicDetailReference> = {}): PublicDetailReference => ({
  key: "detail-1",
  url: "https://example.test/detail-1",
  attempts: 0,
  ...overrides,
});

const main = async () => {
  // ---- No active portal run: deferred and blocked references never pause the listing.
  endPublicPortalRun();
  const deferredRun = await processDetailQueue([
    reference({ key: "deferred", attempts: 3, nextAttemptAt: new Date(Date.now() + 60_000).toISOString() }),
  ], 5, async () => { throw new Error("deferred reference must not be attempted"); });
  assert.equal(deferredRun.detailAttempted, 0, "deferred reference is not attempted");
  assert.equal(deferredRun.pendingDetails.length, 1);
  assert.equal(
    shouldPauseBeforeListing(deferredRun, 5),
    false,
    "deferred pending details must not starve the listing phase",
  );

  const blockedRun = await processDetailQueue([
    reference({ key: "blocked", blocked: true, attempts: 10 }),
  ], 5, async () => { throw new Error("blocked reference must not be attempted"); });
  assert.equal(blockedRun.detailAttempted, 0);
  assert.equal(
    shouldPauseBeforeListing(blockedRun, 5),
    false,
    "blocked-only pending details must not starve the listing phase",
  );

  const budgetRun = await processDetailQueue(
    [reference(), reference()],
    1,
    async () => ({ tender: null }),
  );
  assert.equal(budgetRun.detailAttempted, 1, "detail budget limits attempts");
  assert.equal(
    shouldPauseBeforeListing(budgetRun, 1),
    true,
    "an exhausted detail budget still pauses the listing phase",
  );

  // ---- Active portal run: a fresh budget attempts due details normally.
  beginPublicPortalRun();
  assert.ok((publicPortalDeadlineRemainingMs() ?? 0) > 0, "portal run publishes a deadline");

  const freshRun = await processDetailQueue(
    [reference({ key: "late-1" }), reference({ key: "late-2" })],
    5,
    async () => ({ tender: null }),
  );
  assert.equal(freshRun.detailAttempted, 2, "fresh portal budget attempts due details");
  assert.equal(freshRun.pendingDetails.length, 2, "failed attempts stay queued with attempts persisted");
  assert.equal(freshRun.pendingDetails[0]?.attempts, 1);
  endPublicPortalRun();

  // ---- Nearly expired portal budget: attempts stop before the hard timeout,
  // remaining references stay queued and the run commits as pending-only.
  beginPublicPortalRun(5_000); // deadline in 5s, below the 60s attempt reserve
  const lateRun = await processDetailQueue(
    [reference({ key: "near-deadline" }), reference({ key: "skipped" })],
    5,
    async () => ({ tender: null }),
  );
  assert.equal(lateRun.detailAttempted, 0, "an almost expired portal budget stops new attempts");
  assert.equal(lateRun.pendingDetails.length, 2, "remaining references stay queued unchanged");
  assert.equal(lateRun.pendingDetails[0]?.attempts, 0, "skipped references keep their attempt count");
  assert.equal(
    shouldPauseBeforeListing(lateRun, 5),
    true,
    "a nearly expired portal budget pauses the listing so the run can commit",
  );
  endPublicPortalRun();

  // ---- No portal run again: the deadline helpers return to the neutral state.
  assert.equal(publicPortalDeadlineRemainingMs(), null);
  assert.equal(
    shouldPauseBeforeListing({ tenders: [], pendingDetails: [], detailAttempted: 0, detailFailed: 0 }, 5),
    false,
  );

  console.log("Public detail queue deadline tests passed.");
};

void main().catch((error) => {
  console.error(error);
  process.exit(1);
});
