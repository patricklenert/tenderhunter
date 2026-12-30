import { and, asc, eq, gt, gte, isNull, lte, or, sql, type SQL } from "drizzle-orm";
import { db } from "@/lib/db";
import { bemzNotices, documents, structuredData, tenders } from "@/lib/schema";
import { readPublicTenderMeta } from "@/lib/tender-meta";
import { sanitizeTenderUrl } from "@/lib/date-utils";
import { buildDocumentAnalysis, type AnalyzedDocument } from "@/lib/document-analysis";
import { buildTenderCheck } from "@/lib/tender-check";
import { normalizeStructured } from "@/lib/structurer";
import { loadTenderDossier } from "@/lib/tender-dossier-loader";
import {
  extractSubmissionInfoFromBemzDomain,
  extractSubmissionInfoFromMetadata,
  type SubmissionInfo,
  type SubmissionLotInfo,
} from "@/lib/api-v1/submission";

export const DEFAULT_TENDER_PAGE_SIZE = 50;
export const MAX_TENDER_PAGE_SIZE = 100;

export interface TenderCursor {
  updatedAt: Date;
  id: number;
}

export interface TenderListQuery {
  deadlineFrom: Date | null;
  deadlineTo: Date | null;
  includeNoDeadline: boolean;
  cpvCodes: string[];
  category: string | null;
  sources: string[];
  updatedSince: Date | null;
  qualityStatus: string;
  cursor: TenderCursor | null;
  limit: number;
}

export function encodeCursor(cursor: TenderCursor): string {
  return Buffer.from(JSON.stringify({ u: cursor.updatedAt.toISOString(), i: cursor.id }), "utf8").toString("base64url");
}

export function decodeCursor(value: string): TenderCursor {
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as { u?: unknown; i?: unknown };
    const updatedAt = typeof parsed.u === "string" ? new Date(parsed.u) : new Date(Number.NaN);
    const id = typeof parsed.i === "number" ? parsed.i : Number.NaN;
    if (Number.isNaN(updatedAt.getTime()) || !Number.isSafeInteger(id) || id <= 0) {
      throw new Error("invalid cursor payload");
    }
    return { updatedAt, id };
  } catch {
    throw new Error("Ungueltiger cursor");
  }
}

export function parseCpvPrefixes(value: string | null): string[] {
  if (!value || !value.trim()) return [];
  const tokens = value.split(",").map((token) => token.replace(/[^0-9]/g, "")).filter(Boolean);
  if (tokens.length !== value.split(",").filter((token) => token.trim()).length) {
    throw new Error("Ungueltiger CPV-Filter");
  }
  for (const token of tokens) {
    if (token.length < 2 || token.length > 8) throw new Error("CPV-Filter muss 2 bis 8 Ziffern enthalten");
  }
  return [...new Set(tokens)];
}

function parseTimestamp(value: string | null, name: string, endOfDay = false): Date | null {
  if (!value || !value.trim()) return null;
  const trimmed = value.trim();
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(trimmed);
  const parsed = new Date(dateOnly
    ? `${trimmed}T${endOfDay ? "23:59:59.999" : "00:00:00.000"}Z`
    : trimmed);
  if (Number.isNaN(parsed.getTime())) throw new Error(`Ungueltiges Datum fuer ${name}`);
  return parsed;
}

function parseLimit(value: string | null): number {
  if (!value) return DEFAULT_TENDER_PAGE_SIZE;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_TENDER_PAGE_SIZE) {
    throw new Error(`limit muss zwischen 1 und ${MAX_TENDER_PAGE_SIZE} liegen`);
  }
  return parsed;
}

