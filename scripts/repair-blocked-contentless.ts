import "dotenv/config";
import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "../lib/db";
import { documents, structuredData, tenders } from "../lib/schema";
import { markCatalogDirty } from "../lib/catalog";
import { recoverTenderProcessing } from "../lib/pipeline";
import { buildDocumentAnalysis, type AnalyzedDocument } from "../lib/document-analysis";
import { evaluateTenderReadiness } from "../lib/tender-readiness";

// Repariert qualifizierte Ausschreibungen, die seit dem Junk-Ressourcen-Harvest
// auf readiness='blocked' stranden: ihre "Dokumente" waren Portalseiten
// (navigation_page — z. B. it-ausschreibung.de/anbieter/<id>), deren
// Download-Fehler die Dokumentanalyse auf coverageStatus='blocked' setzte.
// blocked-Tender werden nie gescorbt (isScorableReadiness), auch wenn
// raw_text + Struktur vollständig sind — 97 it-ausschreibung- und 1 BEMZ-Tender
// mit laufenden Fristen blieben dadurch unscored.
// Der Fehlerklass-Fix (Junk-Nav-Links werden vor dem Download verworfen) ist
// produktiv; dieses Skript löscht nur die Junk-Dokumentzeilen und startet die
// Pipeline über recoverTenderProcessing neu. Teilnahme-Wälle
// (participation_required, VMPSatellite/cosinex) bleiben bewusst 'blocked'.

const apply = process.argv.includes("--apply");

const JUNK_DOC_ERROR = "Zugriffsblockierte Seite statt Dokument (navigation_page)";

const main = async (): Promise<void> => {
  const rows = await db
    .select({
      id: tenders.id,
      title: tenders.title,
      deadlineAt: tenders.deadlineAt,
      rawText: tenders.rawText,
      confidence: structuredData.confidence,
      docCount: sql<number>`(SELECT count(*) FROM documents d WHERE d.tender_id = ${tenders.id})`,
      junkCount: sql<number>`(SELECT count(*) FROM documents d WHERE d.tender_id = ${tenders.id} AND d.download_status = 'failed' AND d.error_message LIKE ${`%${JUNK_DOC_ERROR}%`})`,
      otherDocCount: sql<number>`(SELECT count(*) FROM documents d WHERE d.tender_id = ${tenders.id} AND NOT (d.download_status = 'failed' AND d.error_message LIKE ${`%${JUNK_DOC_ERROR}%`}))`,
    })
    .from(tenders)
    .innerJoin(structuredData, eq(structuredData.tenderId, tenders.id))
    .where(and(
      eq(tenders.qualityStatus, "qualified"),
      eq(tenders.readinessStatus, "blocked"),
      sql`${tenders.rawText} IS NOT NULL AND BTRIM(${tenders.rawText}) <> ''`,
      sql`NOT EXISTS (SELECT 1 FROM documents d WHERE d.tender_id = ${tenders.id} AND d.download_status = 'downloaded')`,
    ));
  const candidates = rows.filter((row) => row.docCount > 0 && row.docCount === row.junkCount);
  console.log(`[repair-blocked] Modus: ${apply ? "APPLY" : "DRY-RUN"}`);
  console.log(`[repair-blocked] Kandidaten (alle Dokumente = navigation_page-Junk): ${candidates.length} (qualified+blocked gesamt: ${rows.length})`);
  for (const row of candidates) {
    console.log(`#${row.id} (${row.deadlineAt?.toISOString().slice(0, 10) ?? "offen"}) ${row.docCount} Junk-Dokumente — ${(row.title ?? "").slice(0, 70)}`);
  }
  if (rows.length > candidates.length) {
    console.log(`[repair-blocked] ${rows.length - candidates.length} qualified+blocked mit gemischten/realen Dokumenten bleiben unangetastet.`);
  }

  if (!apply) return;

  for (const row of candidates) {
    const deleted = await db.delete(documents)
      .where(and(
        eq(documents.tenderId, row.id),
        inArray(documents.downloadStatus, ["failed"]),
        sql`${documents.errorMessage} LIKE ${`%${JUNK_DOC_ERROR}%`}`,
      ))
      .returning({ id: documents.id });
    const analysis = buildDocumentAnalysis([] as AnalyzedDocument[]);
    const readiness = evaluateTenderReadiness({
      qualityStatus: "qualified",
      rawText: row.rawText,
      structuredExists: true,
      structuredConfidence: row.confidence ?? null,
      documentAnalysis: analysis,
    });
    if (!["ready", "partial"].includes(readiness.status)) {
      console.warn(`[repair-blocked] Tender #${row.id}: Readiness blieb '${readiness.status}' (${readiness.reason}) — übersprungen.`);
      continue;
    }
    await db.update(tenders).set({
      readinessStatus: readiness.status,
      readinessReason: readiness.reason,
      readinessUpdatedAt: new Date(),
      updatedAt: new Date(),
    }).where(and(eq(tenders.id, row.id), eq(tenders.readinessStatus, "blocked")));
    await markCatalogDirty([row.id]);
    await recoverTenderProcessing(row.id);
    console.log(`[repair-blocked] Tender #${row.id}: ${deleted.length} Junk-Dokumente entfernt, readiness='${readiness.status}', Pipeline neu eingereiht.`);
  }
};

main()
  .catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await db.$client.end({ timeout: 5 }).catch(() => undefined);
  });
