/**
 * Backfill: durch die Quality-Gate-Regression falsch abgelehnte Tender neu bewerten.
 *
 * assessTenderQuality lehnte redaktionelle Kurzbeschreibungen (z. B.
 * it-ausschreibung.de, ~96 % Rejects seit KW 2026-12-07) mit "Zu wenig
 * ausschreibungsrelevante Signale" ab, obwohl die Strukturierung Hard Facts
 * (Frist, Ort) geliefert hatte — die Signals-Branch ignorierte
 * extractedSignals (Fix 2026-12-23: Ausnahme ab extractedSignals >= 2, wie in
 * der Navigations-Branch bereits üblich). Betroffene Tender (genau dieser
 * Reject-Grund, Struktur mit Frist UND Ort, nicht abgelaufen) werden auf
 * 'candidate' zurückgesetzt und erhalten einen structure_tender-Neulauf, der
 * das korrigierte Gate ausführt.
 *
 * Ausführen im Container (DB nur im Compose-Netz erreichbar):
 *   docker exec -w /app tenderhunter-worker node_modules/.bin/tsx scripts/backfill-hardfacts-rejected.ts [--dry-run] [--limit N]
 */
import { and, eq, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { jobs, structuredData, tenders } from "@/lib/schema";
import { queueTenderStage } from "@/lib/pipeline";
import { JOB_STRUCTURE } from "@/lib/types";

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const limitArgIndex = args.indexOf("--limit");
const limit = limitArgIndex >= 0 ? Number(args[limitArgIndex + 1]) || 500 : 500;

const REJECTED_SIGNALS_REASON = "Zu wenig ausschreibungsrelevante Signale nach der Strukturierung.";
const KEY_SUFFIX = "gate-fix-2026-12-23";

const selectWronglyRejected = async () =>
  db
    .select({
      id: tenders.id,
      version: tenders.version,
      deadlineAt: tenders.deadlineAt,
      sourceKey: tenders.sourceKey,
    })
    .from(tenders)
    .innerJoin(structuredData, eq(structuredData.tenderId, tenders.id))
    .where(and(
      eq(tenders.qualityStatus, "rejected"),
      eq(tenders.qualityReason, REJECTED_SIGNALS_REASON),
      sql`(${structuredData.jsonBlob} -> 'hard_facts' ->> 'deadline') IS NOT NULL`,
      sql`BTRIM(${structuredData.jsonBlob} -> 'hard_facts' ->> 'deadline') <> ''`,
      sql`${tenders.deadlineAt} IS NOT NULL AND ${tenders.deadlineAt} > NOW()`,
    ))
    .orderBy(sql`${tenders.id} DESC`)
    .limit(limit);

const run = async (): Promise<void> => {
  const targets = await selectWronglyRejected();
  console.log(`[backfill-hardfacts] ${targets.length} falsch abgelehnte Tender gefunden.${dryRun ? " (dry-run)" : ""}`);
  const bySource = new Map<string, number>();
  for (const target of targets) bySource.set(target.sourceKey ?? "?", (bySource.get(target.sourceKey ?? "?") ?? 0) + 1);
  console.log("[backfill-hardfacts] nach Quelle:", JSON.stringify(Object.fromEntries(bySource)));
  if (dryRun) {
    process.exit(0);
  }

  let requeued = 0;
  let skippedActive = 0;
  for (const target of targets) {
    // Ein laufender oder wartender Structure-Job derselben Generation würde das
    // Zurücksetzen ohnehin überholen — nichts doppelt einreihen.
    const active = await db
      .select({ id: jobs.id })
      .from(jobs)
      .where(and(
        eq(jobs.type, JOB_STRUCTURE),
        sql`${jobs.payload} ->> 'tender_id' = ${String(target.id)}`,
        sql`${jobs.status} IN ('pending', 'running')`,
      ))
      .limit(1);
    if (active.length > 0) {
      skippedActive += 1;
      continue;
    }
    await db.update(tenders)
      .set({ qualityStatus: "candidate", qualityReason: null, updatedAt: new Date() })
      .where(eq(tenders.id, target.id));
    await queueTenderStage(JOB_STRUCTURE, target.id, { pipeline_version: target.version }, KEY_SUFFIX);
    requeued += 1;
    if (requeued % 50 === 0) console.log(`[backfill-hardfacts] ${requeued} Tender(s) neu eingereiht...`);
  }

  console.log(JSON.stringify({ targets: targets.length, requeued, skipped_active: skippedActive }));
  process.exit(0);
};

void run();