export function parseTenderListQuery(searchParams: URLSearchParams): TenderListQuery {
  const qualityRaw = (searchParams.get("qualityStatus") ?? "qualified").trim();
  const qualityStatus = qualityRaw || "qualified";
  if (qualityStatus !== "all" && !/^[a-z_]{1,40}$/.test(qualityStatus)) {
    throw new Error("Ungueltiger qualityStatus");
  }
  const category = (searchParams.get("category") ?? "").trim() || null;
  if (category && category.length > 120) throw new Error("category zu lang");
  const sources = (searchParams.get("source") ?? "")
    .split(",")
    .map((source) => source.trim().toLowerCase())
    .filter(Boolean);
  if (sources.some((source) => !/^[a-z0-9_.-]{1,80}$/.test(source))) {
    throw new Error("Ungueltiger source-Filter");
  }

  return {
    deadlineFrom: parseTimestamp(searchParams.get("deadlineFrom"), "deadlineFrom"),
    deadlineTo: parseTimestamp(searchParams.get("deadlineTo"), "deadlineTo", true),
    includeNoDeadline: ["1", "true"].includes((searchParams.get("includeNoDeadline") ?? "").toLowerCase()),
    cpvCodes: parseCpvPrefixes(searchParams.get("cpv")),
    category,
    sources: [...new Set(sources)],
    updatedSince: parseTimestamp(searchParams.get("updatedSince"), "updatedSince"),
    qualityStatus,
    cursor: searchParams.get("cursor") ? decodeCursor(searchParams.get("cursor")!) : null,
    limit: parseLimit(searchParams.get("limit")),
  };
}

const cpvArrayExpression = (column: SQL | typeof structuredData.jsonBlob) => sql`CASE
  WHEN jsonb_typeof(${column}) = 'array' THEN ${column}
  ELSE '[]'::jsonb
END`;

function cpvCondition(token: string): SQL {
  const structuredArray = cpvArrayExpression(sql`${structuredData.jsonBlob}->'procurement'->'cpv_codes'`);
  const metadataArray = cpvArrayExpression(sql`${tenders.metadataJson}->'cpv_codes'`);
  const match = (arrayExpression: SQL) => sql`EXISTS (
    SELECT 1 FROM jsonb_array_elements_text(${arrayExpression}) AS cpv(value)
    WHERE left(regexp_replace(cpv.value, '[^0-9]', '', 'g'), ${token.length}) = ${token}
  )`;
  return sql`(${match(structuredArray)} OR ${match(metadataArray)})`;
}

// Cursors serialize JS Dates, which only carry milliseconds. Order and filter
// on the same truncated timestamp, otherwise PostgreSQL microseconds make the
// cursor stride backward into rows that share the truncated millisecond.
const tenderUpdatedAtMs = sql`date_trunc('milliseconds', ${tenders.updatedAt})`;

export function buildTenderListWhere(query: TenderListQuery): SQL | undefined {
  const conditions: SQL[] = [];
  if (query.qualityStatus !== "all") conditions.push(eq(tenders.qualityStatus, query.qualityStatus));

  if (query.deadlineFrom) {
    conditions.push(query.includeNoDeadline
      ? or(isNull(tenders.deadlineAt), gte(tenders.deadlineAt, query.deadlineFrom))!
      : gte(tenders.deadlineAt, query.deadlineFrom));
  }
  if (query.deadlineTo) conditions.push(lte(tenders.deadlineAt, query.deadlineTo));
  if (query.category) conditions.push(eq(tenders.category, query.category));

  if (query.sources.length > 0) {
    const sourceConditions = query.sources.map((source) => sql`(
      lower(coalesce(${tenders.sourceKey}, '')) = ${source}
      OR lower(${tenders.source}) = ${source}
    )`);
    conditions.push(or(...sourceConditions)!);
  }

  if (query.cpvCodes.length > 0) {
    conditions.push(or(...query.cpvCodes.map((token) => cpvCondition(token)))!);
  }

  if (query.updatedSince) conditions.push(gt(tenders.updatedAt, query.updatedSince));
  if (query.cursor) {
    conditions.push(sql`(${tenderUpdatedAtMs}, ${tenders.id})
      > (${query.cursor.updatedAt.toISOString()}::timestamptz, ${query.cursor.id})`);
  }

  return conditions.length > 0 ? and(...conditions) : undefined;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string").map((item) => item.trim()).filter(Boolean)
    : [];
}

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

