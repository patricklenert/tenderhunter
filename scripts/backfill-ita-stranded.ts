/**
 * Backfill: gestrandete it-ausschreibung-Tender neu einlesen.
 *
 * Der alte Detail-Parser übernahm den Gegenstandstext (Absatz nach dem ersten
 * <h3>) als Titel. Titel == Beschreibung führt dazu, dass die öffentliche
 * Projektion die Beschreibung als Titel-Duplikat verwirft: raw_text blieb leer,
 * fetch fand keine Dokumente, parse terminierte in manual_review. Diese Tenders
 * werden hier mit dem korrigierten Parser neu gelesen und über denselben
 * Upsert-Pfad wie der Scraper aktualisiert (Versions-Bump + Requeue inklusive).
 *
 * Ausführen im Container (DB nur im Compose-Netz erreichbar):
 *   docker exec -w /app tenderhunter-worker node_modules/.bin/tsx scripts/backfill-ita-stranded.ts
 */
import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { structuredData, tenders } from "@/lib/schema";
import {
  EVERGABE_DE_UA,
  buildPublicAccessLimitedDescription,
  buildPublicAccessLimitedDescriptionMarkdown,
  extractPublicPortalFacts,
  mapItAusschreibungDetail,
  parseItAusschreibungDetail,
  readPublicResponseText,
} from "@/lib/public-tender-scraper";
import { detectAccessPage } from "@/lib/access-page-detector";
import { classifyTenderRelevance } from "@/lib/tender-relevance";
import { parseDeadlineDate } from "@/lib/date-utils";
import { buildTenderDescriptionMarkdown } from "@/lib/tender-description";
import {
  isCanonicalPublicDescriptionMarkdown,
  normalizePublicDisplayCandidate,
  pickValidatedPublicProcedure,
  projectPublicDisplayFields,
} from "@/lib/public-content-quality";
import { recoverTenderProcessing, queueTenderProcessing, upsertTender } from "@/lib/pipeline";
import type { JsonValue } from "@/lib/types";

const args = process.argv.slice(2);
const limitArgIndex = args.indexOf("--limit");
const limit = limitArgIndex >= 0 ? Number(args[limitArgIndex + 1]) || 0 : 0;

const selectStranded = async (): Promise<Array<{ id: number; externalId: string | null; url: string }>> => {
  const rows = await db
    .select({ id: tenders.id, externalId: tenders.externalId, url: tenders.url })
    .from(tenders)
    .leftJoin(structuredData, eq(structuredData.tenderId, tenders.id))
    .where(and(
      eq(tenders.source, "it-ausschreibung"),
      eq(tenders.qualityStatus, "candidate"),
      eq(tenders.readinessStatus, "manual_review"),
      sql`(${tenders.rawText} IS NULL OR BTRIM(${tenders.rawText}) = '')`,
      sql`${structuredData.tenderId} IS NULL`,
    ))
    .orderBy(sql`${tenders.id} DESC`)
    .limit(limit > 0 ? limit : 500);
  return rows;
};

