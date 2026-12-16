/**
 * Removes service.bund.de junk harvested by page-based resource discovery for
 * bund-rss tenders: chrome exports parsed as "tender documents"
 * (Anschriftenverzeichnis, site.webmanifest ...), 404ing IMPORTE listing pages
 * and ~15 navigation tender_resources rows per notice. Strips the matching
 * [ROLLEN:] sections from tender rawText and requeues tenders whose rawText
 * contained junk document sections. Run inside the worker container AFTER the
 * bund-rss discovery skip (see discoverTenderResources) is deployed.
 */
import { and, eq, inArray, like, sql } from "drizzle-orm";
import { db, closeDatabase } from "@/lib/db";
import { documents, tenderResources, tenders } from "@/lib/schema";
import { queueTenderProcessing, removeParsedDocumentSections } from "@/lib/pipeline";

const main = async (): Promise<void> => {
  const junkDocs = await db
    .select({ id: documents.id, tenderId: documents.tenderId })
    .from(documents)
    .where(like(documents.url, "%service.bund.de%"));

  const docIdsByTender = new Map<number, number[]>();
  for (const doc of junkDocs) {
    const ids = docIdsByTender.get(doc.tenderId) ?? [];
    ids.push(doc.id);
    docIdsByTender.set(doc.tenderId, ids);
  }

  // Tenders whose rawText merged junk document text need a full reprocess;
  // the rest only loses dead 404/chrome rows.
  const pollutedTenderIds: number[] = [];
  for (const [tenderId, docIds] of docIdsByTender) {
    const tenderRows = await db
      .select({ rawText: tenders.rawText })
      .from(tenders)
      .where(eq(tenders.id, tenderId))
      .limit(1);
    const rawText = tenderRows[0]?.rawText ?? null;
    const cleaned = removeParsedDocumentSections(rawText, docIds);
    if (cleaned !== (rawText ?? "").trim()) {
      await db.update(tenders).set({ rawText: cleaned || null, updatedAt: new Date() })
        .where(eq(tenders.id, tenderId));
      pollutedTenderIds.push(tenderId);
    }
    await db.delete(documents).where(inArray(documents.id, docIds));
    await db.delete(tenderResources).where(and(
      eq(tenderResources.tenderId, tenderId),
      like(tenderResources.url, "%service.bund.de%"),
    ));
  }

  for (const tenderId of pollutedTenderIds) {
    const bumped = await db
      .update(tenders)
      .set({
        version: sql`${tenders.version} + 1`,
        readinessStatus: "pending",
        readinessReason: "bund-rss-junk-cleanup",
        readinessUpdatedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(tenders.id, tenderId))
      .returning({ version: tenders.version });
    if (bumped.length === 0) continue;
    await queueTenderProcessing(tenderId);
  }

  // Leftover junk resource rows on tenders that never produced a document
  // (the rows above only cover tenders that had downloaded/attempted files).
  const leftoverResources = await db
    .delete(tenderResources)
    .where(like(tenderResources.url, "%service.bund.de%"))
    .returning({ id: tenderResources.id });
  console.log(`cleanup-bund-rss-junk: ${leftoverResources.length} uebriggebliebene Ressourcen-Zeilen entfernt.`);

  console.log(
    `cleanup-bund-rss-junk: ${junkDocs.length} Dokumente in ${docIdsByTender.size} Tendern entfernt, `
    + `${pollutedTenderIds.length} Tender(s) neu eingeplant.`,
  );
};

void main()
  .then(() => closeDatabase())
  .then(() => process.exit(0))
  .catch((error) => {
    console.error("cleanup-bund-rss-junk fehlgeschlagen:", error);
    process.exit(1);
  });
