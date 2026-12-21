import "dotenv/config";
import { and, eq, isNull, sql } from "drizzle-orm";
import { db } from "../lib/db";
import { documents, tenders } from "../lib/schema";
import { markCatalogDirty } from "../lib/catalog";
import { recoverTenderProcessing } from "../lib/pipeline";

// Repariert Ausschreibungen, die fälschlich als "paywall_or_terms" verworfen
// wurden, weil der RIB-Tender-"Nutzungsbedingungen für Bieter"-Boilerplate-PDF
// (meinauftrag.rib.de hängt ihn an jede Detailseite) als Tender-Rohtext geparst
// wurde. Der Validator (lib/public-content-quality.ts) verwirft den Dump jetzt;
// dieses Skript dreht die pauschale Ablehnung zurück und startet die Pipeline
// neu. Nur ausführen, wenn das Worker-Image den Validator-Fix trägt.

const apply = process.argv.includes("--apply");

const main = async (): Promise<void> => {
  const rows = await db
    .select({
      id: tenders.id,
      title: tenders.title,
      deadlineAt: tenders.deadlineAt,
      rawText: tenders.rawText,
      description: sql<string | null>`${tenders.metadataJson} ->> 'description'`,
      hasRibTerms: sql<boolean>`EXISTS (
        SELECT 1 FROM documents d
        WHERE d.tender_id = ${tenders.id}
          AND d.download_status = 'downloaded'
          AND d.extracted_text ILIKE '%nutzungsbedingungen für bieter%'
      )`,
    })
    .from(tenders)
    .where(and(
      eq(tenders.qualityStatus, "rejected"),
      sql`${tenders.qualityReason} ILIKE '%paywall_or_terms%'`,
    ));
  const candidates = rows.filter((row) => row.hasRibTerms);
  console.log(`[repair-paywall] Modus: ${apply ? "APPLY" : "DRY-RUN"}`);
  console.log(`[repair-paywall] Kandidaten: ${candidates.length} (paywall-rejected gesamt: ${rows.length})`);
  console.log(candidates.map((row) => `#${row.id} (deadline ${row.deadlineAt?.toISOString() ?? "offen"})`).join(", ") || "Keine Kandidaten.");

  if (!apply) return;

  for (const row of candidates) {
    const restoredText = (row.description ?? "").trim().slice(0, 20_000);
    await db
      .update(tenders)
      .set({
        qualityStatus: "candidate",
        qualityReason: null,
        readinessStatus: "pending",
        readinessReason: "Erneute Analyse nach Boilerplate-Reparatur.",
        readinessUpdatedAt: new Date(),
        contentFingerprint: null,
        duplicateOfTenderId: null,
        // rejectBlockedTender hatte raw_text geleert; die Listing-Summary aus
        // dem Metadata ist die verbleibende Quelle des Ausschreibungsinhalts.
        rawText: restoredText.length >= 20 ? restoredText : row.rawText ?? null,
        updatedAt: new Date(),
      })
      .where(and(eq(tenders.id, row.id), eq(tenders.qualityStatus, "rejected")));
    // Verwaiste Boilerplate-Struktur theoretisch möglich — Bestandteile wurden
    // beim Reject gelöscht; dieser Delete ist nur ein No-op-Sicherheitsnetz.
    await db.execute(sql`DELETE FROM structured_data WHERE tender_id = ${row.id}`);
    await markCatalogDirty([row.id]);
    await recoverTenderProcessing(row.id);
    console.log(`[repair-paywall] Tender #${row.id} zurückgesetzt und Pipeline erneut eingereiht.`);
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
