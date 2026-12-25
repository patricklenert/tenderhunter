/**
 * Regression: blocked tenders must not treadmill on rediscovery.
 *
 * rejectBlockedTender clears raw_text; the sweep re-supplies the unchanged
 * listing summary on every run. Before the fix that looked like a change,
 * bumped the tender version and re-ran the whole pipeline (version 99+).
 * The sweep's upsert must be a no-op for blocked tenders, and
 * recoverTenderProcessing must not flip them back into the pipeline.
 */
import { upsertTender, recoverTenderProcessing } from "@/lib/pipeline";
import { db } from "@/lib/db";
import { tenders } from "@/lib/schema";
import { eq } from "drizzle-orm";
import type { JsonValue } from "@/lib/types";

const BLOCKED_TEST_ID = Number(process.env.BLOCKED_TEST_ID ?? 3909);

const main = async () => {
  const [tender] = await db
    .select({
      id: tenders.id,
      version: tenders.version,
      source: tenders.source,
      sourceKey: tenders.sourceKey,
      url: tenders.url,
      title: tenders.title,
      externalId: tenders.externalId,
      metadataJson: tenders.metadataJson,
      deadlineAt: tenders.deadlineAt,
      category: tenders.category,
      rawText: tenders.rawText,
      readinessStatus: tenders.readinessStatus,
      llmRelevant: tenders.llmRelevant,
    })
    .from(tenders)
    .where(eq(tenders.id, BLOCKED_TEST_ID))
    .limit(1);

  if (!tender) throw new Error(`Tender ${BLOCKED_TEST_ID} nicht gefunden`);
  if (tender.readinessStatus !== "blocked") throw new Error(`Tender ${tender.id} ist nicht blocked (${tender.readinessStatus})`);
  if (tender.rawText?.trim()) throw new Error(`Tender ${tender.id} hat raw_text — Flip-Flop-Prämisse verletzt`);

  const meta = (tender.metadataJson ?? {}) as Record<string, JsonValue>;
  const description = typeof meta.description === "string" ? meta.description : tender.title;
  if (!tender.title) throw new Error(`Tender ${tender.id} hat keinen Titel`);
  const upserted = await upsertTender({
    source: tender.source,
    sourceKey: tender.sourceKey ?? undefined,
    url: tender.url,
    title: tender.title,
    externalId: tender.externalId ?? undefined,
    metadata: {
      ...meta,
      // discovered_at flips every sweep; sameValue must ignore it.
      discovered_at: new Date().toISOString(),
    },
    deadlineAt: tender.deadlineAt,
    category: tender.category,
    // The sweep passes the unchanged listing summary while the blocked row
    // stores raw_text = NULL — exactly the loop precondition.
    rawText: description,
    llmRelevant: tender.llmRelevant ?? undefined,
  });

  const [after] = await db
    .select({ version: tenders.version, readinessStatus: tenders.readinessStatus })
    .from(tenders)
    .where(eq(tenders.id, tender.id))
    .limit(1);

  if (upserted.changed) throw new Error(`Upsert meldet changed=true — Treadmill lebt (v${tender.version} -> v${after?.version})`);
  if ((after?.version ?? 0) !== tender.version) throw new Error(`Version gebumpt: ${tender.version} -> ${after?.version}`);
  if (after?.readinessStatus !== "blocked") throw new Error(`Readiness geflippt: ${tender.readinessStatus} -> ${after?.readinessStatus}`);

  await recoverTenderProcessing(tender.id);
  const [postRecovery] = await db
    .select({ readinessStatus: tenders.readinessStatus, updatedAt: tenders.updatedAt })
    .from(tenders)
    .where(eq(tenders.id, tender.id))
    .limit(1);
  if (postRecovery?.readinessStatus !== "blocked") throw new Error(`Recovery geflippt readiness: ${postRecovery?.readinessStatus}`);

  console.log(`blocked-upsert-idempotent: OK (Tender #${tender.id} v${tender.version}, changed=false, readiness=blocked nach Upsert+Recovery)`);
  process.exit(0);
};

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