export function extractCpvCodes(structured: unknown, metadata: unknown): string[] {
  const structuredRecord = asRecord(structured);
  const procurement = asRecord(structuredRecord.procurement);
  const raw = [
    ...stringArray(procurement.cpv_codes),
    ...stringArray(structuredRecord.cpv_codes),
    ...stringArray(asRecord(metadata).cpv_codes),
  ];
  const normalized = raw
    .map((code) => code.split("-")[0].replace(/[^0-9]/g, ""))
    .filter((code) => /^\d{8}$/.test(code));
  return [...new Set(normalized)];
}

export interface TenderListRow {
  tender: typeof tenders.$inferSelect;
  structuredJson: unknown;
}

export function mapTenderListItem(row: TenderListRow) {
  const tender = row.tender;
  const metadata = asRecord(tender.metadataJson);
  const title = typeof tender.title === "string" && tender.title.trim()
    ? tender.title.trim()
    : `Ausschreibung #${tender.id}`;
  const meta = readPublicTenderMeta(tender.metadataJson, {
    title: tender.title,
    source: tender.source,
    sourceUrl: tender.url,
  });
  const client = meta.client || "Unbekannt";
  const location = meta.location || "";
  const description = meta.description
    || (typeof metadata.description === "string" ? metadata.description : "")
    || (typeof metadata.summary === "string" ? metadata.summary : "");

  return {
    id: tender.id,
    title,
    client,
    location,
    category: tender.category,
    description,
    deadlineAt: tender.deadlineAt ? tender.deadlineAt.toISOString() : null,
    source: tender.source,
    sourceKey: tender.sourceKey,
    sourceUrl: sanitizeTenderUrl(tender.url) ?? tender.url,
    externalId: tender.externalId,
    qualityStatus: tender.qualityStatus,
    readinessStatus: tender.readinessStatus,
    contractValueMin: tender.contractValueMin,
    contractValueMax: tender.contractValueMax,
    procedureType: tender.procedureType,
    cpvCodes: extractCpvCodes(row.structuredJson, tender.metadataJson),
    version: tender.version,
    firstSeenAt: tender.firstSeenAt.toISOString(),
    lastSeenAt: tender.lastSeenAt.toISOString(),
    updatedAt: tender.updatedAt.toISOString(),
  };
}

export async function listApiTenders(query: TenderListQuery) {
  const rows = await db
    .select({
      tender: tenders,
      structuredJson: structuredData.jsonBlob,
    })
    .from(tenders)
    .leftJoin(structuredData, eq(structuredData.tenderId, tenders.id))
    .where(buildTenderListWhere(query))
    .orderBy(tenderUpdatedAtMs, asc(tenders.id))
    .limit(query.limit + 1);

  const hasMore = rows.length > query.limit;
  const pageRows = rows.slice(0, query.limit);
  const items = pageRows.map((row) => mapTenderListItem(row));
  const last = pageRows[pageRows.length - 1];
  return {
    items,
    nextCursor: hasMore && last
      ? encodeCursor({ updatedAt: last.tender.updatedAt, id: last.tender.id })
      : null,
    hasMore,
  };
}

function mergeSubmissionInfo(primary: SubmissionInfo, secondary: SubmissionInfo): SubmissionInfo {
  const lots: SubmissionLotInfo[] = [...primary.lots];
  const seen = new Set(lots.map((lot) => JSON.stringify([lot.lotId, lot.submissionUrl, lot.documentsUrl])));
  for (const lot of secondary.lots) {
    const key = JSON.stringify([lot.lotId, lot.submissionUrl, lot.documentsUrl]);
    if (!seen.has(key)) {
      seen.add(key);
      lots.push(lot);
    }
  }
  return {
    submissionUrls: [...new Set([...primary.submissionUrls, ...secondary.submissionUrls])],
    documentsUrls: [...new Set([...primary.documentsUrls, ...secondary.documentsUrls])],
    lots,
  };
}

