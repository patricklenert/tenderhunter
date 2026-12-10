/**
 * Backfill: gestrandete bund-rss-Tender mit Inhalt versorgen.
 *
 * Seit dem Portal-Relaunch (2026-12-08) liefert der service.bund.de
 * Generator-Feed keine Beschreibungstexte. Bis zur Detailseiten-Anreicherung im
 * Scraper landeten fast alle bund-rss-Tender ohne raw_text in
 * candidate|manual_review ("Keine verwertbaren Ausschreibungsdokumente oder
 * Beschreibung vorhanden") und waren im Katalog unsichtbar. Der RSS-High-Water
 * liefert keine Rediscovery, also strandeten sie dauerhaft.
 *
 * Phase A (Generator-Aera, created_at > 2026-12-08): Detailseite holen und mit
 *   demselben Extraktor wie der Scraper auslesen (extractBundDetailFromHtml).
 * Phase B (alte jobsrss-Aera, created_at <= 2026-12-08, Detail-URLs tot):
 *   Prosa und Deadline aus dem vorhandenen Metadaten-descriptionMarkdown
 *   aufbauen (nur Ausschreibungen mit zukuenftiger Frist).
 * Beide Phasen upserten ueber denselben Pfad wie der Scraper und re-queueen die
 * Pipeline (fetch -> parse -> structure).
 *
 * Ausführen im Container (DB nur im Compose-Netz erreichbar):
 *   docker exec -w /app tenderhunter-worker node_modules/.bin/tsx scripts/backfill-bund-rss-details.ts --phase a
 *   docker exec -w /app tenderhunter-worker node_modules/.bin/tsx scripts/backfill-bund-rss-details.ts --phase b
 */
