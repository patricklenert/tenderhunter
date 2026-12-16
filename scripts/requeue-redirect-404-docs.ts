/**
 * Removes documents and resource rows that 404ed because eVergabe-family
 * relative document links were resolved against the pre-redirect
 * projectForwarding.do/notice URL instead of the final /project/<id>/de/overview
 * URL (see resolveDocumentHref in lib/resource-url.ts), and re-queues the
 * affected tenders. Run inside the worker container AFTER deploy.
 *
 * Usage: tsx --tsconfig tsconfig.json scripts/requeue-redirect-404-docs.ts [--apply]
 * Without --apply it prints host / source_key / readiness+quality counts only.
 */
import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { db, closeDatabase } from "@/lib/db";
import { documents, tenderResources, tenders } from "@/lib/schema";
import { queueTenderProcessing } from "@/lib/pipeline";

const apply = process.argv.includes("--apply");

const REDIRECT_404_PATH_PREFIXES = [
  "/VMPCenter/public",
  "/VMPSatellite/public",
  "/Vergabe/public",
  "/Satellite/public",
  "/VMPSatellite/notice",
  "/Satellite/notice",
] as const;

// Match the path prefix right after the origin, not anywhere in the URL.
const PATH_PREFIX_REGEX = `^https?://[^/]+/(?:${REDIRECT_404_PATH_PREFIXES.map((prefix) => prefix.slice(1)).join("|")})/`;
const STAGGER_MS = 3_000;

type CandidateDocument = {
  documentId: number;
  tenderId: number;
  url: string;
  sourceKey: string | null;
  readinessStatus: string;
  qualityStatus: string;
};

const hostOf = (url: string): string => {
  try {
    return new URL(url).host;
  } catch {
    return "(ungueltige URL)";
  }
};

const summarize = (
  rows: CandidateDocument[],
  keyOf: (row: CandidateDocument) => string,
): Map<string, { tenders: Set<number>; documents: number }> => {
  const groups = new Map<string, { tenders: Set<number>; documents: number }>();
  for (const row of rows) {
    const key = keyOf(row);
    const entry = groups.get(key) ?? { tenders: new Set<number>(), documents: 0 };
    entry.tenders.add(row.tenderId);
    entry.documents += 1;
    groups.set(key, entry);
  }
  return groups;
};

const printGroups = (label: string, groups: Map<string, { tenders: Set<number>; documents: number }>): void => {
  console.log(`\n${label}:`);
  const entries = [...groups.entries()].sort((a, b) => b[1].documents - a[1].documents || a[0].localeCompare(b[0]));
  for (const [key, value] of entries) {
    console.log(`  ${key}: ${value.documents} Dokumente in ${value.tenders.size} Tendern`);
  }
};

const main = async (): Promise<void> => {
  const rows = await db
    .select({
      documentId: documents.id,
      tenderId: documents.tenderId,
      url: documents.url,
      sourceKey: tenders.sourceKey,
      readinessStatus: tenders.readinessStatus,
      qualityStatus: tenders.qualityStatus,
    })
    .from(documents)
    .innerJoin(tenders, eq(tenders.id, documents.tenderId))
    .where(and(
      eq(documents.downloadStatus, "failed"),
      sql`${documents.errorMessage} ILIKE ${"%HTTP 404%"}`,
      sql`${documents.url} ~ ${PATH_PREFIX_REGEX}`,
      or(isNull(tenders.deadlineAt), sql`${tenders.deadlineAt} > now()`),
      sql`${tenders.qualityStatus} <> 'duplicate'`,
    ));

  const matches: CandidateDocument[] = rows.flatMap((row) =>
    row.url ? [{ ...row, url: row.url }] : [],
  );

  const documentsByTender = new Map<number, { documentIds: number[]; urls: string[] }>();
  for (const row of matches) {
    const entry = documentsByTender.get(row.tenderId) ?? { documentIds: [], urls: [] };
    entry.documentIds.push(row.documentId);
    entry.urls.push(row.url);
    documentsByTender.set(row.tenderId, entry);
  }

  console.log(
    `[requeue-redirect-404-docs] ${apply ? "APPLY" : "DRY-RUN"}: ${matches.length} 404-Dokumente `
    + `in ${documentsByTender.size} Tendern (aktiv, quality_status <> 'duplicate').`,
  );
  printGroups("Nach Host", summarize(matches, (row) => hostOf(row.url)));
  printGroups("Nach source_key", summarize(matches, (row) => row.sourceKey ?? "(leer)"));
  printGroups("Nach readiness_status / quality_status", summarize(
    matches,
    (row) => `${row.readinessStatus} / ${row.qualityStatus}`,
  ));

  if (!apply) {
    console.log("\nDry-Run: keine Daten geändert. Mit --apply ausfuehren.");
    return;
  }

  const tenderIds = [...documentsByTender.keys()].sort((a, b) => a - b);
  let removedDocuments = 0;
  let removedResources = 0;
  let queuedTenders = 0;
  for (const [index, tenderId] of tenderIds.entries()) {
    const entry = documentsByTender.get(tenderId)!;
    const urls = Array.from(new Set(entry.urls));

    const deletedDocuments = await db
      .delete(documents)
      .where(and(
        eq(documents.tenderId, tenderId),
        inArray(documents.id, entry.documentIds),
        eq(documents.downloadStatus, "failed"),
      ))
      .returning({ id: documents.id });
    removedDocuments += deletedDocuments.length;

    const deletedResources = await db
      .delete(tenderResources)
      .where(and(
        eq(tenderResources.tenderId, tenderId),
        inArray(tenderResources.url, urls),
      ))
      .returning({ id: tenderResources.id });
    removedResources += deletedResources.length;

    const bumped = await db
      .update(tenders)
      .set({
        version: sql`${tenders.version} + 1`,
        readinessStatus: "pending",
        readinessReason: "redirect-404-requeue",
        readinessUpdatedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(tenders.id, tenderId))
      .returning({ version: tenders.version });
    if (bumped.length === 0) continue;
    await queueTenderProcessing(tenderId, undefined, new Date(Date.now() + index * STAGGER_MS));
    queuedTenders += 1;

    if ((index + 1) % 200 === 0 || index === tenderIds.length - 1) {
      console.log(`[requeue-redirect-404-docs] ${index + 1}/${tenderIds.length} Tender verarbeitet (${queuedTenders} neu eingeplant).`);
    }
  }

  console.log(
    `requeue-redirect-404-docs: ${removedDocuments} fehlgeschlagene Dokumente und ${removedResources} Ressourcen-Zeilen `
    + `in ${queuedTenders} Tendern entfernt/bereinigt; ${queuedTenders} Tender neu eingeplant (runAfter gestaffelt ${STAGGER_MS} ms).`,
  );
};

void main()
  .then(() => closeDatabase())
  .then(() => process.exit(0))
  .catch((error) => {
    console.error("requeue-redirect-404-docs fehlgeschlagen:", error);
    process.exit(1);
  });