export async function loadApiTenderDossier(tenderId: number) {
  const dossier = await loadTenderDossier(tenderId);
  if (!dossier) return null;

  const [tenderRows, documentRows, bemzRows] = await Promise.all([
    db
      .select({ tender: tenders, structuredJson: structuredData.jsonBlob })
      .from(tenders)
      .leftJoin(structuredData, eq(structuredData.tenderId, tenders.id))
      .where(eq(tenders.id, tenderId))
      .limit(1),
    db
      .select({
        id: documents.id,
        url: documents.url,
        filename: documents.filename,
        contentType: documents.contentType,
        role: documents.role,
        roles: documents.roles,
        roleSource: documents.roleSource,
        roleConfidence: documents.roleConfidence,
        parseStatus: documents.parseStatus,
        downloadStatus: documents.downloadStatus,
        errorMessage: documents.errorMessage,
        extractedText: documents.extractedText,
        pageCount: documents.pageCount,
      })
      .from(documents)
      .where(eq(documents.tenderId, tenderId)),
    db
      .select({
        submissionUrl: bemzNotices.submissionUrl,
        domainJson: bemzNotices.domainJson,
      })
      .from(bemzNotices)
      .where(or(eq(bemzNotices.promotedTenderId, tenderId), eq(bemzNotices.noticeIdentifier, dossier.tender.externalId ?? "__none__")))
      .limit(1),
  ]);

  const row = tenderRows[0];
  if (!row) return null;

  const metadata = asRecord(row.tender.metadataJson);
  const meta = readPublicTenderMeta(row.tender.metadataJson, {
    title: row.tender.title,
    source: row.tender.source,
    sourceUrl: row.tender.url,
  });
  const structured = normalizeStructured(row.structuredJson ?? metadata, row.tender.title ?? "", {
    buyer: meta.client || null,
    procedure: meta.procedure || row.tender.procedureType || null,
    location: meta.location || null,
    summary: meta.description || null,
  });
  const documentAnalysis = buildDocumentAnalysis(documentRows as AnalyzedDocument[]);
  const tenderCheck = buildTenderCheck({
    tenderId,
    tenderDeadlineAt: row.tender.deadlineAt,
    structured,
    rawText: row.tender.rawText,
    documents: documentRows as AnalyzedDocument[],
    documentAnalysis,
  });

  const metadataSubmission = extractSubmissionInfoFromMetadata(row.tender.metadataJson);
  const bemz = bemzRows[0];
  const bemzSubmission = bemz
    ? extractSubmissionInfoFromBemzDomain(bemz.domainJson, bemz.submissionUrl)
    : null;

  return {
    ...dossier,
    updatedAt: row.tender.updatedAt.toISOString(),
    submission: bemzSubmission ? mergeSubmissionInfo(metadataSubmission, bemzSubmission) : metadataSubmission,
    tenderCheck,
  };
}

export async function listApiTenderDocuments(tenderId: number) {
  const tenderRows = await db
    .select({ id: tenders.id })
    .from(tenders)
    .where(eq(tenders.id, tenderId))
    .limit(1);
  if (!tenderRows[0]) return null;

  const rows = await db
    .select({
      id: documents.id,
      filename: documents.filename,
      url: documents.url,
      contentType: documents.contentType,
      role: documents.role,
      roles: documents.roles,
      roleSource: documents.roleSource,
      roleConfidence: documents.roleConfidence,
      parseStatus: documents.parseStatus,
      downloadStatus: documents.downloadStatus,
      errorMessage: documents.errorMessage,
      pageCount: documents.pageCount,
      sha256: documents.sha256,
      version: documents.version,
      updatedAt: documents.updatedAt,
      textChars: sql<number>`length(coalesce(${documents.extractedText}, ''))::int`,
    })
    .from(documents)
    .where(eq(documents.tenderId, tenderId))
    .orderBy(asc(documents.id));

  return {
    tenderId,
    items: rows.map((row) => ({
      id: row.id,
      filename: row.filename,
      url: row.url,
      contentType: row.contentType,
      role: row.role,
      roles: row.roles ?? [],
      roleSource: row.roleSource,
      roleConfidence: row.roleConfidence,
      parseStatus: row.parseStatus,
      downloadStatus: row.downloadStatus,
      errorMessage: row.errorMessage,
      pageCount: row.pageCount,
      sha256: row.sha256,
      version: row.version,
      hasText: row.textChars > 0,
      textChars: row.textChars,
      updatedAt: row.updatedAt.toISOString(),
    })),
  };
}