const refetchDetail = async (externalId: string, url: string): Promise<ReturnType<typeof mapItAusschreibungDetail>> => {
  const response = await fetch(url, {
    headers: { "User-Agent": EVERGABE_DE_UA, "Accept": "text/html" },
    redirect: "follow",
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }
  const html = await readPublicResponseText(response);
  if (!html || html.trim().length < 300) {
    throw new Error("Leere Detailseite");
  }
  if (detectAccessPage(html, { url }).blocked) {
    throw new Error("Zugriffsschutz erkannt");
  }
  const detail = parseItAusschreibungDetail(html);
  if (!detail) {
    throw new Error("Detail-Struktur nicht erkannt");
  }
  return mapItAusschreibungDetail(externalId, detail, url);
};

const run = async (): Promise<void> => {
  const targets = await selectStranded();
  console.log(`[backfill-ita] ${targets.length} gestrandete it-ausschreibung-Tender gefunden.`);
  let healed = 0;
  let refetched = 0;
  let unchanged = 0;
  let skippedExpired = 0;
  let errors = 0;
  let noDescription = 0;

  for (const target of targets) {
    try {
      if (!target.externalId) {
        console.warn(`[backfill-ita] #${target.id}: keine external_id`);
        errors += 1;
        continue;
      }
      const tender = await refetchDetail(target.externalId, target.url);
      if (!tender) {
        console.warn(`[backfill-ita] #${target.id}: Detail-Mapping fehlgeschlagen`);
        errors += 1;
        continue;
      }
      refetched += 1;

      const deadline = parseDeadlineDate(tender.deadline);
      if (deadline && deadline.getTime() < Date.now()) {
        // Gleiche Semantik wie der Scraper-Ingest: abgelaufene Ausschreibungen
        // werden nicht (re-)analysiert und bleiben als Archiv-Zustand stehen.
        skippedExpired += 1;
        continue;
      }

      const title = projectPublicDisplayFields({ title: tender.title }).title;
      if (!title) {
        console.warn(`[backfill-ita] #${target.id}: kein verwertbarer Titel (${target.url})`);
        errors += 1;
        continue;
      }
      const baseDisplay = projectPublicDisplayFields({ title, client: tender.client });
      const client = baseDisplay.client || "";
      const display = projectPublicDisplayFields({
        title,
        client,
        location: tender.location,
        summary: [tender.description, tender.scope],
      });
      const location = display.location || null;
      const description = tender.accessLimited
        ? buildPublicAccessLimitedDescription(title, extractPublicPortalFacts(tender.description))
        : display.description || "";
      if (!description) {
        noDescription += 1;
        continue;
      }
      const procedure = pickValidatedPublicProcedure(tender.procedure) || null;
      const referenceNumber = normalizePublicDisplayCandidate(tender.referenceNumber) ?? null;
      const scope = normalizePublicDisplayCandidate(tender.scope);
      const relevance = await classifyTenderRelevance({
        title,
        url: tender.sourceUrl,
        client,
        procedure: tender.procedure,
        description,
        scope,
        category: tender.category,
        cpvCodes: tender.cpvCodes,
      });
      const descriptionMarkdown = tender.accessLimited
        ? buildPublicAccessLimitedDescriptionMarkdown(title, extractPublicPortalFacts(tender.description))
        : buildTenderDescriptionMarkdown({
            client,
            procedure: tender.procedure,
            deadline: tender.deadline,
            location,
            value: tender.estimatedValue,
            duration: tender.duration,
            reference: referenceNumber,
            summary: description,
            scope,
            requirements: tender.requirements,
            awardCriteria: tender.awardCriteria,
            cpv: tender.cpvCodes,
          });
      const tenderMetadata: Record<string, JsonValue> = {
        client,
        description,
        ...(isCanonicalPublicDescriptionMarkdown(descriptionMarkdown) ? { descriptionMarkdown } : {}),
        ...(tender.accessLimited ? { access_limited: true } : {}),
        reference_number: referenceNumber,
        location,
        ...(procedure ? { procedure } : {}),
        ...(scope ? { subject: scope } : {}),
        pdf_urls: [],
        discovered_at: new Date().toISOString(),
        scraper: "public_tender_scraper",
      };
      const upserted = await upsertTender({
        source: tender.source,
        sourceKey: tender.sourceKey,
        url: tender.sourceUrl,
        title,
        metadata: tenderMetadata,
        externalId: tender.externalId ?? undefined,
        deadlineAt: deadline,
        category: tender.category,
        rawText: description,
        llmRelevant: relevance.relevant,
      });
      if (upserted.changed) {
        await queueTenderProcessing(upserted.id);
        healed += 1;
        if (healed % 25 === 0) console.log(`[backfill-ita] ${healed} Tender(s) aktualisiert...`);
      } else {
        unchanged += 1;
        await recoverTenderProcessing(upserted.id);
      }
    } catch (error) {
      errors += 1;
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[backfill-ita] #${target.id}: ${message}`);
    }
  }

  console.log(JSON.stringify({
    targets: targets.length,
    refetched,
    healed,
    unchanged,
    skipped_expired: skippedExpired,
    no_description: noDescription,
    errors,
  }));
  process.exit(0);
};

void run();
