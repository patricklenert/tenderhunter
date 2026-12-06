import {
  MAX_PROCESSED_DETAIL_KEYS,
  cursorProcessedDetailKeys,
  mergeProcessedDetailKeys,
  publicDetailReference,
  createPublicSourceCursorV2,
  type PublicDetailReference,
} from "../lib/public-pagination";
import {
  pendingOnlyResult,
  processDetailQueue,
  type DetailOutcome,
  type ExtractedTender,
} from "../lib/public-tender-scraper";

const failures: string[] = [];
const assert = (condition: boolean, message: string): void => {
  console.log(`${condition ? "PASS" : "FAIL"} ${message}`);
  if (!condition) failures.push(message);
};

const tender = (title: string): ExtractedTender => ({
  title,
  client: "Kunde AG",
  deadline: "01.03.2027",
  description: "Beschreibung",
  descriptionMarkdown: "Beschreibung",
  referenceNumber: null,
  location: null,
  category: "Sonstiges",
  sourceUrl: "https://example.com/x",
  source: "test",
  pdfUrls: [],
});

const ref = (key: string): PublicDetailReference => publicDetailReference(key, `https://example.com/${key}`);

const main = async (): Promise<void> => {
  // ---- 1. succeededKeys: success is remembered, retryable failure is not.
  {
    const result = await processDetailQueue(
      [ref("k-success"), ref("k-retry"), ref("k-blocked")],
      5,
      async (reference): Promise<DetailOutcome> => {
        if (reference.key === "k-success") return { tender: tender("Erfolgreich") };
        if (reference.key === "k-blocked") return { tender: null, blocked: true };
        return { tender: null, retryable: true };
      },
    );
    assert(result.succeededKeys.includes("k-success"), "successful detail is marked processed");
    assert(result.succeededKeys.includes("k-blocked"), "blocked detail is marked processed");
    assert(!result.succeededKeys.includes("k-retry"), "retryable detail is NOT marked processed");
    assert(result.pendingDetails.some((entry) => entry.key === "k-retry" && !entry.blocked), "retryable detail stays queued with backoff");
    assert(result.pendingDetails.some((entry) => entry.key === "k-blocked" && entry.blocked), "blocked detail stays queued while listing is incomplete");
  }

  // ---- 2. Attempts-exhausted detail is blocked and marked processed.
  {
    const exhausted: PublicDetailReference = { ...ref("k-dead"), attempts: 10 };
    const result = await processDetailQueue([exhausted], 5, async () => ({ tender: null, retryable: true }));
    assert(result.succeededKeys.includes("k-dead"), "attempts-exhausted detail is marked processed");
    assert(result.pendingDetails.some((entry) => entry.key === "k-dead" && entry.blocked), "attempts-exhausted detail becomes blocked");
  }

  // ---- 3. Non-retryable terminal drop counts as processed.
  {
    const result = await processDetailQueue(
      [ref("k-terminal")],
      5,
      async () => ({ tender: null, terminal: true }),
    );
    assert(result.succeededKeys.includes("k-terminal"), "terminal-dropped detail is marked processed");
    assert(result.pendingDetails.length === 0, "terminal-dropped detail is not requeued");
  }

  // ---- 4. Limit break does NOT mark unattempted references processed.
  {
    const refs = [ref("a"), ref("b"), ref("c")];
    const result = await processDetailQueue(refs, 1, async () => ({ tender: tender("ok") }));
    assert(result.succeededKeys.length === 1 && result.succeededKeys[0] === "a", "only the attempted ref is marked when the limit breaks");
    assert(result.pendingDetails.map((entry) => entry.key).join(",") === "b,c", "unattempted refs stay queued unchanged");
  }

  // ---- 5. pendingOnlyResult persists succeeded keys into the cursor.
  {
    const cursor = createPublicSourceCursorV2("test", {}, true, []);
    const queue = { tenders: [], pendingDetails: [], detailAttempted: 1, detailFailed: 0, succeededKeys: ["k1", "k2"] };
    const first = pendingOnlyResult(cursor, "test-strategy", queue);
    const persisted = cursorProcessedDetailKeys(first.nextCursor ?? null);
    assert(persisted.join(",") === "k1,k2", "succeeded keys are persisted in the cursor");

    const second = pendingOnlyResult(first.nextCursor ?? null, "test-strategy", {
      tenders: [],
      pendingDetails: [],
      detailAttempted: 0,
      detailFailed: 0,
      succeededKeys: [],
    });
    assert(
      cursorProcessedDetailKeys(second.nextCursor ?? null).join(",") === "k1,k2",
      "runs without new successes keep the existing processed memory",
    );
  }

  // ---- 6. Merge dedupes and the FIFO cap bounds the list.
  {
    assert(mergeProcessedDetailKeys(["a", "b"], ["b", "c"]).join(",") === "a,b,c", "merge dedupes");
    const many = Array.from({ length: MAX_PROCESSED_DETAIL_KEYS + 5 }, (_, index) => `key-${index}`);
    const merged = mergeProcessedDetailKeys(many, ["fresh-1", "fresh-2"]);
    assert(merged.length === MAX_PROCESSED_DETAIL_KEYS, "capped merge stays at the limit");
    assert(merged[0] === "key-7", "oldest keys are evicted first (FIFO)");
    assert(merged[merged.length - 1] === "fresh-2", "newest keys survive eviction");
  }
};

void main().then(() => {
  if (failures.length > 0) {
    console.error(`\n${failures.length} failing assertion(s)`);
    process.exit(1);
  }
  console.log("\nPublic detail-memory tests passed.");
}, (error) => {
  console.error(error);
  process.exit(1);
});