import { and, eq, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { structuredData, tenders } from "@/lib/schema";
import {
  extractBundDetailFromHtml,
  readPublicResponseText,
} from "@/lib/public-tender-scraper";
import { detectAccessPage } from "@/lib/access-page-detector";
import { classifyTenderRelevance } from "@/lib/tender-relevance";
import { parseDeadlineDate } from "@/lib/date-utils";
import { cleanPublicDescription } from "@/lib/public-tender-scraper";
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
const phaseArgIndex = args.indexOf("--phase");
const phase = phaseArgIndex >= 0 ? (args[phaseArgIndex + 1] ?? "a") : "a";
const GENERATOR_SWITCH = "2026-12-08";
const UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

interface BundDetailOutcome {
  title: string;
  client: string;
  location: string | null;
  deadline: string | null;
  procedure: string | null;
  referenceNumber: string | null;
  category: string;
  cpvCodes: string[];
  pdfUrls: string[];
  description: string;
  descriptionMarkdown: string;
}

/** Phase B: Felder aus dem alte-Aera-DescriptionMarkdown lesen. */
const fieldsFromLegacyMarkdown = (markdown: string): {
  client: string | null;
  procedure: string | null;
  deadlineIso: string | null;
  location: string | null;
  referenceNumber: string | null;
} => {
  const field = (label: string): string | null => {
    const match = markdown.match(new RegExp(`-\\s*\\*\\*${label}:?\\*\\*:?\\s*([^\\n]+)`, "i"));
    return match?.[1]?.trim() || null;
  };
  return {
    client: field("Auftraggeber"),
    procedure: field("Verfahren"),
    deadlineIso: field("Angebotsfrist"),
    location: field("Leistungsort") ?? field("Erfüllungsort"),
    referenceNumber: field("Referenz"),
  };
};

/** Prosa-Beschreibung aus Detail-Fakten — Form verifiziert gegen den
 * Display-Validator (Label-Zeilen wie "Vergabestelle: X" werden verworfen). */
const buildFactProse = (input: {
  client: string;
  procedure: string | null;
  deadlineText: string | null;
  location: string | null;
  head?: string | null;
  tags?: string[];
}): string => cleanPublicDescription(
  [
    input.client,
    input.head ? ` — ${input.head}` : "",
    input.tags && input.tags.length > 0 ? ` (${input.tags.slice(0, 4).join(", ")})` : "",
    input.deadlineText ? ` Angebotsfrist: ${input.deadlineText}.` : "",
    input.location ? ` Erfüllungsort: ${input.location}.` : "",
  ].filter(Boolean).join(""),
);

const selectGeneratorEra = async (): Promise<Array<{ id: number; url: string; externalId: string | null }>> => {
  const rows = await db
    .select({ id: tenders.id, url: tenders.url, externalId: tenders.externalId })
    .from(tenders)
    .leftJoin(structuredData, eq(structuredData.tenderId, tenders.id))
    .where(and(
      eq(tenders.source, "bund-rss"),
      eq(tenders.qualityStatus, "candidate"),
      eq(tenders.readinessStatus, "manual_review"),
      sql`(${tenders.rawText} IS NULL OR BTRIM(${tenders.rawText}) = '')`,
      sql`${tenders.createdAt} > ${GENERATOR_SWITCH}`,
      sql`${structuredData.tenderId} IS NULL`,
    ))
    .orderBy(sql`${tenders.id} DESC`)
    .limit(limit > 0 ? limit : 1000);
  return rows;
};

const selectLegacyEra = async (): Promise<Array<{ id: number; url: string; title: string | null; externalId: string | null; descriptionMarkdown: string }>> => {
  const rows = await db
    .select({
      id: tenders.id,
      url: tenders.url,
      title: tenders.title,
      externalId: tenders.externalId,
      descriptionMarkdown: sql<string>`${tenders.metadataJson} ->> 'descriptionMarkdown'`,
    })
    .from(tenders)
    .leftJoin(structuredData, eq(structuredData.tenderId, tenders.id))
    .where(and(
      eq(tenders.source, "bund-rss"),
      eq(tenders.qualityStatus, "candidate"),
      eq(tenders.readinessStatus, "manual_review"),
      sql`(${tenders.rawText} IS NULL OR BTRIM(${tenders.rawText}) = '')`,
      sql`${tenders.metadataJson} ? 'descriptionMarkdown'`,
      sql`${tenders.createdAt} <= ${GENERATOR_SWITCH}`,
      sql`${structuredData.tenderId} IS NULL`,
    ))
    .orderBy(sql`${tenders.id} DESC`)
    .limit(limit > 0 ? limit : 1000);
  return rows.filter((row) => row.descriptionMarkdown);
};

/** Persistiert einen Detail-Outcome ueber denselben Pfad wie der Scraper. */
const persistDetail = async (
  target: { id: number; url: string; externalId: string | null },
  outcome: BundDetailOutcome,
): Promise<"healed" | "unchanged" | "expired" | "no-description"> => {
  const deadline = outcome.deadline ? parseDeadlineDate(outcome.deadline) : null;
  if (deadline && deadline.getTime() < Date.now()) {
    // Gleiche Semantik wie der Scraper-Ingest: abgelaufene Ausschreibungen
    // werden nicht (re-)analysiert.
    return "expired";
  }
  const title = projectPublicDisplayFields({ title: outcome.title }).title;
  if (!title) return "no-description";
  const baseDisplay = projectPublicDisplayFields({ title, client: outcome.client });
  const client = baseDisplay.client || "";
  const display = projectPublicDisplayFields({
    title,
    client,
    location: outcome.location,
    summary: [outcome.description],
  });
  const location = display.location || null;
  const description = display.description || outcome.description;
  if (!description) return "no-description";
  const procedure = pickValidatedPublicProcedure(outcome.procedure) || null;
  const referenceNumber = normalizePublicDisplayCandidate(outcome.referenceNumber) ?? null;
  const scope = normalizePublicDisplayCandidate(null);
  const relevance = await classifyTenderRelevance({
    title,
    url: target.url,
    client,
    procedure: outcome.procedure,
    description,
    scope,
    category: outcome.category,
    cpvCodes: outcome.cpvCodes,
  });
  const descriptionMarkdown = isCanonicalPublicDescriptionMarkdown(outcome.descriptionMarkdown)
    ? outcome.descriptionMarkdown
    : "";
  const tenderMetadata: Record<string, JsonValue> = {
    client,
    description,
    ...(descriptionMarkdown ? { descriptionMarkdown } : {}),
    reference_number: referenceNumber,
    location,
    ...(procedure ? { procedure } : {}),
    pdf_urls: outcome.pdfUrls,
    discovered_at: new Date().toISOString(),
    scraper: "public_tender_scraper",
    bund_healed: new Date().toISOString(),
  };
  const upserted = await upsertTender({
    source: "bund-rss",
    sourceKey: "bund-rss",
    url: target.url,
    title,
    metadata: tenderMetadata,
    externalId: target.externalId ?? undefined,
    deadlineAt: deadline,
    category: outcome.category,
    rawText: description,
    llmRelevant: relevance.relevant,
  });
  if (upserted.changed) {
    await queueTenderProcessing(upserted.id);
    return "healed";
  }
  await recoverTenderProcessing(upserted.id);
  return "unchanged";
};

const run = async (): Promise<void> => {
  let healed = 0;
  let unchanged = 0;
  let skippedExpired = 0;
  let noDescription = 0;
  let errors = 0;
  let processed = 0;

  if (phase === "a" || phase === "all") {
    const targets = await selectGeneratorEra();
    console.log(`[backfill-bund-rss] Phase A: ${targets.length} Generator-Aera-Tender (Detailseiten).`);
    for (const target of targets) {
      processed += 1;
      try {
        const response = await fetch(target.url.replace(/&amp;/g, "&"), {
          headers: { "User-Agent": UA, "Accept": "text/html" },
          redirect: "follow",
          signal: AbortSignal.timeout(30_000),
        });
        if (response.status === 404 || response.status === 410) {
          errors += 1;
          console.warn(`[backfill-bund-rss] #${target.id}: Detailseite weg (HTTP ${response.status})`);
          continue;
        }
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const html = await readPublicResponseText(response);
        if (detectAccessPage(html, { url: target.url }).blocked) {
          errors += 1;
          console.warn(`[backfill-bund-rss] #${target.id}: Zugriffsschutz`);
          continue;
        }
        const extracted = extractBundDetailFromHtml(html, target.url.replace(/&amp;/g, "&"));
        if (!extracted) {
          errors += 1;
          console.warn(`[backfill-bund-rss] #${target.id}: Detail-Struktur nicht erkannt`);
          continue;
        }
        const result = await persistDetail(target, {
          title: extracted.title,
          client: extracted.client,
          location: extracted.location,
          deadline: extracted.deadline,
          procedure: extracted.procedure ?? null,
          referenceNumber: extracted.referenceNumber,
          category: extracted.category,
          cpvCodes: extracted.cpvCodes ?? [],
          pdfUrls: extracted.pdfUrls ?? [],
          description: extracted.description,
          descriptionMarkdown: extracted.descriptionMarkdown,
        });
        if (result === "healed") {
          healed += 1;
          if (healed % 25 === 0) console.log(`[backfill-bund-rss] ${healed} Tender(s) aktualisiert...`);
        } else if (result === "unchanged") unchanged += 1;
        else if (result === "expired") skippedExpired += 1;
        else noDescription += 1;
      } catch (error) {
        errors += 1;
        const message = error instanceof Error ? error.message : "unbekannt";
        console.warn(`[backfill-bund-rss] #${target.id} Fehler: ${message}`);
      }
    }
  }

  if (phase === "b" || phase === "all") {
    const targets = await selectLegacyEra();
    console.log(`[backfill-bund-rss] Phase B: ${targets.length} alte-Aera-Tender mit descriptionMarkdown.`);
    for (const target of targets) {
      processed += 1;
      try {
        const fields = fieldsFromLegacyMarkdown(target.descriptionMarkdown);
        if (!fields.client || !fields.deadlineIso) {
          noDescription += 1;
          continue;
        }
        const deadlineDate = new Date(fields.deadlineIso);
        if (Number.isNaN(deadlineDate.getTime()) || deadlineDate.getTime() < Date.now()) {
          skippedExpired += 1;
          continue;
        }
        // Deutsche Kurzform fuer die Prosa (alte Markdowns speichern ISO).
        const deadlineText = [
          String(deadlineDate.getUTCDate()).padStart(2, "0"),
          String(deadlineDate.getUTCMonth() + 1).padStart(2, "0"),
          String(deadlineDate.getUTCFullYear()),
        ].join(".");
        const head = fields.procedure && !/^offen$/i.test(fields.procedure) ? fields.procedure : null;
        const description = buildFactProse({
          client: fields.client,
          procedure: null,
          deadlineText,
          location: fields.location,
          head,
        });
        if (!description) {
          noDescription += 1;
          continue;
        }
        const result = await persistDetail(target, {
          // Titel: das alte Markdown enthält keinen Titel — den vorhandenen
          // Tender-Titel unverändert übernehmen (non-destructive merge).
          title: target.title ?? fields.client,
          client: fields.client,
          location: fields.location,
          deadline: deadlineDate.toISOString(),
          procedure: fields.procedure,
          referenceNumber: fields.referenceNumber,
          category: "Sonstiges",
          cpvCodes: [],
          pdfUrls: [],
          description,
          descriptionMarkdown: target.descriptionMarkdown,
        });
        if (result === "healed") {
          healed += 1;
          if (healed % 25 === 0) console.log(`[backfill-bund-rss] ${healed} Tender(s) aktualisiert...`);
        } else if (result === "unchanged") unchanged += 1;
        else if (result === "expired") skippedExpired += 1;
        else noDescription += 1;
      } catch (error) {
        errors += 1;
        const message = error instanceof Error ? error.message : "unbekannt";
        console.warn(`[backfill-bund-rss] #${target.id} Fehler: ${message}`);
      }
    }
  }

  console.log(`[backfill-bund-rss] Fertig: ${processed} verarbeitet, ${healed} aktualisiert, ${unchanged} unverändert, ${skippedExpired} abgelaufen, ${noDescription} ohne Beschreibung, ${errors} Fehler.`);
  if (errors > processed / 2) {
    process.exitCode = 1;
  }
};

run()
  .then(() => process.exit(process.exitCode ?? 0))
  .catch((error) => {
    console.error("[backfill-bund-rss] fatal:", error);
    process.exit(1);
  });
