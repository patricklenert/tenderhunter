import "dotenv/config";
import { and, eq, sql } from "drizzle-orm";
import { db } from "../lib/db";
import { documents, structuredData, tenders } from "../lib/schema";
import { markCatalogDirty } from "../lib/catalog";
import { recoverTenderProcessing } from "../lib/pipeline";
import { buildDocumentAnalysis, type AnalyzedDocument } from "../lib/document-analysis";
import { evaluateTenderReadiness } from "../lib/tender-readiness";
import { DOCUMENT_EXTENSION_PATTERN } from "../lib/resource-url";

// Die BEMZ-Export-Links (procurementDocuments -> metadata pdf_urls) sind
// Portal-Landingpages, nie Dateien (0/7834 Zeilen tragen eine Datei-URL):
// Login-Walls (NetServer-Controller, vergabe24/vergabeunterlagen, evergabe
// Dashboards), die den Download immer scheitern lassen (navigation_page),
// den Tender dauerhaft auf blocked stranden, den KRITISCH-Audit-Alert
// (download_failure_rate 100 %) am Leben halten und als "Dokumente" auf der
// Detailseite angezeigt werden. Dies entfernt die Junk-URLs aus bestehenden
// bemz-Metadaten und die zugehoerigen failed-Dokumentzeilen; blocked-Tender
// werden wie in repair-blocked-contentless neu eingereiht. Der Boundary-Fix
// (addDocument-Datei-Gate in lib/bemz-notices.ts) verhindert Neu-Eintrag.

const apply = process.argv.includes("--apply");

const JUNK_DOC_ERROR = "Zugriffsblockierte Seite statt Dokument (navigation_page)";
const isFileUrl = (url: string): boolean => DOCUMENT_EXTENSION_PATTERN.test(url);

const main = async (): Promise<void> => {
  const rows = await db
    .select({
      id: tenders.id,
      title: tenders.title,
      qualityStatus: tenders.qualityStatus,
      readinessStatus: tenders.readinessStatus,
      rawText: tenders.rawText,
      metadata: tenders.metadataJson,
      confidence: structuredData.confidence,
    })
    .from(tenders)
    .leftJoin(structuredData, eq(structuredData.tenderId, tenders.id))
    .where(and(
      eq(tenders.sourceKey, "bemz"),
      sql`${tenders.metadataJson} -> 'pdf_urls' IS NOT NULL`,
    ));

  let stripped = 0;
  let junkDocs = 0;
  let unblocked = 0;
  const dirtyIds: number[] = [];

  for (const row of rows) {
    const metadata = (row.metadata ?? {}) as Record<string, unknown>;
    const pdfUrls = Array.isArray(metadata.pdf_urls) ? (metadata.pdf_urls as unknown[]) : [];
    const keep = pdfUrls.filter((url): url is string => typeof url === "string" && isFileUrl(url));
    if (keep.length === pdfUrls.length) continue;

    const junkUrls = pdfUrls.filter((url) => typeof url === "string" && !isFileUrl(url));
    console.log(`#${row.id} (${row.readinessStatus}) ${junkUrls.length} Landingpage-URLs entfernen, ${keep.length} Datei-URLs bleiben — ${(row.title ?? "").slice(0, 70)}`);
    stripped += 1;
    if (!apply) continue;

    const metadataOut = { ...metadata, pdf_urls: keep };
    await db.update(tenders)
      .set({ metadataJson: metadataOut, updatedAt: new Date() })
      .where(eq(tenders.id, row.id));

    const deleted = await db.delete(documents)
      .where(and(
        eq(documents.tenderId, row.id),
        eq(documents.downloadStatus, "failed"),
        sql`${documents.errorMessage} LIKE ${`%${JUNK_DOC_ERROR}%`}`,
      ))
      .returning({ id: documents.id });
    junkDocs += deleted.length;
    dirtyIds.push(row.id);

    if (row.readinessStatus === "blocked" && row.qualityStatus === "qualified") {
      const analysis = buildDocumentAnalysis([] as AnalyzedDocument[]);
      const readiness = evaluateTenderReadiness({
        qualityStatus: "qualified",
        rawText: row.rawText,
        structuredExists: true,
        structuredConfidence: row.confidence ?? null,
        documentAnalysis: analysis,
      });
      if (!["ready", "partial"].includes(readiness.status)) {
        console.warn(`#${row.id}: Readiness blieb '${readiness.status}' (${readiness.reason}) — übersprungen.`);
        continue;
      }
      await db.update(tenders).set({
        readinessStatus: readiness.status,
        readinessReason: readiness.reason,
        readinessUpdatedAt: new Date(),
        updatedAt: new Date(),
      }).where(and(eq(tenders.id, row.id), eq(tenders.readinessStatus, "blocked")));
      await recoverTenderProcessing(row.id);
      unblocked += 1;
    }
  }

  if (apply && dirtyIds.length > 0) await markCatalogDirty(dirtyIds);
  console.log(`[backfill-bemz-pdf-urls] Modus: ${apply ? "APPLY" : "DRY-RUN"} — ${stripped} Tender bereinigt, ${junkDocs} Junk-Dokumentzeilen gelöscht, ${unblocked} blockierte neu eingereiht.`);
};

main()
  .catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await db.$client.end({ timeout: 5 }).catch(() => undefined);
  });
