import assert from "node:assert/strict";
import {
  processDetailQueue,
  publicPortalDeadlineRemainingMs,
  runDetailAttemptWithBudget,
  runWithPublicPortalTimeout,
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
  const freshRemaining = await runWithPublicPortalTimeout(7 * 60 * 1000, async () => {
    const remaining = publicPortalDeadlineRemainingMs();
    assert.ok((remaining ?? 0) > 0, "portal run publishes a deadline");
    const freshRun = await processDetailQueue(
      [reference({ key: "late-1" }), reference({ key: "late-2" })],
      5,
      async () => ({ tender: null }),
    );
    assert.equal(freshRun.detailAttempted, 2, "fresh portal budget attempts due details");
    assert.equal(freshRun.pendingDetails.length, 2, "failed attempts stay queued with attempts persisted");
    assert.equal(freshRun.pendingDetails[0]?.attempts, 1);
    return remaining;
  });
  assert.ok((freshRemaining ?? 0) > 0, "deadline outlives the awaited run");

  // ---- Nearly expired portal budget: attempts stop before the hard timeout,
  // remaining references stay queued and the run commits as pending-only.
  await runWithPublicPortalTimeout(5_000, async () => { // deadline in 5s, below the 60s attempt reserve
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
  });

  // ---- Regression: overlapping portal runs (worker lanes) keep their own
  // deadlines. A global deadline once let the short run cancel the long run's
  // budget, so its detail queue scraped until the hard timeout discarded the
  // whole result.
  await Promise.all([
    runWithPublicPortalTimeout(60_000, async () => {
      // The short run finishes first; the long run's budget must not shrink.
      await new Promise((resolve) => setTimeout(resolve, 50));
      return null;
    }),
    runWithPublicPortalTimeout(5_000, async () => {
      const before = publicPortalDeadlineRemainingMs() ?? 0;
      assert.ok(before > 0 && before <= 5_000, "short run sees its own 5s budget");
      await new Promise((resolve) => setTimeout(resolve, 100));
      // The 60s run has ended by now — the deadline must still be ~5s.
      const after = publicPortalDeadlineRemainingMs() ?? 0;
      assert.ok(after > 0 && after < before, "short run keeps its own budget after the other lane ended");
      const lateRun = await processDetailQueue([reference({ key: "cross-lane" })], 5, async () => ({ tender: null }));
      assert.equal(lateRun.detailAttempted, 0, "other lanes ending must not restore this run's budget");
      return null;
    }),
  ]);

  // ---- No portal run again: the deadline helpers return to the neutral state.
  assert.equal(publicPortalDeadlineRemainingMs(), null);
  assert.equal(
    shouldPauseBeforeListing({ tenders: [], pendingDetails: [], detailAttempted: 0, detailFailed: 0, succeededKeys: [] }, 5),
    false,
  );

  // ---- Attempt-level hard cap: a hung attempt is cut short and marked
  // retryable instead of outliving the portal run (the queue then stops at the
  // 60s reserve and the run commits what it has).
  {
    const capOutcome = await runWithPublicPortalTimeout(40_000, async () => { // cap = 40s - 30s reserve = 10s
      const started = Date.now();
      try {
        await runDetailAttemptWithBudget(
          async () => {
            await new Promise((resolve) => setTimeout(resolve, 30_000)); // far beyond the 10s cap
            return { tender: null };
          },
          reference({ key: "hung" }),
          "hung",
        );
        return "resolved";
      } catch (error) {
        return error instanceof Error ? error.message : "rejected";
      }
    });
    assert.match(String(capOutcome), /Detail-Attempt-Timeout nach 10s \(hung\)/, "a hung attempt is cut at the budget cap");
  }

  // ---- A budget below the result reserve rejects instead of starting unbounded work.
  {
    const reserveOutcome = await runWithPublicPortalTimeout(10_000, async () => {
      try {
        await runDetailAttemptWithBudget(async () => ({ tender: null }), reference({ key: "reserve" }), "reserve");
        return "resolved";
      } catch (error) {
        return error instanceof Error ? error.message : "rejected";
      }
    });
    assert.match(String(reserveOutcome), /Detail-Attempt-Reserve verbraucht/, "a spent budget refuses new attempts");
  }

  console.log("Public detail queue deadline tests passed.");
};

void main().catch((error) => {
  console.error(error);
  process.exit(1);
});
