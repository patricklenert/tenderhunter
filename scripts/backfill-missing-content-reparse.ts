/**
 * One-off backfill for tenders whose official notice PDFs were wrongly
 * discarded as form boilerplate by the pre-fix isPopulatedTenderNotice
 * detector: parsed documents exist, but raw_text stayed empty, no
 * structure_tender was ever enqueued and the tender is stuck in
 * candidate/manual_review forever (recovery cannot help: there is nothing to
 * recover into, and unchanged rediscovery re-marks it "without usable
 * content").
 *
 * The fix (lib/public-content-quality.ts) now accepts these notices, so a
 * fresh pipeline generation re-parses the ALREADY EXTRACTED document text and
 * fills the tender. This script bumps the tender version (new fetch job key,
 * bypasses completed-job dedupe), resets readiness and re-queues processing.
 * Documents newer than the refresh window are not re-downloaded.
 *
 * Usage: npx tsx --tsconfig tsconfig.json scripts/backfill-missing-content-reparse.ts [--apply] [--limit=N]
 * Without --apply it is a dry run: it prints the matching count and a sample.
 */
import { and, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { db } from "../lib/db";
import { documents, tenders } from "../lib/schema";
import { queueTenderProcessing } from "../lib/pipeline";

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const limitArg = args.find((arg) => arg.startsWith("--limit="));
const limit = limitArg ? Math.max(1, Number.parseInt(limitArg.slice("--limit=".length), 10) || 500) : 500;

const matchingConditions = and(
  inArray(tenders.qualityStatus, ["candidate", "qualified"]),
  isNull(tenders.duplicateOfTenderId),
  // Tenders this script already reset stay out (their fetch/parse generation
  // is still in flight; raw_text only fills after the drain).
  or(isNull(tenders.readinessReason), ne(tenders.readinessReason, "backfill-reparse")),
  or(
    isNull(tenders.rawText),
    sql`length(btrim(${tenders.rawText})) < 50`,
  ),
  // No structured_data row: the structure stage never ran for this tender.
  sql`NOT EXISTS (SELECT 1 FROM structured_data sd WHERE sd.tender_id = ${tenders.id})`,
  // At least one document was downloaded AND parsed to usable text: the
  // notice text already sits in extracted_text, only the detector rejected it.
  sql`EXISTS (
    SELECT 1 FROM ${documents}
    WHERE ${documents.tenderId} = ${tenders.id}
      AND ${documents.downloadStatus} = 'downloaded'
      AND ${documents.parseStatus} = 'parsed'
      AND length(coalesce(${documents.extractedText}, '')) >= 200
  )`,
);

const main = async (): Promise<void> => {
  const total = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(tenders)
    .where(matchingConditions);
  const totalCount = total[0]?.count ?? 0;
  console.log(`[backfill] ${apply ? "APPLY" : "DRY-RUN"}: ${totalCount} Kandidaten mit leerem raw_text, ohne structured_data, aber mit geparsten Dokumenten.`);
  if (totalCount === 0) {
    console.log("[backfill] nichts zu tun.");
    return;
  }

  const candidates = await db
    .select({
      id: tenders.id,
      version: tenders.version,
      source: tenders.source,
      title: tenders.title,
      url: tenders.url,
      readinessStatus: tenders.readinessStatus,
      firstSeenAt: tenders.firstSeenAt,
    })
    .from(tenders)
    .where(matchingConditions)
    .orderBy(tenders.id)
    .limit(limit);

  console.log(`[backfill] zeige bis zu ${limit} (gesamt ${totalCount}), aelteste zuerst:`);
  for (const candidate of candidates.slice(0, 20)) {
    console.log(`  #${candidate.id} [${candidate.source}] v${candidate.version} readiness=${candidate.readinessStatus} ${(candidate.title ?? "").slice(0, 80)}`);
  }
  if (totalCount > 20) console.log(`  … und ${totalCount - 20} weitere`);

  if (!apply) {
    console.log("[backfill] DRY-RUN: mit --apply ausfuehren (limit=" + limit + ").");
    return;
  }

  let queued = 0;
  let failed = 0;
  for (const candidate of candidates) {
    try {
      const updated = await db
        .update(tenders)
        .set({
          version: sql`${tenders.version} + 1`,
          readinessStatus: "pending",
          readinessReason: "backfill-reparse",
          readinessUpdatedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(and(eq(tenders.id, candidate.id), eq(tenders.version, candidate.version)))
        .returning({ version: tenders.version });
      // Optimistic guard: if another process bumped the version meanwhile,
      // skip this tender — it already entered a new generation.
      if (updated.length === 0) {
        console.warn(`[backfill] #${candidate.id} uebersprungen (Version veraendert sich parallel).`);
        continue;
      }
      await queueTenderProcessing(candidate.id);
      queued += 1;
    } catch (error) {
      failed += 1;
      console.error(`[backfill] #${candidate.id} fehlgeschlagen:`, error instanceof Error ? error.message : error);
    }
  }

  console.log(`[backfill] fertig: ${queued} neu eingeplant, ${failed} Fehler, ${Math.max(0, totalCount - candidates.length)} verbleibend (Script erneut laufen lassen).`);
};

void main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error("[backfill] fehlgeschlagen:", error);
    process.exit(1);
  });
