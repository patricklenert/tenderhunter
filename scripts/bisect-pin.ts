/** Pin the exact wedging row: log id BEFORE building each row (2026-12-21 prod wedge). */
import { db } from "../lib/db";
import { tenders, structuredData } from "../lib/schema";
import { and, eq, gt } from "drizzle-orm";
import { buildTenderIndexDocument } from "../lib/meilisearch";

async function main(): Promise<void> {
  const rows = await db
    .select({
      id: tenders.id,
      title: tenders.title,
      source: tenders.source,
      sourceKey: tenders.sourceKey,
      url: tenders.url,
      deadlineAt: tenders.deadlineAt,
      firstSeenAt: tenders.firstSeenAt,
      category: tenders.category,
      metadataJson: tenders.metadataJson,
      structuredJson: structuredData.jsonBlob,
      procedureType: tenders.procedureType,
      rawText: tenders.rawText,
      contractValueMax: tenders.contractValueMax,
      slug: tenders.slug,
      readinessStatus: tenders.readinessStatus,
    })
    .from(tenders)
    .leftJoin(structuredData, eq(structuredData.tenderId, tenders.id))
    .where(and(eq(tenders.qualityStatus, "qualified"), gt(tenders.id, 69000)))
    .orderBy(tenders.id);

  for (const row of rows) {
    console.error(`[pin] building id=${row.id} rawLen=${row.rawText?.length ?? 0} jsonType=${typeof row.structuredJson} jsonLen=${typeof row.structuredJson === "string" ? (row.structuredJson as string).length : 0}`);
    buildTenderIndexDocument(row);
  }
  console.log("[pin] done");
  process.exit(0);
}

main().catch((e) => { console.error("[pin] failed", e); process.exit(1); });
