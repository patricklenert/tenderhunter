/**
 * Verification: the browser-context slot limiter bounds contended waits and
 * never leaks a slot when a waiter times out. Pure protocol test — no browser.
 */
import assert from "node:assert/strict";
import { createBrowserContextSlotLimiter } from "../lib/firecrawl";

const main = async (): Promise<void> => {
  // ---- Free slot: acquire is immediate.
  const limiter = createBrowserContextSlotLimiter(2, 50);
  await limiter.acquire();
  await limiter.acquire();
  console.log("[slot-check] free slots acquired immediately");

  // ---- Contended wait times out and throws after the budget.
  const startedAt = Date.now();
  await assert.rejects(
    () => limiter.acquire(),
    /Browser-Kontext-Slot nicht frei geworden/u,
    "a contended acquire times out with a clear error",
  );
  const waitedMs = Date.now() - startedAt;
  assert.ok(waitedMs >= 45, `timeout respected the wait budget (waited ${waitedMs}ms)`);
  console.log(`[slot-check] contended acquire failed after ${waitedMs}ms`);

  // ---- The timed-out waiter left the queue: a release frees the slot instead
  // of transferring it to the dead waiter.
  limiter.release();
  limiter.release();
  await limiter.acquire();
  await limiter.acquire();
  console.log("[slot-check] slots reusable after timed-out waiters (no leak)");

  // ---- FIFO transfer: a queued waiter receives the released slot directly.
  const queued = limiter.acquire();
  let queuedResolved = false;
  void queued.then(() => { queuedResolved = true; });
  await new Promise((resolve) => setTimeout(resolve, 20));
  limiter.release();
  await queued;
  assert.ok(queuedResolved, "the queued waiter received the transferred slot");
  console.log("[slot-check] queued waiter received the released slot");

  // ---- Release with no waiter decrements the counter.
  limiter.release();
  limiter.release();
  await limiter.acquire();
  await limiter.acquire();
  console.log("[slot-check] counter decrements without waiters");

  console.log("Browser slot limit tests passed.");
};

void main().catch((error) => {
  console.error(error);
  process.exit(1);
});
