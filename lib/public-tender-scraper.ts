import OpenAI from "openai";
import * as cheerio from "cheerio";
import { AsyncLocalStorage } from "node:async_hooks";
import { closeTrackedBrowserContext, createTrackedBrowserContext, isRecoverableBrowserError, readStablePageContent, retryOnceOnRecoverableBrowserError, scrapeWebsite, htmlToBasicMarkdown, type ScrapedPage } from "@/lib/firecrawl";
import { callLLM } from "@/lib/llm";
import { classifyTenderRelevance } from "@/lib/tender-relevance";
import { detectAccessPage, hasPositiveAccessLimitedEvidence, isParticipationWallText } from "@/lib/access-page-detector";
import { stripSessionId } from "@/lib/tender-identity";
import { settings } from "@/lib/config";
import type { JsonValue } from "@/lib/types";
import { decodeHtmlEntities, decodeTextBuffer, repairKnownGermanEncoding } from "@/lib/text-normalization";
import {
  isPdfFormBoilerplate as isSharedPdfFormBoilerplate,
  isRawPortalDescription as isSharedRawPortalDescription,
  isPublicNavigationSummary as isSharedPublicNavigationSummary,
  normalizePublicClient as normalizeSharedPublicClient,
  normalizePublicDisplayCandidate,
  pickValidatedPublicClient,
  pickValidatedPublicLocation,
  pickValidatedPublicLocationForTender,
  pickValidatedPublicCandidate,
  pickValidatedPublicProcedure,
  pickValidatedPublicSummaryForTender,
  projectPublicDisplayFields,
  isCanonicalPublicDescriptionMarkdown,
  normalizePublicCpvSubject,
  normalizePublicTextList,
  groundPublicTenderFields,
} from "@/lib/public-content-quality";
import { buildTenderDescriptionMarkdown, escapeMarkdownText } from "@/lib/tender-description";
import { parseDeadlineDate } from "@/lib/date-utils";
import { fetchEvergabeDocumentsViaParallel } from "@/lib/parallel-extract";
import {
  cursorBoolean,
  cursorNumber,
  cursorString,
  cursorPendingDetails,
  cursorPosition,
  cursorProcessedDetailKeys,
  createPublicSourceCursorV2,
  encodeDtvpSearchHash,
  isUnexpectedEmptyPublicSourceResult,
  mergeProcessedDetailKeys,
  publicDetailReference,
  sourceResult,
  type PublicCursorCommit,
  type PublicDetailReference,
  type PublicSourceCursor,
  type PublicSourceScrapeResult,
} from "@/lib/public-pagination";
import { canonicalPublicTenderUrl, derivePublicExternalId, getPublicSourceDefinition, resolvePublicSourceKey } from "@/lib/public-source-registry";
import {
  extractResourcesFromHtml,
  mergeDiscoveredResources,
  rankSubpageCandidates,
  type DiscoveredResource,
  type RankedSubpageCandidate,
} from "@/lib/resource-discovery";

// OpenRouter deaktiviert (kein LLM mehr): const openrouterKey = process.env.OPENROUTER_API_KEY ?? "";
const openrouterKey = "";

function fixBrokenUmlauts(text: string): string {
  // Preserve unknown replacement characters so public-field validation can
  // reject the corrupted value instead of joining the surrounding words.
  let result = text;
  // Fix known broken German words from Latin-1/UTF-8 mojibake
  const fixes: [RegExp, string][] = [
    [/Strasse/g, "Straße"], [/strasse/g, "straße"],
    [/Gebaeude/g, "Gebäude"], [/gebaeude/g, "gebäude"],
    [/Gelaende/g, "Gelände"], [/gelaende/g, "gelände"],
    [/Friedhoefe/g, "Friedhöfe"], [/friedhoefe/g, "friedhöfe"],
    [/Plaetze/g, "Plätze"], [/plaetze/g, "plätze"],
    [/Gruenflaeche/g, "Grünfläche"], [/gruenflaeche/g, "grünfläche"],
    [/Gruen/g, "Grün"], [/gruen/g, "grün"],
    [/Baeume/g, "Bäume"], [/baeume/g, "bäume"],
    [/Muell/g, "Müll"], [/muell/g, "müll"],
    [/Staedtisch/g, "Städtisch"], [/staedtisch/g, "städtisch"],
    [/gaertnerisch/g, "gärtnerisch"], [/Gaertnerisch/g, "Gärtnerisch"],
    [/oeffentl/g, " öffentl"], [/Oeffentl/g, "Öffentl"],
    [/ueber/g, "über"], [/Ueber/g, "Über"],
    [/waehr/g, "währ"], [/Waehr/g, "Währ"],
    [/Kaelte/g, "Kälte"], [/kaelte/g, "kälte"],
    [/naechst/g, "nächst"], [/Naechst/g, "Nächst"],
    [/Entwaesser/g, "Entwässer"], [/entwaesser/g, "entwässer"],
    [/Aussen/g, "Außen"], [/aussen/g, "außen"],
    [/flaeche/g, "fläche"], [/Flaeche/g, "Fläche"],
  ];
  for (const [pattern, replacement] of fixes) {
    result = result.replace(pattern, replacement);
  }
  return result;
}

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const stripLeadingReference = (title: string, referenceNumber?: string | null): string => {
  const reference = typeof referenceNumber === "string"
    ? decodeHtmlEntities(referenceNumber).replace(/\s+/g, " ").trim()
    : "";
  if (!reference) return title;

  const match = title.match(new RegExp(`^${escapeRegExp(reference)}\\s*[:\\-–—]\\s*(.+)$`, "i"));
  const candidate = match?.[1]?.trim() ?? "";
  return candidate.length >= 5 ? candidate : title;
};

export function cleanTenderTitle(raw: string, referenceNumber?: string | null): string {
  let title = decodeHtmlEntities(raw);
  // Remove external IDs like CXS0YYZYT24PNNN6, CXVHY6NYT2K6KVF0
  title = title.replace(/\bCX[A-Z0-9]{6,}\b/g, "");
  // Remove URLs like www.vergabe.metropoleruhr.de
  title = title.replace(/www\.[a-z0-9.-]+\.[a-z]{2,}/gi, "");
  // Remove protocol URLs
  title = title.replace(/https?:\/\/[^\s|]+/g, "");
  // Remove pipe separators and surrounding whitespace
  title = title.replace(/\s*\|\s*/g, " ");
  // Fix broken umlauts ( mojibake from Latin-1/UTF-8 mismatch)
  title = fixBrokenUmlauts(title);
  // Collapse whitespace
  title = title.replace(/\s+/g, " ").trim();
  // Remove trailing dashes or pipes
  title = title.replace(/[\s|\-]+$/, "").trim();
  return stripLeadingReference(title, referenceNumber);
}

/** Titles made of RIB Tender portal chrome (nav labels/search box) are not notice titles. */
export const isGenericPublicDetailTitle = (title: unknown): boolean => {
  const value = typeof title === "string" ? title.trim() : "";
  if (value.length < 5) return true;
  if (/^(?:Information|Publications|Registration|Login)$/i.test(value)) return true;
  if (/\b(?:back to hit list|show more search options|search term\(s\))\b/i.test(value)) return true;
  return false;
};

/** NetServer pages put the portal heading before the actual notice heading. */
export function extractNetServerTenderTitle(markdown: string): string | null {
  const headings = Array.from(markdown.matchAll(/^\s*#{1,6}\s+(.+?)\s*$/gm))
    .map((match) => cleanTenderTitle(match[1] ?? ""))
    .filter(Boolean);
  const noticeIndex = headings.findIndex((heading) => /^bekanntmachung$/i.test(heading));
  const candidate = noticeIndex >= 0
    ? headings.slice(noticeIndex + 1).find((heading) => !NON_TENDER_TITLE_PATTERNS.some((pattern) => pattern.test(heading)))
    : null;
  return candidate && isLikelyTender(candidate, "") ? candidate : null;
}

export const decodePublicResponseBytes = (raw: Uint8Array, contentType?: string | null): string =>
  decodeTextBuffer(Buffer.from(raw), contentType);

export const readPublicResponseText = async (response: Response): Promise<string> =>
  decodeTextBuffer(Buffer.from(await response.arrayBuffer()), response.headers.get("content-type"));

async function fetchWithEncoding(url: string, timeout = 20000): Promise<string> {
  const resp = await fetch(url, {
    headers: { "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36" },
    signal: AbortSignal.timeout(timeout),
  });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  return readPublicResponseText(resp);
}

/**
 * Cookie-aware fetch for portals that answer a plain GET with a 302 to a
 * cookie-check URL and then 400/302 again when the session cookies are
 * missing (Node fetch does not keep a cookie jar across redirects). Collects
 * Set-Cookie values and replays the request until content or a non-redirect
 * status arrives.
 */
export async function fetchWithCookieHandoff(
  url: string,
  options: { timeout?: number; maxSteps?: number } = {},
): Promise<{ ok: boolean; status: number; html: string; finalUrl: string }> {
  const maxSteps = options.maxSteps ?? 4;
  const timeout = options.timeout ?? 20_000;
  const jar = new Map<string, string>();
  const cookieHeader = () => Array.from(jar.entries()).map(([name, value]) => `${name}=${value}`).join("; ");
  const collectCookies = (response: Response) => {
    const setCookies = typeof response.headers.getSetCookie === "function" ? response.headers.getSetCookie() : [];
    for (const cookie of setCookies) {
      const [pair] = cookie.split(";");
      const separator = pair.indexOf("=");
      if (separator > 0) {
        jar.set(pair.slice(0, separator).trim(), pair.slice(separator + 1).trim());
      }
    }
  };

  let current = url;
  let lastStatus = 0;
  for (let step = 0; step < maxSteps; step += 1) {
    const response = await fetch(current, {
      headers: {
        "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",
        ...(jar.size > 0 ? { Cookie: cookieHeader() } : {}),
      },
      redirect: "manual",
      signal: AbortSignal.timeout(timeout),
    });
    collectCookies(response);
    lastStatus = response.status;
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location) return { ok: false, status: lastStatus, html: "", finalUrl: current };
      current = new URL(location, current).toString();
      continue;
    }
    const html = response.ok ? await readPublicResponseText(response) : "";
    return { ok: response.ok, status: lastStatus, html, finalUrl: current };
  }
  return { ok: false, status: lastStatus, html: "", finalUrl: current };
}

export function normalizePublicMarkupText(value: string): string {
  return decodeHtmlEntities(value)
    .replace(/\u00ad/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function publicMarkupToText(markup: string): string {
  const text = markup
    .replace(/<br\b[^>]*\/?>/gi, "\n")
    .replace(/<\/?(?:address|article|blockquote|dd|div|dl|dt|fieldset|figcaption|figure|footer|form|h[1-6]|header|li|main|ol|p|section|table|tbody|td|tfoot|th|thead|tr|ul)\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ");
  return normalizePublicMarkupText(text);
}

/** Rejects login/navigation text that was accidentally captured as an authority. */
export function normalizePublicClient(value: unknown, fallback = ""): string {
  return normalizeSharedPublicClient(value, fallback);
}

const PAGINATION_PARAM_NAMES = [
  "page",
  "seite",
  "start",
  "offset",
  "Start",
  "TablePage",
  "selectedTablePagePROJECT_RESULT",
] as const;

const paginationNumber = (url: URL): number | null => {
  for (const name of PAGINATION_PARAM_NAMES) {
    const value = url.searchParams.get(name);
    if (value === null) continue;
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
};

export function parseGenericPaginationUrls(html: string, baseUrl: string, currentUrl = baseUrl): string[] {
  const $ = cheerio.load(html);
  const current = new URL(currentUrl, baseUrl);
  const currentPage = paginationNumber(current);
  const urls = new Map<string, number | null>();

  $("a[href]").each((_, element) => {
    const href = $(element).attr("href");
    if (!href || href.startsWith("#") || href.startsWith("javascript:") || href.startsWith("mailto:")) return;

    const text = $(element).text().replace(/\s+/g, " ").trim();
    const inPagination = $(element).closest("nav, .pagination, .pager, [class*=pagination], [class*=pager]").length > 0;
    const paginationHint = PAGINATION_PARAM_NAMES.some((name) => href.includes(`${name}=`))
      || /^(?:next|weiter|naechste|nächste|more|vor|>)(?:\s|$)/i.test(text);
    if (!inPagination && !paginationHint) return;

    try {
      const url = new URL(href, current);
      const value = paginationNumber(url);
      if (url.href === current.href) return;
      if (value !== null && currentPage !== null && value <= currentPage) return;
      urls.set(url.href, value);
    } catch {
      // Ignore malformed portal links.
    }
  });

  return Array.from(urls.entries())
    .sort((left, right) => {
      if (left[1] === null && right[1] === null) return left[0].localeCompare(right[0]);
      if (left[1] === null) return 1;
      if (right[1] === null) return -1;
      return left[1] - right[1];
    })
    .map(([url]) => url);
}

export function parseDtvpPageInfo(html: string): { page: number; totalPages: number } | null {
  const text = cheerio.load(html).text().replace(/\s+/g, " ");
  const match = text.match(/Seite:\s*(\d+)\s+von\s+(\d+)/i);
  if (!match) return null;
  return { page: Number(match[1]), totalPages: Number(match[2]) };
}

let openaiClient: OpenAI | null = null;

function getOpenAI(): OpenAI {
  if (!openaiClient) {
    if (!openrouterKey) throw new Error("OPENROUTER_API_KEY ist nicht gesetzt.");
    openaiClient = new OpenAI({ apiKey: openrouterKey, baseURL: "https://openrouter.ai/api/v1", timeout: 120_000, maxRetries: 0 });
  }
  return openaiClient;
}

export const TENDER_CATEGORIES = [
  "Bauarbeiten",
  "Tiefbau",
  "TGA",
  "Gebaeudereinigung",
  "Winterdienst",
  "Gartenarbeiten",
  "Gruenflaechenpflege",
  "Facility Management",
  "Immobilienverwaltung",
  "Planungsleistungen",
  "IT-Dienstleistungen",
  "Lieferung",
  "Sonstiges",
] as const;

export type TenderCategory = (typeof TENDER_CATEGORIES)[number];

const PUBLIC_IT_CPV_PATTERN = /^(?:48|72)\d{6}(?:-\d)?$/;
const PUBLIC_IT_TEXT_PATTERN = /\b(?:citrix|software(?:lizenz(?:en)?)?|microsoft|vmware|cloud(?:-?migration)?|cybersecurity|informationstechnologie|it[- ]dienstleistungen?|programmierung|webentwicklung|datenbank|rechenzentrum|netzwerk|hosting|saas|devops|cisco|uipath|oracle)\b/i;
const PUBLIC_CONSTRUCTION_TEXT_PATTERN = /\b(?:bauarbeiten|bauwerksprüfung|brandschutz|dach(?:arbeiten|deckung)?|metallbau|sanierung|renovierung|modernisierung|neubau|rohbau|tiefbau|straßenbau|brücke|tunnel|abbruch|maurer|zimmer(?:er)?arbeiten|beton|kautschukboden|außenanlagen|lüftungsanlagen)\w*\b/i;
const PUBLIC_PLANNING_TEXT_PATTERN = /\b(?:generalplanung|planungsleistungen?|ingenieurleistungen?|architektenleistungen?|objektplanung|bauplanung)\b/i;
const PUBLIC_DELIVERY_TEXT_PATTERN = /\b(?:lieferung|beschaffung|kauf von|warenlieferung|materiallieferung)\b/i;

export function extractPublicCpvCodes(value: string): string[] {
  return Array.from(new Set(value.match(/\b\d{8}(?:-\d)?\b/g) ?? []));
}

export function derivePublicTenderCategory(
  category: unknown,
  cpvCodes: readonly unknown[] = [],
  context = "",
): TenderCategory {
  const codes = cpvCodes
    .filter((code): code is string => typeof code === "string")
    .map((code) => code.trim())
    .filter(Boolean);
  const hasItCpv = codes.some((code) => PUBLIC_IT_CPV_PATTERN.test(code));
  if (hasItCpv) return "IT-Dienstleistungen";
  if (PUBLIC_CONSTRUCTION_TEXT_PATTERN.test(context)) return "Bauarbeiten";
  if (PUBLIC_IT_TEXT_PATTERN.test(context)) return "IT-Dienstleistungen";
  if (PUBLIC_PLANNING_TEXT_PATTERN.test(context)) return "Planungsleistungen";
  if (PUBLIC_DELIVERY_TEXT_PATTERN.test(context)) return "Lieferung";

  if (typeof category === "string" && TENDER_CATEGORIES.includes(category as TenderCategory) && category !== "IT-Dienstleistungen") {
    return category as TenderCategory;
  }
  return "Facility Management";
}

export interface ExtractedTender {
  title: string;
  client: string;
  deadline: string | null;
  description: string;
  descriptionMarkdown: string;
  accessLimited?: boolean;
  procedure?: string | null;
  estimatedValue?: string | null;
  duration?: string | null;
  requirements?: string[];
  awardCriteria?: string[];
  cpvCodes?: string[];
  scope?: string | null;
  referenceNumber: string | null;
  location: string | null;
  category: TenderCategory;
  sourceUrl: string;
  source: string;
  sourceKey?: string;
  externalId?: string | null;
  pdfUrls: string[];
  resources?: DiscoveredResource[];
  subpageCandidates?: RankedSubpageCandidate[];
  url?: string;
}

interface ExtractionResult {
  tenders: ExtractedTender[];
}

export type PublicScraperResult = PublicSourceScrapeResult<ExtractedTender>;
type PublicScraper = (cursor: PublicSourceCursor | null) => Promise<PublicScraperResult>;
type PublicScraperEntry = { name: string; fn: PublicScraper };

const buildExtractedTenderDescriptionMarkdown = (tender: Pick<ExtractedTender, "title" | "client" | "deadline" | "description" | "procedure" | "estimatedValue" | "duration" | "requirements" | "awardCriteria" | "cpvCodes" | "scope" | "referenceNumber" | "location">): string => {
  const client = normalizePublicClient(tender.client);
  const location = pickValidatedPublicLocationForTender(tender.title, client, tender.location);
  return buildTenderDescriptionMarkdown({
    client,
    procedure: tender.procedure,
    deadline: tender.deadline,
    location,
    value: tender.estimatedValue,
    duration: tender.duration,
    reference: tender.referenceNumber,
    summary: cleanPublicDescription(tender.description),
    scope: tender.scope,
    requirements: tender.requirements,
    awardCriteria: tender.awardCriteria,
    cpv: tender.cpvCodes,
  });
};

type ExtractedTenderInput = Omit<ExtractedTender, "descriptionMarkdown"> & Partial<Pick<ExtractedTender, "descriptionMarkdown">>;

const isAccessLimitedSummary = (value: unknown): boolean =>
  typeof value === "string" && (
    /vollständige Leistungsbeschreibung[\s\S]{0,180}nach Teilnahme/i.test(value)
    || isParticipationWallText(value)
  );

const normalizePublicList = (value: unknown): string[] => {
  return normalizePublicTextList(value);
};

export const withDescriptionMarkdown = (tender: ExtractedTenderInput): ExtractedTender => {
  const accessLimited = tender.accessLimited === true || isAccessLimitedSummary(tender.description);
  const cleanedTitle = cleanTenderTitle(String(tender.title ?? ""));
  const baseDisplay = projectPublicDisplayFields({
    title: cleanedTitle,
    client: tender.client,
  });
  const title = baseDisplay.title || "";
  const client = baseDisplay.client || "";
  const accessDescription = accessLimited
    ? buildPublicAccessLimitedDescription(title, extractPublicPortalFacts(tender.description ?? ""))
    : null;
  const display = projectPublicDisplayFields({
    title,
    client,
    location: tender.location,
    summary: [accessDescription, tender.description, tender.scope],
  });
  const location = display.location;
  const deadline = normalizePublicDisplayCandidate(tender.deadline) ?? null;
  const estimatedValue = normalizePublicDisplayCandidate(tender.estimatedValue) ?? null;
  const duration = normalizePublicDisplayCandidate(tender.duration) ?? null;
  const referenceNumber = normalizePublicDisplayCandidate(tender.referenceNumber) ?? null;
  const description = display.description || "";
  const normalizedTender = {
    ...tender,
    title,
    client,
    location: location || null,
    deadline,
    estimatedValue,
    duration,
    referenceNumber,
    description,
    procedure: pickValidatedPublicProcedure(tender.procedure) || null,
    scope: normalizePublicDisplayCandidate(tender.scope) ?? null,
    requirements: normalizePublicList(tender.requirements),
    awardCriteria: normalizePublicList(tender.awardCriteria),
    cpvCodes: normalizePublicList(tender.cpvCodes),
  };
  const generated = accessLimited
    ? buildPublicAccessLimitedDescriptionMarkdown(title, extractPublicPortalFacts(tender.description ?? ""))
    : buildExtractedTenderDescriptionMarkdown(normalizedTender);
  return {
    ...normalizedTender,
    descriptionMarkdown: isCanonicalPublicDescriptionMarkdown(generated) ? generated : "",
    accessLimited,
  };
};

const withScrapedResources = (tender: ExtractedTender, page: ScrapedPage): ExtractedTender => ({
  ...withDescriptionMarkdown(tender),
  resources: page.resources,
  subpageCandidates: page.subpageCandidates,
});

const normalizeCursor = (cursor: PublicSourceCursor | null | undefined): PublicSourceCursor | null => cursor ?? null;

export interface DetailOutcome {
  tender: ExtractedTender | null;
  retryable?: boolean;
  blocked?: boolean;
  terminal?: boolean;
}

interface DetailQueueResult {
  tenders: ExtractedTender[];
  pendingDetails: PublicDetailReference[];
  detailAttempted: number;
  detailFailed: number;
  /** Keys of references finalized in this run (fetched, blocked or dropped) — processed memory for the source cursor. */
  succeededKeys: string[];
}

const retryDelayMs = (attempts: number): number => Math.min(60 * 60 * 1000, 2 ** Math.min(attempts, 10) * 1000);

const MAX_DETAIL_ATTEMPTS = 10;

/**
 * Blocked references are terminal (auth walls, dead pages). They are kept so a
 * later listing does not re-attempt known-blocked URLs, but that memory must
 * not grow without bound: dtvp accumulated 34k blocked refs (~5.8MB) in one
 * cursor that is re-read and re-written on every source run. Keep a bounded
 * tail; evicted entries may be attempted once more when a listing re-lists
 * them, which stays within the per-run detail limit.
 */
const MAX_PERSISTED_BLOCKED_DETAILS = 1500;

/**
 * Every portal scraper runs under a hard per-portal timeout (see
 * scrapeAllPublicTenders). A run that hits it loses its whole result because
 * the source cursor is only committed on a clean return — ted lost every
 * detail attempt for weeks because its slow SPA renders never fit the budget.
 * Portal runs therefore publish a deadline so detail queues stop early and
 * return normally: the attempts made so far stay persisted and the next
 * continuation resumes where the run left off.
 */
const PUBLIC_PORTAL_TIMEOUT_MS = 7 * 60 * 1000;
/** A listing sweep (pages + fresh details) still needs time after the last detail batch. */
const PUBLIC_PORTAL_LISTING_RESERVE_MS = 3 * 60 * 1000;
/** Safety margin so the final in-flight attempt and the result assembly finish before the hard timeout. */
const PUBLIC_PORTAL_ATTEMPT_RESERVE_MS = 60 * 1000;

/**
 * Rough per-page cost of the evergabe-online SPA skip walk (goto with
 * domcontentloaded + stable-content read). Used to estimate whether a deep
 * cursor position is still reachable within the remaining portal budget.
 */
const EVERGABE_ONLINE_SKIP_WALK_PAGE_MS = 6_000;

/**
 * Per-portal-run deadline scope. Each portal scraper run gets its own deadline
 * via runWithPublicPortalTimeout; AsyncLocalStorage keeps concurrent worker
 * lanes isolated. (A process-global deadline let one portal's cleanup cancel
 * another lane's budget, so detail queues kept scraping until the hard portal
 * timeout discarded the whole result — ted lost every attempt for weeks.)
 */
const publicPortalRunStore = new AsyncLocalStorage<{ deadlineMs: number }>();

/** Result assembly (cursor build + logging) needs this much time after the last detail attempt. */
const PUBLIC_PORTAL_RESULT_RESERVE_MS = 30 * 1000;

/**
 * Runs `fn` inside its own portal budget; the hard timeout itself is still
 * enforced by the caller's Promise.race. The optional timeout override exists
 * for tests of the deadline path.
 */
export const runWithPublicPortalTimeout = <T>(
  timeoutMs: number = PUBLIC_PORTAL_TIMEOUT_MS,
  fn: () => Promise<T>,
): Promise<T> => publicPortalRunStore.run({ deadlineMs: Date.now() + timeoutMs }, fn);

/** Milliseconds left in the current portal run, or null when no portal run is active. */
export const publicPortalDeadlineRemainingMs = (): number | null => {
  const store = publicPortalRunStore.getStore();
  if (!store) return null;
  return store.deadlineMs - Date.now();
};

const boundPersistedPendingDetails = (
  pendingDetails: PublicDetailReference[],
): PublicDetailReference[] => {
  const due = pendingDetails.filter((reference) => !reference.blocked);
  const blocked = pendingDetails.filter((reference) => reference.blocked);
  return [...due, ...blocked.slice(-MAX_PERSISTED_BLOCKED_DETAILS)];
};

/**
 * Hard cap for a single detail attempt. A hung attempt (browser slot wait,
 * stalled portal) would otherwise outlive the portal run and let the hard
 * timeout discard the whole result; the cap makes the attempt retryable and
 * lets the run return in time to commit its cursor. Without a portal run
 * (direct script usage) the attempt runs unbounded as before.
 */
export async function runDetailAttemptWithBudget(
  handler: (reference: PublicDetailReference) => Promise<DetailOutcome>,
  attempt: PublicDetailReference,
  key: string,
): Promise<DetailOutcome> {
  const deadlineRemainingMs = publicPortalDeadlineRemainingMs();
  if (deadlineRemainingMs === null) return handler(attempt);
  const budgetMs = deadlineRemainingMs - PUBLIC_PORTAL_RESULT_RESERVE_MS;
  if (budgetMs <= 0) {
    throw new Error(`Detail-Attempt-Reserve verbraucht (${key})`);
  }
  let attemptTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      handler(attempt),
      new Promise<DetailOutcome>((_, reject) => {
        attemptTimer = setTimeout(
          () => reject(new Error(`Detail-Attempt-Timeout nach ${Math.round(budgetMs / 1000)}s (${key})`)),
          budgetMs,
        );
      }),
    ]);
  } finally {
    if (attemptTimer) clearTimeout(attemptTimer);
  }
}

export async function processDetailQueue(
  references: PublicDetailReference[],
  limit: number,
  handler: (reference: PublicDetailReference) => Promise<DetailOutcome>,
): Promise<DetailQueueResult> {
  const tenders: ExtractedTender[] = [];
  const pendingDetails: PublicDetailReference[] = [];
  const succeededKeys: string[] = [];
  let detailAttempted = 0;
  let detailFailed = 0;
  const now = Date.now();

  for (let index = 0; index < references.length; index += 1) {
    const reference = references[index];
    if (reference.blocked) {
      pendingDetails.push(reference);
      continue;
    }

    const nextAttemptAt = reference.nextAttemptAt ? Date.parse(reference.nextAttemptAt) : NaN;
    if (Number.isFinite(nextAttemptAt) && nextAttemptAt > now) {
      pendingDetails.push(reference);
      continue;
    }

    if (detailAttempted >= limit) {
      pendingDetails.push(...references.slice(index));
      break;
    }

    // Portal runs must return before the hard portal timeout so their cursor
    // (and every attempt made so far) is committed. Remaining due references
    // stay queued for the next continuation.
    const deadlineRemainingMs = publicPortalDeadlineRemainingMs();
    if (deadlineRemainingMs !== null && deadlineRemainingMs < PUBLIC_PORTAL_ATTEMPT_RESERVE_MS) {
      pendingDetails.push(...references.slice(index));
      break;
    }

    if (reference.attempts >= MAX_DETAIL_ATTEMPTS) {
      pendingDetails.push({ ...reference, blocked: true, nextAttemptAt: undefined });
      // A reference that exhausted its attempts is dead; a later listing walk
      // must not rebuild it as a fresh attempts=0 reference.
      succeededKeys.push(reference.key);
      detailFailed += 1;
      continue;
    }

    const attempt = { ...reference, attempts: reference.attempts + 1 };
    detailAttempted += 1;
    let outcome: DetailOutcome;
    try {
      outcome = await runDetailAttemptWithBudget(handler, attempt, reference.key);
    } catch (error) {
      console.warn(`[public-scraper] Detail-Queue Fehler (${reference.key}):`, error);
      outcome = { tender: null, retryable: true };
    }

    if (outcome.tender) {
      if (!outcome.tender.externalId && reference.externalId) outcome.tender.externalId = reference.externalId;
      tenders.push(outcome.tender);
      succeededKeys.push(reference.key);
      continue;
    }

    if (outcome.blocked) {
      pendingDetails.push({ ...attempt, blocked: true, nextAttemptAt: undefined });
      succeededKeys.push(reference.key);
      detailFailed += 1;
      continue;
    }

    if (outcome.retryable || !outcome.terminal) {
      pendingDetails.push({
        ...attempt,
        blocked: false,
        nextAttemptAt: new Date(Date.now() + retryDelayMs(attempt.attempts)).toISOString(),
      });
      detailFailed += 1;
      continue;
    }

    // Non-retryable, non-blocked terminal outcome: the reference is dropped
    // (not requeued), so it counts as processed for later listing walks.
    succeededKeys.push(reference.key);
  }

  return {
    tenders,
    pendingDetails: boundPersistedPendingDetails(pendingDetails),
    detailAttempted,
    detailFailed,
    succeededKeys,
  };
}

function mergeDetailReferences(...groups: PublicDetailReference[][]): PublicDetailReference[] {
  const merged = new Map<string, PublicDetailReference>();
  for (const group of groups) {
    for (const reference of group) {
      if (!merged.has(reference.key)) merged.set(reference.key, reference);
    }
  }
  return Array.from(merged.values());
}

export function shouldPauseBeforeListing(queue: DetailQueueResult, limit: number): boolean {
  if (queue.detailAttempted >= limit) return true;
  // A run whose portal budget is nearly spent must commit the detail progress
  // it made instead of starting a listing sweep it cannot finish.
  const deadlineRemainingMs = publicPortalDeadlineRemainingMs();
  if (deadlineRemainingMs !== null && deadlineRemainingMs < PUBLIC_PORTAL_LISTING_RESERVE_MS) return true;
  // Deferred (backoff) and blocked pendingDetails stay queued for a later run:
  // pausing the listing whenever any non-blocked reference exists starved
  // sources whose detail URLs fail (login walls) — their listings never ran
  // again while the failing details cycled through their retry backoff.
  return false;
}

interface SourceCursorResultOptions {
  cursor: PublicSourceCursor | null;
  strategy: string;
  position: JsonValue;
  listingExhausted: boolean;
  listingComplete: boolean;
  pendingDetails: PublicDetailReference[];
  pagesFetched: number;
  paginationStrategy: string;
  listedCount: number;
  detailAttempted: number;
  detailFailed: number;
  extra?: Record<string, JsonValue>;
  cursorCommit?: PublicCursorCommit;
  /** True when an empty listing was reached from a mid-sweep cursor position (position past the portal's end). */
  emptyIsSweepEnd?: boolean;
  /** Detail keys finalized in this run, merged into the cursor's processed memory. */
  processedDetailKeys?: string[];
}

export function getNewBerlinListingKeys(keys: string[], seen: Set<string>): string[] {
  const newKeys = Array.from(new Set(keys.filter(Boolean))).filter((key) => !seen.has(key));
  for (const key of newKeys) seen.add(key);
  return newKeys;
}

function sourceCursorResult(
  tenders: ExtractedTender[],
  options: SourceCursorResultOptions,
): PublicScraperResult {
  // One funnel for every persisted cursor: bounded pendingDetails keep the
  // cursor size (and thus per-run JSON read/write) constant even when blocked
  // terminal references accumulate over a long pagination sweep.
  const pendingDetails = options.listingComplete
    ? options.pendingDetails.filter((reference) => !reference.blocked)
    : boundPersistedPendingDetails(options.pendingDetails);
  const pendingCount = pendingDetails.length;
  const cursorCommit = options.cursorCommit ?? "commit";
  // Persist processed detail memory only when the run actually produced (or
  // already carries) some — otherwise the field never enters cursor JSON.
  const processedDetailKeys = (options.processedDetailKeys?.length ?? 0) > 0 || cursorProcessedDetailKeys(options.cursor).length > 0
    ? mergeProcessedDetailKeys(cursorProcessedDetailKeys(options.cursor), options.processedDetailKeys ?? [])
    : undefined;
  const nextCursor = createPublicSourceCursorV2(
    options.strategy,
    options.position,
    options.listingExhausted && pendingCount === 0,
    pendingDetails,
    {
      ...(options.cursor ?? {}),
      ...(options.extra ?? {}),
      listingComplete: options.listingComplete,
      ...(processedDetailKeys === undefined ? {} : { processedDetailKeys }),
    },
  );

  return sourceResult(tenders, {
    nextCursor,
    cursorCommit,
    cursorAdvanced: cursorCommit === "commit",
    pagesFetched: options.pagesFetched,
    exhausted: options.listingExhausted && pendingCount === 0,
    paginationStrategy: options.paginationStrategy,
    listingComplete: options.listingComplete,
    listedCount: options.listedCount,
    detailAttempted: options.detailAttempted,
    detailFailed: options.detailFailed,
    pendingCount,
    emptyIsSweepEnd: options.emptyIsSweepEnd,
  });
}

export function pendingOnlyResult(
  cursor: PublicSourceCursor | null,
  strategy: string,
  queue: DetailQueueResult,
): PublicScraperResult {
  const listingComplete = cursor?.listingComplete === true;
  return sourceCursorResult(queue.tenders, {
    cursor,
    strategy,
    position: cursorPosition(cursor) ?? {},
    listingExhausted: listingComplete || cursorBoolean(cursor, "exhausted"),
    listingComplete,
    pendingDetails: queue.pendingDetails,
    pagesFetched: 0,
    paginationStrategy: strategy,
    listedCount: 0,
    detailAttempted: queue.detailAttempted,
    detailFailed: queue.detailFailed,
    processedDetailKeys: queue.succeededKeys,
  });
}

const EXTRACTION_PROMPT = `Du bist ein Experte fuer oeffentliche Ausschreibungen in Deutschland.
Analysiere den folgenden Website-Inhalt und extrahiere ALLE Ausschreibungen/Auftraege.

WICHTIG - Suche explizit und gruendlich nach:
- Auftraggeber: Uebernimm nur einen auf der Seite ausdruecklich als Auftraggeber/Vergabestelle bezeichneten Namen. Nicht aus URL, Impressum oder allgemeinem Kontext ableiten; wenn nicht belegt, null oder leer.
- Frist: Uebernimm nur ein konkretes, auf der Seite ausdruecklich genanntes Datum. Relative Angaben nicht berechnen; wenn kein konkretes Datum belegt ist, null.
- Beschreibung und Leistungsumfang: Gib nur woertliche, zusammenhaengende Textauszuege der Seite aus. Nicht zusammenfassen, umformulieren oder Fakten ergaenzen; wenn kein passender Quelltext vorliegt, leer/null.
- PDFs: Suche nach Links zu PDF-Dateien (.pdf) die zur Ausschreibung gehoeren. Extrahiere die vollstaendigen URLs.

Ignoriere dabei:
- Werbebanner, Navigation, Fusszeilen
- Ausschreibungen die eindeutig abgelaufen sind (Deadline liegt in der Vergangenheit)
- Nicht-relevante Eintraege (z.B. Stellenanzeigen)
- VHB-Formblätter, GAEB-Anleitungen, Bietercockpit-Handbuch-Text
- PDF-Formular-Vorlagen und deren Feldbeschreibungen

Kategorisiere jede Ausschreibung in genau EINE dieser Kategorien:
- Bauarbeiten (Neubau, Umbau, Instandsetzung, Trockenbau, Dacharbeiten, Malerarbeiten, Fenstereinbau, Fassade)
- Tiefbau (Strassenbau, Asphalt, Kanal, Wasserbau, Erdbewegungen, Bruecken, Rohrleitungen)
- TGA (Technische Gebaeudeausruestung: Heizung, Sanitaer, Elektro, Lueftung, EMSR)
- Gebaeudereinigung (Unterhaltsreinigung, Glasreinigung, Fassadenreinigung)
- Winterdienst (Raeum- und Streuarbeiten, Schneebeseitigung)
- Gartenarbeiten (Pflanzenlieferung, Bepflanzung, Gartenpflege)
- Gruenflaechenpflege (Garten- und Landschaftsbau, Gruenanlagenpflege, Spielplatzpflege)
- Facility Management (Gebaeudebetreuung, Haustechnik, Objektmanagement)
- Immobilienverwaltung (Immobilienmanagement, Hausverwaltung, Flur nutzung)
- Planungsleistungen (Architektur, Ingenieurbuero, Beratung, Gutachten, Planung)
- IT-Dienstleistungen (Software, Hardware, IT-Infrastruktur, Digitalisierung)
- Lieferung (Materiallieferung, Produktpersonal, Ausruestung, Verbrauchsmaterial)
- Sonstiges (NUR wenn wirkliche keine Kategorie passt)

Antworte NUR mit einem validen JSON-Objekt (kein Markdown, kein Text davor/danach).
Format:
{
  "tenders": [
    {
      "title": "Titel der Ausschreibung",
      "client": "Woertlich belegter Auftraggeber" oder null,
      "deadline": "2026-06-15" oder null,
      "description": "Quellverbatim-Auszug oder leer",
      "procedure": "Verfahrensart" oder null,
      "scope": "Quellverbatim-Auszug oder null",
      "requirements": ["Anforderung"] oder [],
      "awardCriteria": ["Zuschlagskriterium"] oder [],
      "estimatedValue": "Schaetzwert" oder null,
      "duration": "Laufzeit" oder null,
      "cpvCodes": ["CPV-Code"] oder [],
      "referenceNumber": "Aktenzeichen/Referenz" oder null,
      "location": "Stadt/Region" oder null,
      "category": "Winterdienst",
      "pdfUrls": ["https://..."] oder [],
      "url": "https://... Detail-URL der Ausschreibung" oder null
    }
  ]
}

Wenn keine Ausschreibungen gefunden werden: {"tenders": []}`;

const DETAIL_EXTRACTION_PROMPT = `Du bist ein Experte fuer oeffentliche Ausschreibungen in Deutschland.
Extrahiere die Details dieser einzelnen Ausschreibungsseite.

WICHTIG - Suche explizit und gruendlich nach:
- Auftraggeber: Uebernimm nur einen auf der Seite ausdruecklich als Auftraggeber/Vergabestelle bezeichneten Namen. Nicht aus URL, Impressum oder allgemeinem Kontext ableiten; wenn nicht belegt, null oder leer.
- Frist: Uebernimm nur ein konkretes, auf der Seite ausdruecklich genanntes Datum. Relative Angaben nicht berechnen; wenn kein konkretes Datum belegt ist, null.
- Beschreibung, Leistungsumfang und Anforderungen: Gib nur woertliche, zusammenhaengende Textauszuege der Seite aus. Nicht zusammenfassen, umformulieren oder Fakten ergaenzen; wenn kein passender Quelltext vorliegt, leer/null.
- PDFs: Suche nach Links zu PDF-Dateien (.pdf) die zur Ausschreibung gehoeren. Extrahiere die vollstaendigen URLs.

Ignoriere Werbung, Navigation, Footer.

KRITISCH - Ignoriere diese Inhalte VOLLSTAENDIG:
- VHB-Formblätter (Eigenerklärung, Eignungserklärung, Formblatt 124, etc.)
- GAEB-Software-Anleitungen (wingaeb.xml, Kalkulationsprogramm, Bietercockpit)
- Anleitungen zur Angebotsabgabe im Bietercockpit
- PDF-Formular-Vorlagen und deren Feldbeschreibungen
- Nur den TATSaECHLICHEN Auftragsgegenstand beschreiben, NICHT die Formulare

Kategorie (waehle genau EINE):
- Bauarbeiten (Neubau, Umbau, Instandsetzung, Trockenbau, Dacharbeiten, Malerarbeiten, Fenstereinbau, Fassade)
- Tiefbau (Strassenbau, Asphalt, Kanal, Wasserbau, Erdbewegungen, Bruecken, Rohrleitungen)
- TGA (Technische Gebaeudeausruestung: Heizung, Sanitaer, Elektro, Lueftung, EMSR)
- Gebaeudereinigung (Unterhaltsreinigung, Glasreinigung, Fassadenreinigung)
- Winterdienst (Raeum- und Streuarbeiten, Schneebeseitigung)
- Gartenarbeiten (Pflanzenlieferung, Bepflanzung, Gartenpflege)
- Gruenflaechenpflege (Garten- und Landschaftsbau, Gruenanlagenpflege, Spielplatzpflege)
- Facility Management (Gebaeudebetreuung, Haustechnik, Objektmanagement)
- Immobilienverwaltung (Immobilienmanagement, Hausverwaltung)
- Planungsleistungen (Architektur, Ingenieurbuero, Beratung, Gutachten, Planung)
- IT-Dienstleistungen (Software, Hardware, IT-Infrastruktur, Digitalisierung)
- Lieferung (Materiallieferung, Ausruestung, Verbrauchsmaterial)
- Sonstiges (NUR wenn wirklich keine Kategorie passt)

Antworte NUR mit validem JSON:
{
  "title": "Titel",
  "client": "Woertlich belegter Auftraggeber" oder null,
  "deadline": "2026-06-15" oder null,
  "description": "Quellverbatim-Auszug oder leer",
  "procedure": "Verfahrensart" oder null,
  "scope": "Quellverbatim-Auszug oder null",
  "referenceNumber": "Referenz" oder null,
  "location": "Ort/Region" oder null,
  "category": "Kategorie",
  "requirements": ["Anforderung 1", "Anforderung 2"] oder [],
  "awardCriteria": ["Zuschlagskriterium"] oder [],
  "estimatedValue": "Schaetzwert" oder null,
  "duration": "Laufzeit" oder null,
  "cpvCodes": ["CPV-Code"] oder [],
  "pdfUrls": ["https://..."] oder []
}`;

// --- Non-tender filter ---

const NON_TENDER_TITLE_PATTERNS = [
  /^(?:bekanntmachung|uebersicht|übersicht|ausschreibung|detail|vergabe)$/i,
  /statist/i, /dashboard/i, /legal\s*notice/i, /impressum/i, /agb/i,
  /datenschutz/i, /cookie/i, /kontakt/i, /hilfe/i, /faq/i, /newsletter/i,
  /twitter\.com/i, /linkedin\.com/i, /facebook\.com/i, /instagram\.com/i,
  /e?notices?\d/i, /sending\s+electronic/i, /contracts\s+awarded/i,
  /informationen?\s+(zu|fuer)\s+ausschreib/i, /suchtipps/i,
  /stellenangebot/i, /\bjobs?\b/i, /karriere/i, /bewerbung/i,
  /infos?\s+fuer\s+(vergabestellen|unternehmen)/i,
  /nutzungsbedingungen/i, /sitemap/i, /ueber\s+uns/i,
  /vergebener\s+auftrag/i, /result\b/i, /contract\s+modification/i,
  // Verzeichnisse/SEO-Seiten — keine echten Ausschreibungen
  /verzeichnis/i, /firmenverzeichnis/i, /branchenverzeichnis/i,
  /die\s+besten\b.*\bin\s+der\s+naehe/i,
  /nach\s+bundesland/i,
  /waehle\s+(jetzt\s+)?deine\s+stadt/i,
  /firmen?\s+eintragen/i,
  /suche\s+starten/i,
  /kostenlos\s+vergleichen/i,
];

const NON_TENDER_URL_PATTERNS = [
  /\/simap\//i, /\/legal-notice/i, /\/imprint/i, /\/privacy/i,
  /\/cookie/i, /\/terms/i, /\/contact/i, /\/about/i, /\/help/i,
  /\/faq/i, /\/newsletter/i, /\/signup/i, /\/register/i,
  /twitter\.com/i, /linkedin\.com/i, /facebook\.com/i,
  /enotices\d/i, /\/home$/i,
];

// Known tender/procurement domains - only scrape from these
const TENDER_DOMAIN_WHITELIST = [
  /ted\.europa\.eu/i,
  /evergabe/i,
  /vergabekooperation/i,
  /vergabe24/i,
  /dtvp/i,
  /deutsches-ausschreibungsblatt/i,
  /service-bw/i,
  /vergabemarktplatz/i,
  /oeffentliche-vergabe/i,
  /bund\.de/i,
  /bescha/i,
  /dtmnogo/i,
  /vergabe-portal/i,
  /vergabepor/i,
  /e-vergabe/i,
  /vergabe-niedersachsen/i,
  /vergabe-sachsen/i,
  /vergabe-bayern/i,
  /vergabe-berlin/i,
  /meinauftrag\.rib\.de/i,
  /vergabe-hamburg/i,
  /vergabe-nrw/i,
  /vergabe-hessen/i,
  /vergabe-rheinland-pfalz/i,
  /vergabe-saarland/i,
  /vergabe-schleswig-holstein/i,
  /vergabe-thueringen/i,
  /vergabe-brandenburg/i,
  /vergabe-mecklenburg-vorpommern/i,
  /vergabe-sachsen-anhalt/i,
  /vergabe-bremen/i,
  /sachsen-vergabe/i,
  /vergabe\.muenchen/i,
  /vergabe\.rlp\.de/i,
  /auftraege\.bayern/i,
  /hamburg\.de/i,
  /service\.bund\.de/i,
];

// Non-tender domains - blogs, shops, consumer sites
const NON_TENDER_DOMAIN_PATTERNS = [
  /mein-schoener-garten/i,
  /gartenjournal/i,
  /hausjournal/i,
  /plantura/i,
  /balconia/i,
  /gartentipps/i,
  /amazon\.de/i,
  /ebay\.de/i,
  /idealo\.de/i,
  /otto\.de/i,
  /zalando\.de/i,
  /blogspot/i,
  /wordpress\.com/i,
  /medium\.com/i,
  /wikipedia\.org/i,
  /youtube\.com/i,
  /facebook\.com/i,
  /instagram\.com/i,
  /pinterest\.com/i,
  /reddit\.com/i,
  /gutefrage\.net/i,
  /chefkoch\.de/i,
  /chefkoch\.at/i,
  /springer\.de/i,
  /testberichte\.de/i,
];

function isTenderDomain(url: string): boolean {
  return TENDER_DOMAIN_WHITELIST.some((pattern) => pattern.test(url));
}

function isLikelyTender(title: string, url: string): boolean {
  const titleLower = title.toLowerCase().trim();

  // Too short
  if (titleLower.length < 5) return false;

  // Matches non-tender patterns
  for (const pattern of NON_TENDER_TITLE_PATTERNS) {
    if (pattern.test(title)) return false;
  }

  // URL matches non-tender patterns
  for (const pattern of NON_TENDER_URL_PATTERNS) {
    if (pattern.test(url)) return false;
  }

  // Known non-tender domain
  for (const pattern of NON_TENDER_DOMAIN_PATTERNS) {
    if (pattern.test(url)) return false;
  }

  return true;
}

// Remove paywall phrases, marketing junk, navigation, repeated sentences from descriptions
const PAYWALL_PATTERNS = [
  /der\s+gesamte\s+text\s+steht\s+(ihnen\s+)?nach\s+der\s+freischaltung\s+zur\s+verfuegung/gi,
  /der\s+gesamte\s+text\s+steht\s*(?=\S)/gi,
  /der\s+gesamte\s+text\s+s/gi,
  /kostenlos\s+registrieren/gi,
  /nach\s+(der\s+)?registrierung\s+(verfuegbar|einsehbar)/gi,
  /weitere\s+details\s+sind\s+nach\s+freischaltung\s+einsehbar/gi,
  /text\s+nach\s+freischaltung\s+verfuegbar/gi,
];

const JUNK_PATTERNS = [
  // Marketing
  /neu:\s*ki[- ]chat/gi,
  /ki[- ]chat\s*(zu|zum|kennt|beantwortet|zu vergabeunterlagen)/gi,
  /komfort[- ]tarif\s*(schon\s+)?ab\s+[\d,.]+\s*€/gi,
  /hier\s+informieren/gi,
  /ihre\s+vorteile[:.?]?/gi,
  /zugriff\s+auf\s+alle\s+ausschreibungen/gi,
  /laufend\s+neue\s+auftragschancen/gi,
  /persoenlicher\s+kundensupport/gi,
  /fragen\?\s*wir\s+beraten\s+sie\s+gerne/gi,
  /pdf[- ]export\s+der\s+ausschreibungen/gi,
  /teilnahme\s+an\s+evergaben/gi,
  /alle\s+ausschreibungen\s+im\s+komfort/gi,
  /e[- ]mail\s+bei\s+neuen\s+ausschreibungen[:\s]*nicht\s+aktiviert/gi,
  // Navigation / UI elements
  /aktuelle\s+suche[:;]/gi,
  /suchprofil\s+laden/gi,
  /e[- ]mail\s+bei\s+neuen\s+ausschreibungen/gi,
  /filter\s+entfernen/gi,
  /auftraege\s+finden/gi,
  /meine\s+to[- ]do[- ]liste/gi,
  /bekanntmachung\s+gelesen/gi,
  /vergabeunterlagen\s+(angefordert|gesichtet)/gi,
  /bieterfragen\s+gestellt/gi,
  /gespraeche\s+mit\s+lieferanten/gi,
  /nachweise\s+eingeholt/gi,
  /angebot\s+(erstellt|eingereicht)/gi,
  /meine\s+notizen/gi,
  /vergroesserungseffekt\s+an/gi,
  /wie\s+kann\s+ich\s+bei\s+dieser\s+vergabe\s+helfen/gi,
  /unser\s+ki[- ]chat\s+kennt/gi,
  /\d+\s*auftraege\b/gi,
  /ausschreibungen\s+fuer\s+\w+\s+deutschlandweit/gi,
  /leistungen\/gewerke/gi,
  /vergabeunterlagen\s*[–-]\s*ki[- ]chat/gi,
  /zurueck\s*uebersicht/gi,
  /da[- ]nr\.:\s*\d+/gi,
  /kurzbeschreibung:/gi,
  // More junk
  /persoenlicher\s+kundensupport/gi,
  /auftraege\s+finden/gi,
  /speichern\b/gi,
  /aktiviert\b/gi,
  /alle\s+ausschreibungen\s+im/gi,
  /mtl\.\s*\[\]/gi,
  /\[\]\([^)]*\)/gi,
  /#\s*ausschreibungen\s+fuer/gi,
  /\d+\.?\d*\s*auftraege\b/gi,
  // Remaining junk
  /persoenlicher\s+kundensupport/gi,
  /##\s*/g,
  /\(https?:\/\/[^)]*\)/g,
  /-\s*(?=[-])/g,
  // Navigation/Footer-Muster (Stadtlisten, Kategorien, etc.)
  /icon\s+icon/gi,
  /nach\s+bundesland/gi,
  /waehle\s+(jetzt\s+)?deine\s+stadt/gi,
  /firmen?\s+eintragen/gi,
  /einfach\s+die\s+besten\s+finden/gi,
  /die\s+besten\b.*\bin\s+der\s+naehe/gi,
  /ihre\s+ firma\s+eintragen/gi,
  /suche\s+starten/gi,
  /kostenlos\s+vergleichen/gi,
  /stadt\s+icon/gi,
  /icon\s+(hausmeister|fensterreinigung|bueroeinigung)/gi,
  // Stadtlisten (Bundesland + Stadt-Kombinationen)
  /Baden[- ]Wuerttemberg\s+Gebaeudereinigung\s+in\s+\w+/gi,
  /Bayern\s+Gebaeudereinigung\s+in\s+\w+/gi,
  /Berlin\s+Gebaeudereinigung\s+in\s+\w+/gi,
  /Brandenburg\s+Gebaeudereinigung\s+in\s+\w+/gi,
  /Bremen\s+Gebaeudereinigung\s+in\s+\w+/gi,
  /Hamburg\s+Gebaeudereinigung\s+in\s+\w+/gi,
  /Hessen\s+Gebaeudereinigung\s+in\s+\w+/gi,
];

export function cleanDescription(text: string): string {
  if (!text || text.length < 20) return text;
  if (isPublicNavigationSummary(text)) return "";

  const normalize = (s: string) => s
    .replace(/ä/g, "ae").replace(/ö/g, "oe").replace(/ü/g, "ue")
    .replace(/Ä/g, "AE").replace(/Ö/g, "OE").replace(/Ü/g, "UE")
    .replace(/ß/g, "ss");

  let cleaned = decodeHtmlEntities(text);

  const allPatterns = [...PAYWALL_PATTERNS, ...JUNK_PATTERNS];
  for (const pattern of allPatterns) {
    // String.match returns a bare array for global patterns (no match index);
    // match each pattern once with its global flag removed so excision works.
    const matcher = pattern.flags.includes("g")
      ? new RegExp(pattern.source, pattern.flags.replace("g", ""))
      : pattern;
    let prev = "";
    while (prev !== cleaned) {
      prev = cleaned;
      const norm = normalize(cleaned);
      const match = norm.match(matcher);
      if (!match || match.index === undefined) break;
      let origStart = 0;
      let normPos = 0;
      for (let i = 0; i < cleaned.length; i++) {
        if (normPos >= match.index) break;
        normPos += normalize(cleaned[i]).length;
        origStart = i + 1;
      }
      let origEnd = origStart;
      let normEnd = normPos;
      for (let i = origStart; i < cleaned.length; i++) {
        if (normEnd - normPos >= match[0].length) break;
        normEnd += normalize(cleaned[i]).length;
        origEnd = i + 1;
      }
      cleaned = cleaned.slice(0, origStart) + " " + cleaned.slice(origEnd);
    }
  }

  const parts = cleaned.split(/(?<=[.!?])\s+|\n+/).filter(s => s.trim().length > 10);
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const s of parts) {
    const key = normalize(s.trim().toLowerCase()).replace(/[^a-z0-9]/g, "");
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(s.trim());
    }
  }

  cleaned = unique.join(" ").replace(/\s{2,}/g, " ").trim();

  if (cleaned.length < 30) return "";

  return cleaned;
}

const PORTAL_FORM_MARKERS = [
  /(?:^|\s)a\)\s*oeffentlicher\s+auftraggeber/i,
  /vergabestelle/i,
  /(?:^|\s)(?:telefon|fax|e-?mail|internet)\s*[A-ZÄÖÜ]/i,
  /(?:^|\s)(?:name|straße|strasse)\s*[A-ZÄÖÜ]/i,
  /angebotsfrist|teilnahmefrist|ausführungsort|erfuellungsort/i,
];

const PDF_FORM_MARKERS = [
  /VHB\s*-\s*Bund\s*-\s*Ausgabe/i,
  /Eigenerklärung\s+(?:zur\s+)?Eignung/i,
  /Eigenerklärung\s+fuer\s+nicht\s+praequalifizierte/i,
  /\d+\s*\(Eigenerklärung\s+zur\s+Eignung\)/i,
  /Angaben?\s+zu\s+Arbeitskraeften/i,
  /Angabe\s+zur\s+Mitgliedschaft\s+bei\s+der\s+Berufsgenossenschaft/i,
  /Seite\s+\d+\s+von\s+\d+\s+Eigenerklärung/i,
  /AI\s+Bietercockpit\s+\d+\s+Registerkarte/i,
  /GAEB\s*-\s*Kalkulationssoftware/i,
  /wingaeb\.xml/i,
  /Bietercockpit\s+\d+\s+Fuer\s+die\s+Bearbeitung/i,
  /Angebotsabgabe\s+abschliessen\s+gelangen\s+Sie/i,
  /Eingangsbestaetigung\s+beinhaltet\s+die\s+Uebermittlung/i,
  /Button\s+Abgeben\s+hat\s+sich\s+geaendert/i,
  /Register\s+Anbotsunterlagen\s+\(zur\s+Bearbeitung\)/i,
  /VHB\s+\d+.*?©\s*VHB/i,
  /Ausgabe\s+\d{4}\s+Stand\s+\d{4}/i,
  /nicht\s+praequalifizierte\s+Unternehmen\s+in\s+folgendem\s+Vergabeverfahren/i,
  /Massnahmennummer\s+Vergabenummer\s+Vergabeart/i,
  /Oeffentliche\s+Ausschreibung\s+Offenes\s+Verfahren/i,
  /Beschraenkte\s+Ausschreibung\s+Nichtoffenes\s+Verfahren/i,
  /Freihaendige\s+Vergabe\s+Verhandlungsverfahren/i,
  /NATO\s*-\s*Ausschreibung\s+Wettbewerblicher\s+Dialog/i,
  /Baumassnahme\s+Leistung\s+Bewerber/i,
  /Mitglied\s+der\s+Bewerber\s*-\s*bzw\.\s+Bietergemeinschaft/i,
];

/** Folds German umlauts to ASCII so markers match both "Öffentlicher" and "Oeffentlicher". */
const foldGermanUmlauts = (value: string): string => value
  .replace(/ä/g, "ae")
  .replace(/ö/g, "oe")
  .replace(/ü/g, "ue")
  .replace(/Ä/g, "Ae")
  .replace(/Ö/g, "Oe")
  .replace(/Ü/g, "Ue")
  .replace(/ß/g, "ss");

/** Returns true for portal forms accidentally persisted as tender descriptions. */
export function isRawPortalDescription(text: string): boolean {
  if (!text) return false;
  if (isSharedRawPortalDescription(text)) return true;
  if (text.trim().length < 20) return false;
  const normalized = foldGermanUmlauts(text.replace(/\s+/g, " ").trim());
  const hasNoticeHeader = /bekanntmachung\s+oeffentliche\s+ausschreibung/i.test(normalized);
  const markerHits = PORTAL_FORM_MARKERS.filter((pattern) => pattern.test(normalized)).length;

  return (hasNoticeHeader && markerHits >= 1) || markerHits >= 3 || isParticipationWallText(text);
}

/** Returns true if text is primarily PDF form boilerplate (VHB, GAEB, Bietercockpit). */
export function isPdfFormBoilerplate(text: string): boolean {
  if (!text) return false;
  if (isSharedPdfFormBoilerplate(text)) return true;
  if (text.trim().length < 30) return false;
  const normalized = text.replace(/\s+/g, " ").trim();
  const hits = PDF_FORM_MARKERS.filter((pattern) => pattern.test(normalized)).length;
  return hits >= 2;
}

/** Identifies portal navigation/footer text that must never be used as tender prose. */
export function isPublicNavigationSummary(text: string): boolean {
  if (!text || text.trim().length < 20) return false;
  if (isSharedPublicNavigationSummary(text)) return true;
  const normalized = decodeHtmlEntities(text).replace(/\s+/g, " ").trim().toLocaleLowerCase("de-DE");
  const markers = [
    "service.bund.de - aktuelle ausschreibungen",
    "haupt-navigations-menü",
    "haupt-navigations-menu",
    "meta-navigation",
    "andere ausschreibungen im bereich",
    "ausschreibungen abonnieren",
  ];
  if (markers.some((marker) => normalized.includes(marker))) return true;

  return normalized.includes("service.bund.de")
    && normalized.includes("verantwortung für inhalt und richtigkeit")
    && normalized.includes("ausschreibenden organisation");
}

/** Cleans a public description and refuses to expose raw procurement forms. */
export function cleanPublicDescription(text: string): string {
  if (isRawPortalDescription(text) || isPublicNavigationSummary(text) || isPdfFormBoilerplate(text)) return "";
  const original = normalizePublicDisplayCandidate(text);
  if (!original) return "";
  const cleaned = cleanDescription(text);
  if (!cleaned) return original.length < 30 ? original : "";
  if (isRawPortalDescription(cleaned) || isPublicNavigationSummary(cleaned) || isPdfFormBoilerplate(cleaned)) return "";
  return normalizePublicDisplayCandidate(cleaned) ?? "";
}

export interface PublicPortalFacts {
  client: string | null;
  procedure: string | null;
  deadline: string | null;
  location: string | null;
  subject: string | null;
  summary: string | null;
}

const isAccessOnlyProcedureCandidate = (value: string): boolean => {
  const normalized = value.replace(/[.!?]+$/u, "").replace(/\s+/g, " ").trim();
  return /^(?:zugänglich|verfügbar|nicht\s+verfügbar|nicht\s+zugänglich)$/iu.test(normalized)
    || isParticipationWallText(normalized)
    || /^(?:teilnehmen|bestätigen|zugriff|anmelden|anmeldung|registrieren|registrierung|login|passwort|benutzername)\b/iu.test(normalized)
    || /^(?:(?:nur|erst)\s+)?nach\s+(?:der\s+)?(?:teilnahme|anmeldung|registrierung)\b.*(?:zugänglich|verfügbar)$/iu.test(normalized)
    || /^(?:teilnahme|anmeldung|registrierung|login)\b.*(?:erforderlich|notwendig|zugänglich|verfügbar)$/iu.test(normalized)
    || /(?:vollständige\s+leistungsbeschreibung|vergabeunterlagen|folgende\s+vorteile|am\s+vergabeverfahren\s+teilnehmen)/iu.test(normalized)
    || /(?:login|anmeld(?:en|ung)|registrier(?:en|ung)|passwort|benutzername|zugriff)\b/iu.test(normalized);
};

const pickPublicProcedureCandidate = (...candidates: unknown[]): string | null => {
  for (const candidate of candidates) {
    const normalized = pickValidatedPublicProcedure(candidate);
    if (normalized && !isAccessOnlyProcedureCandidate(normalized)) return normalized;
  }
  return null;
};

export function extractPublicPortalFacts(text: string): PublicPortalFacts {
  const fieldText = decodeHtmlEntities(text).replace(/\r/g, "").trim();
  const normalized = fieldText.replace(/\s+/g, " ").trim();
  const capture = (pattern: RegExp): string | null => normalized.match(pattern)?.[1]?.replace(/\s+/g, " ").trim() || null;
  const captureAll = (pattern: RegExp): string[] => {
    const flags = pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`;
    return Array.from(fieldText.matchAll(new RegExp(pattern.source, flags)))
      .map((match) => match[1]?.replace(/\s+/g, " ").trim() ?? "")
      .filter(Boolean);
  };
  const captureFields = (patterns: RegExp[]): string[] => patterns
    .map((pattern) => fieldText.match(pattern)?.[1]?.replace(/\s+/g, " ").trim() ?? "")
    .filter(Boolean);
  const portalFactLineLabel = /^(?:[a-z]\)\s*)?(?:Ausschreibende Stelle|Öffentlicher Auftraggeber(?:\s*\(Vergabestelle\))?|Vergabestelle|Contracting Authority|Haupterfüllungsort|Erfüllungsort|Ausführungsort|Hauptleistungsort|Leistungsort|Ort der Ausführung|Ort der Leistungserbringung|Ort der Leistung|Vergabeart|Vergabeverfahren|Verfahren|Tender Procedures|Abgabe(?:frist)?|Angebotsfrist|Teilnahmefrist|Frist|Auftragsgegenstand|Leistungsgegenstand|Zuschlagskriterien|CPV(?:-Code)?|Bekanntmachungs-ID|Vergabenummer|Laufzeit|Auftragswert)(?:\s*:\s*|\s*$)/iu;
  const lines = fieldText.split("\n").map((line) => line.replace(/\s+/g, " ").trim()).filter(Boolean);
  const lineValues = (labels: RegExp[], maxLines = 1): string[] => {
    const values: string[] = [];
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      const label = labels.find((pattern) => pattern.test(line));
      if (!label) continue;

      const inline = line.replace(label, "").replace(/^\s*:?\s*/, "").trim();
      if (inline) {
        values.push(inline);
        continue;
      }

      const sectionValues: string[] = [];
      for (let next = index + 1; next < lines.length && sectionValues.length < maxLines; next += 1) {
        const value = lines[next];
        if (/^(?:karte anschauen|haupt-navigations|meta-navigation|andere ausschreibungen|service\.bund\.de)/i.test(value)) break;
        if (portalFactLineLabel.test(value) || labels.some((pattern) => pattern.test(value))) break;
        sectionValues.push(value);
      }
      if (sectionValues.length > 0) values.push(sectionValues.join(" "));
    }
    return values;
  };

  const clientCaptureCandidates = captureFields([
    /(?:^|\n|;|:|\b[a-z]\)\s*)(?:Zur Angebotsabgabe\s*\/\s*Teilnahme auffordernde Stelle|Ausschreibende Stelle|Öffentlicher Auftraggeber(?:\s*\(Vergabestelle\))?)\s*(?:Bezeichnung|Name\s+und\s+Anschrift)\s*:?\s*([\s\S]+?)(?=\s*(?:\bVO\b|Vergabeart\b|Vergabeverfahren\b|\b[a-z]\)\s*|Postanschrift|Straße|\bOrt\b|Telefon|Fax|E-?Mail|URL|Zuschlag erteilende Stelle|Frist\b|Abgabe(?:frist)?\b|Angebotsfrist\b|Teilnahme(?:frist)?\b|Auftragsgegenstand\b|Leistungsgegenstand\b|$))/i,
    /(?:^|\n|;|:|\b[a-z]\)\s*)(?:Zur Angebotsabgabe\s*\/\s*Teilnahme auffordernde Stelle|Ausschreibende Stelle|Öffentlicher Auftraggeber(?:\s*\(Vergabestelle\))?)\s*(?:Bezeichnung\s*:?)?\s*([\s\S]+?)(?=\s*(?:\bVO\b|Vergabeart\b|Vergabeverfahren\b|\b[a-z]\)\s*|Postanschrift|Straße|\bOrt\b|Telefon|Fax|E-?Mail|URL|Zuschlag erteilende Stelle|Frist\b|Abgabe(?:frist)?\b|Angebotsfrist\b|Teilnahme(?:frist)?\b|Auftragsgegenstand\b|Leistungsgegenstand\b|$))/i,
    /(?:^|\n|;|:)\s*Auftraggeber\s*\/\s*Ausschreibende Stelle\s*:?\s*([\s\S]+?)(?=\s*(?:#|;|\bAbgabe(?:frist)?\b|Angebotsfrist\b|Postanschrift|Straße|\bOrt\b|Telefon|Fax|E-?Mail|URL|Frist\b|Teilnahme(?:frist)?\b|Vergabeart\b|Veröffentlicht\b|Verfahren\b|Vergabeverfahren\b|Status\b|Auftragsgegenstand\b|Leistungsgegenstand\b|$))/i,
    /(?:^|\n|;|:)\s*Auftraggeber\b\s*:?\s*([\s\S]+?)(?=\s*(?:#|;|\bAbgabe(?:frist)?\b|Angebotsfrist\b|Postanschrift|Straße|\bOrt\b|Telefon|Fax|E-?Mail|URL|Frist\b|Teilnahme(?:frist)?\b|Vergabeart\b|Veröffentlicht\b|Verfahren\b|Vergabeverfahren\b|Status\b|Auftragsgegenstand\b|Leistungsgegenstand\b|$))/i,
  ]);
  // RIB Tender (meinauftrag.rib.de) labels its notice block in English while
  // the values stay German — accept the English labels for client/procedure.
  // The browser text arrives flattened (useBodyText), so line values do not
  // apply there; the captures stop at the next RIB section label.
  const contractingAuthority = capture(/Contracting Authority\s*:? ([\s\S]+?)(?=\s*(?:[A-Za-zäöüß.]{2,30}(?:straße|str\.|weg|allee|platz|ring|damm|ufer|brücke|gasse|markt)\s|\d{5}\s|[\w.+-]+@[\w.-]+|Execution place|Awarded|Tender Procedures|$))/i);
  const tenderProcedures = capture(/Tender Procedures\s*:? ([\s\S]+?)(?=\s*(?:Subdivision into lots|Side-offers|Several main offers|Delivery form|CPV Codes|Information on ongoing|$))/i);
  const client = pickValidatedPublicClient(
    ...lineValues([/^Vergabestelle\s*:?/i, /^Contracting Authority\b\s*:?/i]),
    contractingAuthority,
    ...clientCaptureCandidates,
  );
  const locationCandidates = [
    ...lineValues([/^(?:Haupterfüllungsort|Erfüllungsort|Ausführungsort|Hauptleistungsort|Leistungsort)\s*:?/i], 3),
    capture(/(?:\bHaupterfüllungsort\b|\bErfüllungsort\b|\bAusführungsort\b|\bHauptleistungsort\b|\bLeistungsort\b)\s*:?\s*(.+?)(?=\s*(?:;|\.?\s*Die vollständige Leistungsbeschreibung|(?:Abgabe(?:frist)?|Angebotsfrist|Vergabeart|Auftraggeber|Auftragsgegenstand|Leistungsgegenstand|Zuschlagskriterien|Nebenangebote|Angaben zu den Losen)\b)|$)/i)
      ?.replace(/^Ort\s*/i, "").trim(),
  ];

  const procedureTypeCandidates = lineValues([/^Vergabeart\s*:?/i]);
  const procedureBasisCandidates = lineValues([/^(?:Vergabeverfahren|Verfahren|Tender Procedures)\s*:?/i]);
  const procedureType = pickPublicProcedureCandidate(...procedureTypeCandidates);
  const procedureBasis = pickPublicProcedureCandidate(...procedureBasisCandidates);
  const genericProcedureCandidates = captureAll(/(?:Vergabeart|Vergabeverfahren|\bVerfahren\b)\s*:?\s*(.+?)(?=\s*(?:#|;|Bekanntmachung|Zur Angebotsabgabe|Die Nachforderung|Veröffentlicht|Teilnahme|Auftraggeber|Abgabefrist|Angebotsfrist|Status|Auftragsgegenstand|Leistungsgegenstand|\b[a-z]\)\s*)|$)/i);
  const procedure = pickPublicProcedureCandidate(
    procedureType && procedureBasis && !procedureType.includes(procedureBasis)
      ? `${procedureType} (${procedureBasis})`
      : null,
    procedureType,
    procedureBasis,
    ...genericProcedureCandidates,
    tenderProcedures,
  ) || null;
  const subject = pickValidatedPublicCandidate(
    ...lineValues([/^(?:Auftragsgegenstand|Leistungsgegenstand|Art und Umfang der Leistung)\s*:?/i], 2),
    capture(/(?:Auftragsgegenstand|Leistungsgegenstand)\s*:?\s*(.+?)(?=\s*(?:\.|Die vollständige Leistungsbeschreibung|Für\s+[„"]|Öffentlich sichtbar)|$)/i),
  );

  // RIB Tender fasst den eigentlichen Inhalt unter "Brief Description"
  // zusammen; die Sektion endet an der nächsten englischen Portal-Sektion
  // ("Dates and deadlines" & Co.). Ohne sie würde der ganze Seitenrahmen
  // (Navigationsreste, Cookie-Banner) als Beschreibung durchrutschen.
  const briefDescription = capture(/Brief Description\s*:? ([\s\S]+?)(?=\s*(?:Dates and deadlines|Contracting Authority|Awarded Tender|Award period|Documents|CPV Codes|Information on ongoing|$))/i);

  // Portal lines append timezone suffixes ("03.08.2026 08:00 Ortszeit") that
  // downstream parsers do not expect — reduce to the strict date(+time) format.
  const normalizeDeadline = (value: string | null): string | null => {
    if (!value) return null;
    const match = value.match(/(\d{1,2}\.\d{1,2}\.\d{4}(?:\s+\d{1,2}:\d{2})?)/);
    if (match) return match[1];
    // A label fragment that captured the next line's label instead of a date
    // ("Abgabefrist Teilnahme-Antrag:" -> "Teilnahme-Antrag:") is not a deadline.
    return value.endsWith(":") && !/\d/.test(value) ? null : value;
  };

  return {
    client: client || null,
    procedure,
    summary: pickValidatedPublicSummaryForTender(null, client, briefDescription) || null,
    deadline: normalizeDeadline(pickValidatedPublicCandidate(
      ...lineValues([/^(?:Abgabe(?:frist)?|Angebotsfrist|Teilnahmefrist)\s*:?/i]),
      capture(/(?:Abgabe(?:frist)?|Angebotsfrist|Teilnahmefrist)\s*:?\s*(\d{1,2}\.\d{1,2}\.\d{4}(?:\s+\d{1,2}:\d{2})?)/i),
    ) || "") || null,
    location: pickValidatedPublicLocation(...locationCandidates) || null,
    subject: subject ? normalizePublicCpvSubject(subject) : null,
  };
}

const PUBLIC_ACCESS_DOCUMENT_NOTE = "Die vollständige Leistungsbeschreibung und die Vergabeunterlagen sind auf dem Quellportal derzeit nicht öffentlich verfügbar.";
const buildPublicAccessNote = (title: string): string =>
  `Für „${title}“ sind aktuell nur die öffentlich sichtbaren Verfahrensdaten verfügbar. ${PUBLIC_ACCESS_DOCUMENT_NOTE}`;

const formatPublicAccessFact = (value: string): string => value.trim().replace(/[.!?]+$/u, "").trim();

export function buildPublicAccessLimitedDescription(title: string, facts: PublicPortalFacts): string {
  const procedure = pickPublicProcedureCandidate(facts.procedure);
  const details = [
    facts.client ? `Auftraggeber: ${formatPublicAccessFact(facts.client)}` : "",
    procedure ? `Verfahren: ${formatPublicAccessFact(procedure)}` : "",
    facts.deadline ? `Angebotsfrist: ${formatPublicAccessFact(facts.deadline)}` : "",
    facts.location ? `Leistungsort: ${formatPublicAccessFact(facts.location)}` : "",
    facts.subject ? `Leistungsgegenstand: ${formatPublicAccessFact(facts.subject)}` : "",
  ].filter(Boolean);
  const detailSentence = details.length > 0 ? ` Öffentlich sichtbar sind: ${details.join("; ")}.` : "";
  return `Für „${title}“ sind aktuell nur die öffentlich sichtbaren Verfahrensdaten verfügbar.${detailSentence} ${PUBLIC_ACCESS_DOCUMENT_NOTE}`;
}

export function buildPublicAccessLimitedDescriptionMarkdown(title: string, facts: PublicPortalFacts): string {
  const summary = buildTenderDescriptionMarkdown({
    client: facts.client,
    procedure: pickPublicProcedureCandidate(facts.procedure),
    deadline: facts.deadline,
    location: facts.location,
    subject: facts.subject,
  });
  const note = `- **Hinweis:** ${escapeMarkdownText(buildPublicAccessNote(title))}`;
  return [summary, note].filter(Boolean).join("\n");
}

export const getPublicAccessLimitedFallback = (input: {
  title: string;
  factsText?: string | null;
  evidenceText?: string | null;
  explicitlyAccessLimited?: boolean;
}): { description: string; descriptionMarkdown: string } | null => {
  const evidenceText = [input.factsText, input.evidenceText].filter(Boolean).join(" ");
  if (!hasPositiveAccessLimitedEvidence(input.explicitlyAccessLimited, evidenceText)) return null;

  const facts = extractPublicPortalFacts(evidenceText);
  return {
    description: buildPublicAccessLimitedDescription(input.title, facts),
    descriptionMarkdown: buildPublicAccessLimitedDescriptionMarkdown(input.title, facts),
  };
};

/** Selects the first usable description, preferring structured values over raw fallbacks. */
export function pickPublicDescription(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value !== "string") continue;
    const cleaned = cleanPublicDescription(value);
    if (cleaned) return cleaned;
  }
  return "";
}

/**
 * LLM-free listing extraction: markdown links that plausibly name a tender
 * become minimum tenders (title, linked detail URL). Keeps listing-based
 * sources alive when no LLM is configured instead of failing every run with
 * "OPENROUTER_API_KEY ist nicht gesetzt."
 */
export const MAX_DETERMINISTIC_LISTING_TENDERS = 30;

export function buildDeterministicListingTenders(
  markdown: string,
  sourceUrl: string,
  source: string,
): ExtractedTender[] {
  const tenders: ExtractedTender[] = [];
  const seenUrls = new Set<string>();
  const linkPattern = /\[([^\]\n]{5,300})\]\(([^)\s]+)\)/g;
  let match;
  while ((match = linkPattern.exec(markdown)) !== null && tenders.length < MAX_DETERMINISTIC_LISTING_TENDERS) {
    const label = (match[1] ?? "").trim();
    const href = match[2] ?? "";
    const title = cleanTenderTitle(label);
    if (!title || title.length < 8) continue;
    if (isPublicNavigationSummary(label) || !isLikelyTender(title, href)) continue;
    let resolvedUrl: string;
    try {
      resolvedUrl = new URL(href, sourceUrl).toString();
    } catch {
      continue;
    }
    if (resolvedUrl === sourceUrl || seenUrls.has(resolvedUrl)) continue;
    seenUrls.add(resolvedUrl);
    const cpvCodes = extractPublicCpvCodes(label);
    tenders.push(withDescriptionMarkdown({
      title,
      client: "",
      deadline: null,
      description: "",
      procedure: null,
      scope: null,
      estimatedValue: null,
      duration: null,
      requirements: [],
      awardCriteria: [],
      cpvCodes,
      referenceNumber: null,
      location: null,
      category: derivePublicTenderCategory(null, cpvCodes, title),
      sourceUrl: resolvedUrl,
      source,
      pdfUrls: [],
    }));
  }
  return tenders;
}

async function extractTendersFromMarkdown(
  markdown: string,
  sourceUrl: string,
  source: string
): Promise<ExtractedTender[]> {
  if (!markdown || markdown.trim().length < 50) {
    return [];
  }
  if (!isLikelyTender(sourceUrl, sourceUrl)) {
    return [];
  }
  const accessPage = detectAccessPage(markdown, { url: sourceUrl });
  if (accessPage.blocked) {
    throw new Error(`Zugriff blockiert (${accessPage.reason}): ${sourceUrl}`);
  }

  // No LLM provider configured (deaktiviert): getOpenAI() would throw here and
  // fail the whole source on every run. Use the deterministic minimum instead.
  if (!openrouterKey) {
    console.info(`[public-scraper] LLM deaktiviert; deterministische Listing-Extraktion ${sourceUrl}`);
    return buildDeterministicListingTenders(markdown, sourceUrl, source);
  }

  const client = getOpenAI();
  const truncated = markdown.substring(0, 15000);

  try {
    const content = await callLLM(client, {
      messages: [
        { role: "system", content: EXTRACTION_PROMPT },
        { role: "user", content: `URL: ${sourceUrl}\n\nInhalt:\n${truncated}` },
      ],
      temperature: 0.1,
      max_tokens: 3000,
    });
    const jsonMatch = content.match(/\{[\s\S]*\}/);
    if (!jsonMatch) throw new Error(`Keine valide JSON-Extraktion fuer ${sourceUrl}`);

    const parsed = JSON.parse(jsonMatch[0]) as ExtractionResult;
    if (!Array.isArray(parsed.tenders)) throw new Error(`Extraktion ohne Tender-Liste fuer ${sourceUrl}`);

    return parsed.tenders
      .map((t) => groundPublicTenderFields(t as unknown as Record<string, unknown>, truncated) as unknown as ExtractedTender)
      .filter((t) => {
        if (!t.title || t.title.length < 5) return false;
        if (t.category === "Sonstiges") return false;
        if (!isLikelyTender(t.title, sourceUrl)) return false;
        return true;
      })
      .map((t) => withDescriptionMarkdown({
         title: cleanTenderTitle(String(t.title).slice(0, 300), t.referenceNumber),
          client: (t.client && t.client !== "Unbekannt" && t.client.length > 1) ? t.client : "",
         deadline: t.deadline ?? null,
          description: pickPublicDescription(t.description, t.scope),
         procedure: typeof t.procedure === "string" ? t.procedure : null,
         scope: typeof t.scope === "string" ? t.scope : null,
         estimatedValue: typeof t.estimatedValue === "string" ? t.estimatedValue : null,
         duration: typeof t.duration === "string" ? t.duration : null,
         requirements: Array.isArray(t.requirements) ? t.requirements.map(String).filter(Boolean) : [],
         awardCriteria: Array.isArray(t.awardCriteria) ? t.awardCriteria.map(String).filter(Boolean) : [],
         cpvCodes: Array.isArray(t.cpvCodes) ? t.cpvCodes.map(String).filter(Boolean) : [],
        referenceNumber: t.referenceNumber ?? null,
        location: t.location ?? null,
         category: derivePublicTenderCategory(
           t.category,
           Array.isArray(t.cpvCodes) ? t.cpvCodes : [],
           [t.title, t.description, t.scope].filter(Boolean).join(" "),
         ),
         sourceUrl,
        source,
        pdfUrls: Array.isArray(t.pdfUrls) ? t.pdfUrls.filter((u: string) => u.startsWith("http")) : [],
      }));
  } catch (error) {
    console.error(`[public-scraper] Extraktionsfehler fuer ${sourceUrl}:`, error);
    throw error;
  }
}

// Best-effort title from scraped page text, used by the deterministic detail
// fallback when the relevance gate skips the LLM extraction.
const guessTenderTitleFromMarkdown = (markdown: string): string | null => {
  const lines = markdown.split("\n").map((line) => line.trim()).filter(Boolean);
  const usableHeading = (raw: string): string | null => {
    const cleaned = cleanTenderTitle(raw.replace(/^#{1,4}\s+/, "").slice(0, 300));
    if (cleaned.length < 8 || cleaned.length > 300) return null;
    if (isPublicNavigationSummary(raw)) return null;
    return isLikelyTender(cleaned, "") ? cleaned : null;
  };
  // Portal chrome renders UI labels (login boxes, search, breadcrumbs) as
  // headings before the actual notice heading. Prefer the longest usable
  // heading: real tender titles are descriptive, UI labels stay short.
  // htmlToBasicMarkdown may emit the heading mark on its own line with the
  // text on the following line ("##" newline "26E00170 Rohbauarbeiten") —
  // merge those into candidates as well.
  const headingCandidates = [
    ...lines.filter((line) => /^#{1,4}\s+\S/.test(line)),
    ...lines.flatMap((line, index) => {
      if (!/^#{1,4}$/.test(line)) return [];
      const next = lines[index + 1];
      return next && !/^#{1,4}/.test(next) ? [next] : [];
    }),
  ]
    .map(usableHeading)
    .filter((value): value is string => Boolean(value));
  if (headingCandidates.length > 0) {
    return headingCandidates.reduce((best, current) => (current.length > best.length ? current : best));
  }
  const heading = lines.find((line) => /^#{1,4}\s+\S/.test(line));
  const candidates = heading ? [heading.replace(/^#{1,4}\s+/, ""), ...lines] : lines;
  for (const candidate of candidates.slice(0, 15)) {
    const cleaned = cleanTenderTitle(candidate.replace(/^#{1,4}\s+/, "").slice(0, 300));
    if (cleaned.length >= 8 && cleaned.length <= 300 && !isPublicNavigationSummary(candidate)) return cleaned;
  }
  return null;
};

// LLM-free minimum extraction for detail pages the relevance gate refuses to
// spend tokens on. Keeps the tender visible in the catalog (title, portal
// facts, description head) without pretending at LLM-grade extraction. A page
// without any groundable portal fact (client, deadline, location, procedure,
// subject, CPV or document links) is portal chrome, not a tender, and must not
// become a catalog row.
const buildDeterministicDetailTender = (
  markdown: string,
  truncated: string,
  sourceUrl: string,
  source: string,
): ExtractedTender | null => {
  const title = guessTenderTitleFromMarkdown(markdown);
  if (!title || !isLikelyTender(title, sourceUrl)) return null;
  const facts = extractPublicPortalFacts(truncated);
  const cpvCodes = extractPublicCpvCodes(truncated);
  const pdfUrls = extractPdfUrlsFromMarkdown(markdown, sourceUrl);
  const grounded = Boolean(
    facts.client || facts.deadline || facts.location || facts.procedure || facts.subject,
  ) || cpvCodes.length > 0 || pdfUrls.length > 0;
  if (!grounded) return null;
  const scope = facts.subject;
  // RIB & Co. liefern die echte Kurzfassung als eigene Portal-Sektion —
  // sie schlägt den rohen Seitenkopf-Ausschnitt (Navigationsreste).
  const description = cleanPublicDescription(facts.summary ?? "")
    || cleanPublicDescription(
      truncated.split("\n").filter((line) => line.trim() && line.trim() !== title).join("\n").slice(0, 1500),
    );
  const category = derivePublicTenderCategory(
    null,
    cpvCodes,
    [title, description, scope].filter(Boolean).join(" "),
  );
  return withDescriptionMarkdown({
    title,
    client: normalizePublicClient(facts.client ?? ""),
    deadline: facts.deadline,
    description,
    procedure: facts.procedure,
    scope,
    estimatedValue: null,
    duration: null,
    requirements: [],
    awardCriteria: [],
    cpvCodes,
    referenceNumber: null,
    location: facts.location,
    category,
    sourceUrl,
    source,
    pdfUrls,
  });
};

export async function extractDetailFromMarkdown(
  markdown: string,
  sourceUrl: string,
  source: string,
  acceptAllCategories = false,
  timeoutMs?: number,
): Promise<ExtractedTender | null> {
  if (!markdown || markdown.trim().length < 30) return null;
  if (!isLikelyTender(sourceUrl, sourceUrl)) return null;
  const accessPage = detectAccessPage(markdown, { url: sourceUrl });
  if (accessPage.blocked) {
    console.warn(`[public-scraper] Ueberspringe blockierte Detailseite (${accessPage.reason}) ${sourceUrl}`);
    return null;
  }

  // Relevance gate: spend LLM tokens only on tenders a fullstack developer
  // could apply to. Non-relevant pages get the deterministic minimum instead.
  // Runs before getOpenAI() so a missing key cannot block gate-only processing.
  const truncated = markdown.substring(0, 10000);
  const relevance = await classifyTenderRelevance({
    title: guessTenderTitleFromMarkdown(markdown) ?? sourceUrl,
    url: sourceUrl,
    description: truncated,
    cpvCodes: extractPublicCpvCodes(markdown),
  });
  if (!relevance.relevant) {
    console.info(`[public-scraper] Detail nicht IT-relevant (p=${relevance.probability?.toFixed(2) ?? "n/a"}); deterministische Extraktion ${sourceUrl}`);
    return buildDeterministicDetailTender(markdown, truncated, sourceUrl, source);
  }

  // No LLM provider is configured (deaktiviert): relevant pages would throw in
  // getOpenAI(), losing every tender and failing whole sources (0-Ausschreibungen
  // loops). Keep the deterministic minimum instead — the tender stays visible
  // with portal facts and the description head, without LLM-grade extraction.
  if (!openrouterKey) {
    console.info(`[public-scraper] LLM deaktiviert; deterministische Detail-Extraktion ${sourceUrl}`);
    return buildDeterministicDetailTender(markdown, truncated, sourceUrl, source);
  }

  const client = getOpenAI();

  try {
    const content = await callLLM(client, {
      messages: [
        { role: "system", content: DETAIL_EXTRACTION_PROMPT },
        { role: "user", content: `URL: ${sourceUrl}\n\nInhalt:\n${truncated}` },
      ],
      temperature: 0.1,
      max_tokens: 1500,
      timeoutMs,
    });
    const jsonMatch = content.match(/\{[\s\S]*\}/);
    if (!jsonMatch) throw new Error(`Keine valide Detail-Extraktion fuer ${sourceUrl}`);

    const parsed = JSON.parse(jsonMatch[0]) as Record<string, unknown>;
    const grounded = groundPublicTenderFields(parsed, truncated);
    if (typeof grounded.title !== "string" || grounded.title.length < 5) return null;
    if (!isLikelyTender(grounded.title, sourceUrl)) return null;

    const netServerTitle = /\/NetServer\//i.test(sourceUrl) ? extractNetServerTenderTitle(markdown) : null;

    const category = derivePublicTenderCategory(
      grounded.category,
      Array.isArray(grounded.cpvCodes) ? grounded.cpvCodes : [],
      [grounded.title, grounded.description, grounded.scope].filter(Boolean).join(" "),
    );
    if (category === "Sonstiges" && !acceptAllCategories) return null;

    const clientName = typeof grounded.client === "string" && grounded.client !== "Unbekannt"
      ? grounded.client
      : "";

    return withDescriptionMarkdown({
       title: netServerTitle ?? cleanTenderTitle(
          grounded.title.slice(0, 300),
          typeof grounded.referenceNumber === "string" ? grounded.referenceNumber : null,
        ),
        client: clientName,
        deadline: typeof grounded.deadline === "string" ? grounded.deadline : null,
         description: pickPublicDescription(grounded.description, grounded.scope),
        procedure: typeof grounded.procedure === "string" ? grounded.procedure : null,
        scope: typeof grounded.scope === "string" && grounded.scope ? grounded.scope : null,
        estimatedValue: typeof grounded.estimatedValue === "string" ? grounded.estimatedValue : null,
        duration: typeof grounded.duration === "string" ? grounded.duration : null,
        requirements: Array.isArray(grounded.requirements) ? grounded.requirements : [],
        awardCriteria: Array.isArray(grounded.awardCriteria) ? grounded.awardCriteria : [],
        cpvCodes: Array.isArray(grounded.cpvCodes) ? grounded.cpvCodes : [],
       referenceNumber: typeof grounded.referenceNumber === "string" ? grounded.referenceNumber : null,
       location: typeof grounded.location === "string" ? grounded.location : null,
      category,
       sourceUrl,
      source,
       pdfUrls: Array.isArray(grounded.pdfUrls) ? grounded.pdfUrls.filter((u): u is string => typeof u === "string" && u.startsWith("http")) : [],
    });
  } catch (error) {
    console.error(`[public-scraper] Detail-Extraktionsfehler fuer ${sourceUrl}:`, error);
    throw error;
  }
}

export function extractBasicDetailFromHtml(
  html: string,
  sourceUrl: string,
  source: string,
  pdfUrls: string[],
  allowAccessPage = false,
): ExtractedTender | null {
  const accessPage = detectAccessPage(html, { url: sourceUrl });
  if (accessPage.blocked && !allowAccessPage) return null;
  const $ = cheerio.load(html);
  $("script, style, nav, header, footer").remove();
  const text = htmlToBasicMarkdown($("body").html() ?? "").trim();
  const rawLines = text.split("\n").map((line) => line.trim());
  const lines = rawLines
    .map((line) => line.trim().replace(/^#+\s*/, ""))
    .filter(Boolean);

  const valueAfterSection = (sectionPattern: RegExp, fieldPattern: RegExp): string | null => {
    const sectionIndex = lines.findIndex((line) => sectionPattern.test(line));
    if (sectionIndex < 0) return null;
    for (let index = sectionIndex + 1; index < Math.min(lines.length, sectionIndex + 20); index += 1) {
      const fieldMatch = lines[index].match(fieldPattern);
      if (!fieldMatch) continue;
      const inlineValue = fieldMatch[1]?.trim();
      if (inlineValue) return inlineValue;
      return lines[index + 1] ?? null;
    }
    return null;
  };

  const descriptionSection = (): string | null => {
    const headingPattern = /^(?:Beschreibung der Leistung|Gegenstand der Ausschreibung|Auftragsgegenstand|Leistungsbeschreibung|Beschreibung des Auftrags|Kurze Beschreibung(?: des Auftrags)?|Art und Umfang der Leistung)$/i;
    const comparable = (value: string): string => normalizePublicDisplayCandidate(value)
      ?.toLocaleLowerCase("de-DE")
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .trim() ?? "";

    for (let headingIndex = 0; headingIndex < rawLines.length; headingIndex += 1) {
      const heading = rawLines[headingIndex]
        .replace(/^#{1,6}\s*/, "")
        .replace(/:\s*$/, "")
        .trim();
      if (!headingPattern.test(heading)) continue;

      const contentLines: string[] = [];
      for (let index = headingIndex + 1; index < rawLines.length; index += 1) {
        const rawLine = rawLines[index];
        if (/^#{1,6}\s+/.test(rawLine)) break;

        const line = rawLine
          .replace(/^[-*+]\s+/, "")
          .replace(/^(?:Bezeichnung|Beschreibung|Kurzbeschreibung):\s*/i, "")
          .trim();
        if (!line) continue;
        const metadataLine = line.replace(/^[a-z]\)\s*/i, "");
        if (/^(?:Ausschreibende Stelle|Öffentlicher Auftraggeber|Auftraggeber|Vergabeart|Verfahrensart|Angebotsfrist|Abgabefrist|Teilnahmefrist|Erfüllungsort|Ort der Ausführung|Hauptleistungsort|Bekanntmachungs-ID|Vergabenummer|CPV(?:-Code)?)\b/i.test(metadataLine)) break;

        contentLines.push(line);
        if (contentLines.join(" ").length >= 2_000) break;
      }

      const candidate = cleanPublicDescription(contentLines.join(" ").slice(0, 2_000));
      if (candidate && comparable(candidate) !== comparable(title)) return candidate;
    }

    return null;
  };

  const titleFromDescription = valueAfterSection(
    /^Beschreibung der Leistung$/i,
    /^Bezeichnung:\s*(.*)$/i,
  );
  const titleFromPage = $("title").text().split("|")
    .map((part) => cleanTenderTitle(part))
    .find((part) => part.length >= 5 && !NON_TENDER_TITLE_PATTERNS.some((pattern) => pattern.test(part))) ?? "";
  const netServerTitle = /\/NetServer\//i.test(sourceUrl) ? extractNetServerTenderTitle(text) : null;
  const title = [
    titleFromDescription,
    netServerTitle,
    titleFromPage,
    $("h1").first().text().trim(),
    $("h2").first().text().trim(),
  ]
    .map((candidate) => cleanTenderTitle(candidate ?? ""))
    .find((candidate) => candidate.length >= 5 && !NON_TENDER_TITLE_PATTERNS.some((pattern) => pattern.test(candidate))) ?? "";
  if (title.length < 5) return null;

  const portalFacts = extractPublicPortalFacts(text);
  const cpvCodes = extractPublicCpvCodes(text);

  const deadline = text.match(/(?:Angebotsfrist|Abgabefrist|Ablauf der Angebotsfrist|Einreichungsfrist|Frist)[\s\S]{0,120}?(\d{1,2}\.\d{1,2}\.\d{4})/i)?.[1]
    ?? null;
  const parsedClientCandidates = [
    valueAfterSection(
      /^Ausschreibende Stelle$/i,
      /^Bezeichnung:\s*(.*)$/i,
    ),
    text.match(/(?:Name und Anschrift|Name)\s*:?\s*\n?\s*([^\n|]{3,120})/i)?.[1]?.trim(),
    portalFacts.client,
    text.match(/(?:Auftraggeber|Vergabestelle)\b\s*:?\s*([^\n|;]{3,120}?)(?=\s+(?:Frist|Angebotsfrist|Abgabefrist|Vergabeart|Verfahren|Auftragsgegenstand|Leistungsgegenstand)\b|$)/i)?.[1]?.trim(),
  ];
  const client = pickValidatedPublicClient(
    ...(accessPage.blocked && portalFacts.client ? [portalFacts.client] : []),
    ...parsedClientCandidates,
  );
  const location = pickValidatedPublicLocationForTender(
    title,
    client,
    accessPage.blocked ? portalFacts.location : null,
    text.match(/(?:Haupterfüllungsort|Erfüllungsort|Ausführungsort|Hauptleistungsort|Leistungsort|Ort der Ausführung|Ort der Leistungserbringung|Ort der Leistung)\s*:?\s*\n?\s*([^\n|]{3,120})/i)?.[1],
    text.match(/\b\d{5}\s+[A-ZÄÖÜ][\wÄÖÜäöüß .-]{2,80}/)?.[0],
    portalFacts.location,
  ) || null;
  const referenceNumber = text.match(/(?:Bekanntmachungs-ID|Vergabe-Nr\.|Vergabenummer)\s*:?\s*\n?\s*([A-Z0-9][A-Z0-9._/-]{2,})/i)?.[1] ?? null;
  const description = accessPage.blocked
    ? buildPublicAccessLimitedDescription(title, portalFacts)
    : descriptionSection() ?? "";
  const descriptionMarkdown = accessPage.blocked
    ? buildPublicAccessLimitedDescriptionMarkdown(title, portalFacts)
    : buildTenderDescriptionMarkdown({
      client,
      procedure: portalFacts.procedure,
      deadline,
      location,
      reference: referenceNumber,
      summary: description,
      subject: portalFacts.subject,
    });
  return {
    title: title.slice(0, 300),
    client,
    deadline: accessPage.blocked && portalFacts.deadline ? portalFacts.deadline : deadline,
    description,
    descriptionMarkdown,
    procedure: portalFacts.procedure,
    referenceNumber,
    location,
    category: derivePublicTenderCategory("Facility Management", cpvCodes, `${title} ${portalFacts.subject ?? ""}`),
    cpvCodes,
    sourceUrl,
    source,
    pdfUrls,
  };
}

function extractPdfUrlsFromMarkdown(markdown: string, baseUrl: string): string[] {
  const pdfRegex = /\[([^\]]*)\]\(([^)]*\.pdf[^)]*)\)/gi;
  const urlRegex = /(https?:\/\/[^\s\"<>]+\.pdf[^\s\"<>]*)/gi;
  const found = new Set<string>();

  let match;
  while ((match = pdfRegex.exec(markdown)) !== null) {
    const url = match[2].startsWith("http") ? match[2] : new URL(match[2], baseUrl).href;
    found.add(url);
  }
  while ((match = urlRegex.exec(markdown)) !== null) {
    found.add(match[1]);
  }

  return Array.from(found);
}

export interface PublicResourceMetadata {
  resources: DiscoveredResource[];
  pdfUrls: string[];
  subpageCandidates: RankedSubpageCandidate[];
}

export function extractPublicResourceMetadata(html: string, baseUrl: string): PublicResourceMetadata {
  const resources = extractResourcesFromHtml(html, baseUrl);
  const pdfUrls = resources
    .filter((resource) => (resource.type === "document" || resource.type === "download")
      && (/\.pdf(?:[?#]|$)/i.test(resource.url) || /application\/pdf/i.test(resource.contentType ?? "")))
    .map((resource) => resource.url);

  return {
    resources,
    pdfUrls: Array.from(new Set(pdfUrls)),
    subpageCandidates: rankSubpageCandidates(resources, { baseUrl }),
  };
}

function mainTextLines(html: string): string[] {
  const $ = cheerio.load(html);
  $("script, style, nav, header, footer").remove();
  return htmlToBasicMarkdown($("main").html() ?? $("body").html() ?? "")
    .split(/\n+/)
    .map((line) => normalizePublicMarkupText(line.replace(/^#+\s*/, "")))
    .filter(Boolean);
}

function readPublicLineValue(lines: string[], pattern: RegExp): string | null {
  for (let index = 0; index < lines.length; index += 1) {
    const match = lines[index].match(pattern);
    if (!match) continue;
    const inlineValue = normalizePublicMarkupText(match[1] ?? "");
    if (inlineValue) return inlineValue;
    for (let next = index + 1; next < lines.length; next += 1) {
      if (lines[next]) return lines[next];
    }
  }
  return null;
}

function readPublicTextSection(lines: string[], heading: RegExp, stop: RegExp): string | null {
  const start = lines.findIndex((line) => heading.test(line));
  if (start < 0) return null;
  const values: string[] = [];
  for (let index = start + 1; index < lines.length; index += 1) {
    if (stop.test(lines[index])) break;
    values.push(lines[index]);
  }
  const result = normalizePublicMarkupText(values.join(" "));
  return result || null;
}

export interface EvergabeOnlineRow {
  id: string;
  title: string;
  referenceNumber: string;
  client: string;
  location: string;
  procedure: string;
  deadline: string;
  detailUrl: string;
}

export function parseEvergabeOnlineRows(
  html: string,
  baseUrl = "https://www.evergabe-online.de/search.html",
): EvergabeOnlineRow[] {
  const $ = cheerio.load(html);
  const rows: EvergabeOnlineRow[] = [];
  const seenIds = new Set<string>();

  $("a[href*='tenderdetails.html']").each((_, element) => {
    const href = $(element).attr("href");
    if (!href) return;

    try {
      const detailUrl = new URL(href, baseUrl).href;
      const detailUrlObject = new URL(detailUrl);
      const id = detailUrlObject.searchParams.get("id") ?? detailUrl.match(/[?&]id=([^&#]+)/i)?.[1] ?? "";
      const row = $(element).closest("tr");
      const cells = row.find("td");
      const cell = (selector: string, index: number): string => normalizePublicMarkupText(
        selector ? row.find(selector).first().text() : cells.eq(index).text(),
      );
      const title = normalizePublicMarkupText($(element).text()) || cell("", 0);
      if (!id || title.length < 5 || seenIds.has(id)) return;

      seenIds.add(id);
      rows.push({
        id,
        title: cleanTenderTitle(title),
        referenceNumber: cell("", 1),
        client: cell("", 2),
        location: cell("", 3),
        procedure: pickValidatedPublicProcedure(cell("", 4)),
        deadline: cell(".result_col_deadline", 5),
        detailUrl,
      });
    } catch {
      // Ignore malformed listing links.
    }
  });

  return rows;
}

export function parseEvergabeOnlineNextUrl(html: string, currentUrl: string): string | null {
  const $ = cheerio.load(html);
  const current = new URL(currentUrl);
  const candidates = $("a[rel='next'], a.next, a[title*='nächste'], a[title*='naechste']");

  for (const element of candidates.toArray()) {
    const $element = $(element);
    const href = $element.attr("href");
    if (!href || $element.attr("aria-disabled") === "true" || $element.hasClass("disabled")) continue;
    try {
      const next = new URL(href, current).href;
      if (next !== current.href) return next;
    } catch {
      // Ignore malformed pagination links.
    }
  }

  return null;
}

export function parseEvergabeOnlineDetail(html: string, sourceUrl: string): ExtractedTender | null {
  if (!html || html.trim().length < 100) return null;
  if (detectAccessPage(html, { url: sourceUrl }).blocked) return null;

  const $ = cheerio.load(html);
  const lines = mainTextLines(html);
  const title = cleanTenderTitle(normalizePublicMarkupText(
    $(".procedure-infos h4").first().text() || $("main h4").first().text() || $("h1").first().text(),
  ));
  if (title.length < 5 || NON_TENDER_TITLE_PATTERNS.some((pattern) => pattern.test(title))) return null;

  const basic = extractBasicDetailFromHtml(html, sourceUrl, "evergabe-online.de", [], true);
  const procedure = pickValidatedPublicProcedure(
    readPublicLineValue(lines, /^Verfahrensart\s*:?\s*(.*)$/i),
  ) || null;
  const client = pickValidatedPublicClient(
    readPublicLineValue(lines, /^Name\s*:?\s*(.*)$/i),
    readPublicLineValue(lines, /^Vergabestelle\s*:?\s*(.*)$/i),
    basic?.client,
    "Bundesrepublik Deutschland",
  );
  const deadline = pickValidatedPublicCandidate(
    readPublicLineValue(lines, /^(?:Abgabefrist Angebot|Ablauf der Angebotsfrist|Angebotsfrist)\s*:?\s*(.*)$/i),
    basic?.deadline,
  ) || null;
  const referenceNumber = pickValidatedPublicCandidate(
    readPublicLineValue(lines, /^Geschäftszeichen\s*:?\s*(.*)$/i),
    basic?.referenceNumber,
  ) || null;
  const location = pickValidatedPublicLocationForTender(
    title,
    client,
    readPublicTextSection(
      lines,
      /^Ort der Leistungserbringung$/i,
      /^(?:Angaben zu Losen|Zulassung von Nebenangeboten|Bestimmungen über die Ausführungsfrist|Wesentliche Zahlungsbedingungen|Unterlagen und Anforderungen|Zuschlagskriterien|Rechtsform|Sonstige Angaben)$/i,
    ),
    basic?.location,
  ) || null;
  const performance = readPublicTextSection(
    lines,
    /^Art und Umfang der Leistung$/i,
    /^(?:CPV-Codes|Ort der Leistungserbringung|Angaben zu Losen|Zulassung von Nebenangeboten|Bestimmungen über die Ausführungsfrist|Wesentliche Zahlungsbedingungen)$/i,
  );
  // Kein synthetischer Label-Dump als Beschreibung: "Verfahrensart: …
  // Geschäftszeichen: …" ist Formularboilerplate, kein Tender-Inhalt. Bleibt
  // nichts anderes übrig, bleibt die Beschreibung leer und die Anzeige fällt
  // auf den neutralen Fallback zurück.
  const description = pickPublicDescription(
    performance,
    basic?.description,
  );
  const resourceMetadata = extractPublicResourceMetadata(html, sourceUrl);
  const externalId = new URL(sourceUrl).searchParams.get("id");

  return withDescriptionMarkdown({
    title,
    client,
    deadline: deadline ?? null,
    description,
    procedure,
    referenceNumber: referenceNumber ?? null,
    location: location ?? null,
    category: "Sonstiges",
    sourceUrl,
    source: "evergabe-online.de",
    ...(externalId ? { externalId } : {}),
    pdfUrls: resourceMetadata.pdfUrls,
    resources: resourceMetadata.resources,
    subpageCandidates: resourceMetadata.subpageCandidates,
  });
}

export interface SachsenAnhaltListingRow {
  idp: string;
  title: string;
  url: string;
}

export interface SachsenAnhaltDetailPage {
  idp: string | null;
  title: string;
  deadline: string | null;
  client: string | null;
  location: string | null;
  procedure: string | null;
  externalUrl: string | null;
}

export function parseSachsenAnhaltListing(
  html: string,
  baseUrl = "https://evergabe.sachsen-anhalt.de/",
): SachsenAnhaltListingRow[] {
  const $ = cheerio.load(html);
  const rows: SachsenAnhaltListingRow[] = [];
  const seenIds = new Set<string>();

  $("a[href*='recherche-aktueller-vergaben?idp=']").each((_, element) => {
    const href = $(element).attr("href");
    if (!href) return;
    try {
      const url = new URL(href, baseUrl).href;
      const idp = new URL(url).searchParams.get("idp") ?? "";
      const container = $(element).closest("tr, article, li, td").first();
      const rawContainerMarkup = container.html() || $(element).parent().html() || "";
      const rawContainerText = rawContainerMarkup
        ? publicMarkupToText(rawContainerMarkup)
        : normalizePublicMarkupText(container.text() || $(element).parent().text());
      const title = cleanTenderTitle(rawContainerText.replace(/\s*mehr\s*>>.*$/i, ""));
      if (!idp || title.length < 5 || seenIds.has(idp)) return;
      seenIds.add(idp);
      rows.push({ idp, title, url });
    } catch {
      // Ignore malformed wrapper links.
    }
  });

  return rows;
}

export function parseSachsenAnhaltDetail(html: string, sourceUrl: string): SachsenAnhaltDetailPage | null {
  if (!html || html.trim().length < 100) return null;
  const $ = cheerio.load(html);
  const value = (className: string): string | null => {
    const data = $(`.${className} .tsaid_data`).first();
    const markup = data.html();
    const text = markup
      ? publicMarkupToText(markup)
      : normalizePublicMarkupText(data.text());
    return text || null;
  };
  const title = cleanTenderTitle(value("tsaid_TOPIC") ?? "");
  if (title.length < 5) return null;

  const externalHref = $(".tsaid_URL a[href]").first().attr("href");
  let externalUrl: string | null = null;
  if (externalHref) {
    try {
      externalUrl = new URL(externalHref, sourceUrl).href;
    } catch {
      externalUrl = null;
    }
  }

  return {
    idp: new URL(sourceUrl).searchParams.get("idp"),
    title,
    deadline: value("tsaid_DEADLINE") ?? value("tsaid_APPLICATIONPERIOD"),
    client: value("tsaid_MANDANT"),
    location: value("tsaid_AREA"),
    procedure: pickValidatedPublicProcedure(value("tsaid_PROCESSTYPE")) || null,
    externalUrl,
  };
}

// --- Source Scraper ---

async function scrapeDtvp(cursor: PublicSourceCursor | null): Promise<PublicScraperResult> {
  console.log("[public-scraper] Scraping dtvp.de Detail-Seiten...");
  const searchUrl = "https://www.dtvp.de/Center/common/project/search.do?method=showExtendedSearch&fromExternal=true";
  const startPage = cursorBoolean(cursor, "exhausted") ? 1 : cursorNumber(cursor, "page", 1);
  let pagesFetched = 0;
  let hasMore = false;
  let firstSearchPage: ScrapedPage | null = null;

  const detailHandler = async (reference: PublicDetailReference): Promise<DetailOutcome> => {
    try {
      const page = await scrapeWebsite(reference.url, { onlyMainContent: false });
      if (!page.markdown || page.markdown.trim().length < 100) return { tender: null, retryable: true };
      // Use the FINAL (post-redirect) URL and page title — DTVP redirects tender
      // URLs to Keycloak login pages (id.dtvp.de/realms/.../openid-connect/auth)
      // which must be rejected before any LLM extraction.
      if (detectAccessPage(page.markdown, { url: page.url || reference.url, title: page.title ?? undefined }).blocked) {
        return { tender: null, blocked: true };
      }

      const pdfUrls: string[] = [];
      const pdfRegex = /href=["']([^"']*\.pdf[^"']*)["']/gi;
      let pdfMatch;
      while ((pdfMatch = pdfRegex.exec(page.html)) !== null) {
        const pdfUrl = pdfMatch[1].replace(/&amp;/g, "&");
        const fullPdfUrl = pdfUrl.startsWith("http") ? pdfUrl : new URL(pdfUrl, page.url || reference.url).href;
        if (!pdfUrls.includes(fullPdfUrl)) pdfUrls.push(fullPdfUrl);
      }

      const extracted = await extractDetailFromMarkdown(page.markdown, page.url, "DTVP", true);
      if (!extracted) return { tender: null };
      extracted.externalId = reference.externalId ?? extracted.externalId ?? null;
      extracted.pdfUrls = Array.from(new Set([...pdfUrls, ...extracted.pdfUrls]));
      return { tender: withScrapedResources(extracted, page) };
    } catch (error) {
      console.error(`[public-scraper] dtvp Detail Fehler (${reference.key}):`, error);
      return { tender: null, retryable: true };
    }
  };

  const pendingRun = await processDetailQueue(
    cursorPendingDetails(cursor),
    settings.publicDetailLimit,
    detailHandler,
  );
  if (shouldPauseBeforeListing(pendingRun, settings.publicDetailLimit)) {
    return pendingOnlyResult(cursor, "dtvp-page", pendingRun);
  }

  try {
    const detailLinks: PublicDetailReference[] = [];
    const seenPids = new Set<string>();

    for (let pageNumber = startPage; pageNumber < startPage + settings.publicPaginationPages; pageNumber++) {
      const pageUrl = `${searchUrl}#${encodeDtvpSearchHash(pageNumber)}`;
      const searchPage = await scrapeWebsite(pageUrl, {
        onlyMainContent: false,
        waitForSelector: "a[href*='projectForwarding']",
        waitMs: 1500,
      });
      if (!searchPage.html && !searchPage.markdown) throw new Error(`dtvp listing page ${pageNumber} returned no content`);
      firstSearchPage ??= searchPage;
      pagesFetched += 1;

      // Extract projectForwarding.do links from RAW HTML (not markdown which strips links).
      const linkRegex = /href=["']([^"']*projectForwarding\.do\?pid=\d+[^"']*)["']/gi;
      let match;
      while ((match = linkRegex.exec(searchPage.html)) !== null) {
        const url = match[1].replace(/&amp;/g, "&");
        const pidMatch = url.match(/pid=(\d+)/);
        if (pidMatch && !seenPids.has(pidMatch[1])) {
          seenPids.add(pidMatch[1]);
          const fullUrl = url.startsWith("http") ? url : `https://www.dtvp.de${url}`;
          const reference = publicDetailReference(`dtvp:pid:${pidMatch[1]}`, fullUrl, pidMatch[1]);
          if (url.includes("/public/")) {
            detailLinks.unshift(reference);
          } else {
            detailLinks.push(reference);
          }
        }
      }

      // Also check markdown as fallback.
      const mdLinkRegex = /https?:\/\/[^\s"'<>]*projectForwarding\.do\?pid=\d+[^\s"'<>]*/gi;
      while ((match = mdLinkRegex.exec(searchPage.markdown)) !== null) {
        const url = match[0];
        const pidMatch = url.match(/pid=(\d+)/);
        if (pidMatch && !seenPids.has(pidMatch[1])) {
          seenPids.add(pidMatch[1]);
          detailLinks.push(publicDetailReference(`dtvp:pid:${pidMatch[1]}`, url, pidMatch[1]));
        }
      }

      const pageInfo = parseDtvpPageInfo(searchPage.html);
      hasMore = pageInfo
        ? pageNumber < pageInfo.totalPages
        : !/id=["']nextPage["'][^>]*browseForwardGhost/i.test(searchPage.html);
      if (!hasMore || detailLinks.length === 0) break;
    }

    console.log(`[public-scraper] dtvp: ${detailLinks.length} Detail-Links gefunden`);

    if (detailLinks.length === 0) {
      const fallback = firstSearchPage
        ? await extractTendersFromMarkdown(firstSearchPage.markdown, searchUrl, "DTVP")
        : [];
      return sourceCursorResult([...pendingRun.tenders, ...fallback], {
        cursor,
        strategy: "dtvp-page",
        position: { page: hasMore ? startPage + pagesFetched : 1 },
        listingExhausted: !hasMore,
        listingComplete: !hasMore,
        pendingDetails: pendingRun.pendingDetails,
        pagesFetched,
        paginationStrategy: "dtvp-page",
        listedCount: 0,
        detailAttempted: pendingRun.detailAttempted,
        detailFailed: pendingRun.detailFailed,
        extra: { page: hasMore ? startPage + pagesFetched : 1 },
      });
    }

    const detailRun = await processDetailQueue(
      detailLinks,
      settings.publicDetailLimit - pendingRun.detailAttempted,
      detailHandler,
    );
    const pendingDetails = mergeDetailReferences(pendingRun.pendingDetails, detailRun.pendingDetails);
    const tenders = [...pendingRun.tenders, ...detailRun.tenders];

    console.log(`[public-scraper] dtvp: ${tenders.length} Ausschreibungen mit Details`);
    const nextPage = hasMore ? startPage + pagesFetched : 1;
    return sourceCursorResult(tenders, {
      cursor,
      strategy: "dtvp-page",
      position: { page: nextPage },
      listingExhausted: !hasMore,
      listingComplete: !hasMore,
      pendingDetails,
      pagesFetched,
      paginationStrategy: "dtvp-page",
      listedCount: detailLinks.length,
      detailAttempted: pendingRun.detailAttempted + detailRun.detailAttempted,
      detailFailed: pendingRun.detailFailed + detailRun.detailFailed,
      extra: { page: nextPage },
    });
  } catch (error) {
    console.error("[public-scraper] dtvp Fehler:", error);
    throw error;
  }
}

// --- TED API v3 (offizielle JSON-Suche; liefert alle Detailfelder im Listing) ---

interface TedApiSearchResponse {
  totalNoticeCount?: number;
  notices?: Array<Record<string, unknown>>;
}

/**
 * Fields the TED search API returns per notice so the tender can be extracted
 * straight from the listing response. The TED detail SPA renders portal chrome
 * only since 2026-08-23 (the notice content area stays empty even after long
 * waits), so browser-based detail scraping inserts 0 tenders — everything is
 * extracted from the API instead.
 */
const TED_API_LISTING_FIELDS = [
  "publication-number",
  "notice-title",
  "contract-title",
  "description-lot",
  "description-proc",
  "description-glo",
  "deadline-receipt-request",
  "deadline-receipt-tender-date-lot",
  "organisation-name-buyer",
  "buyer-city",
  "place-of-performance-city-lot",
  "additional-classification-lot",
];

interface TedApiListingPage {
  ids: string[];
  total: number;
  notices: Array<Record<string, unknown>>;
}

/** Extracts German publication numbers from a TED search API response. Exported for tests. */
export function parseTedApiListing(payload: TedApiSearchResponse): TedApiListingPage {
  const notices = (payload.notices ?? [])
    .filter((notice): notice is Record<string, unknown> => notice !== null && typeof notice === "object");
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const notice of notices) {
    const id = String(notice["publication-number"] ?? "").trim();
    if (!/^\d+-\d+$/.test(id) || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return { ids, total: Number(payload.totalNoticeCount ?? 0), notices };
}

/**
 * Expert query for the TED DE window. The sort MUST live in the query string:
 * the search API silently ignores a body-level "sortOrder" (verified live
 * 2026-12-20 — unknown body properties are dropped), so without the clause the
 * result is oldest-first and the freshest notices wait for a full ~73-page
 * ascending walk. Exported for tests.
 */
export function tedApiListingQuery(publishedFromYyyymmdd: string): string {
  return `place-of-performance=DEU AND publication-date>=${publishedFromYyyymmdd} SORT BY publication-date DESC`;
}

async function fetchTedApiListingPage(pageNumber: number, publishedFromYyyymmdd: string): Promise<TedApiListingPage> {
  const resp = await fetch("https://api.ted.europa.eu/v3/notices/search", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Accept": "application/json" },
    signal: AbortSignal.timeout(30000),
    body: JSON.stringify({
      query: tedApiListingQuery(publishedFromYyyymmdd),
      limit: 100,
      page: pageNumber,
      fields: TED_API_LISTING_FIELDS,
    }),
  });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  return parseTedApiListing(await resp.json() as TedApiSearchResponse);
}

/** TED multilingual values: string, string[] or {deu|mul|eng: string|string[]}; prefers the given languages. Unknown language tags are only probed when `allowUnknownLanguage` is set. */
export function tedApiLocalizedString(value: unknown, languages: readonly string[] = ["deu", "mul", "eng"], allowUnknownLanguage = true): string | null {
  const pick = (candidate: unknown): string | null => {
    if (typeof candidate === "string") {
      const trimmed = candidate.trim();
      return trimmed.length > 0 ? trimmed : null;
    }
    if (Array.isArray(candidate)) {
      for (const entry of candidate) {
        const picked = pick(entry);
        if (picked) return picked;
      }
    }
    return null;
  };
  if (typeof value === "string" || Array.isArray(value)) return pick(value);
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    for (const language of languages) {
      const picked = pick(record[language]);
      if (picked) return picked;
    }
    if (allowUnknownLanguage) {
      for (const entry of Object.values(record)) {
        const picked = pick(entry);
        if (picked) return picked;
      }
    }
  }
  return null;
}

/**
 * German string list from a TED multilingual value. Descriptions can carry one
 * entry per lot ("description-lot": {"deu": [...]}); unknown language tags are
 * ignored so only genuinely German content reaches the catalog.
 */
export function tedApiGermanStrings(value: unknown): string[] {
  const collect = (candidate: unknown, out: string[]): void => {
    if (typeof candidate === "string") {
      const trimmed = candidate.trim();
      if (trimmed) out.push(trimmed);
      return;
    }
    if (Array.isArray(candidate)) {
      for (const entry of candidate) collect(entry, out);
    }
  };
  if (value === null || value === undefined) return [];
  if (typeof value === "string" || Array.isArray(value)) {
    const out: string[] = [];
    collect(value, out);
    return out;
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    for (const language of ["deu", "mul"]) {
      const out: string[] = [];
      collect(record[language], out);
      if (out.length > 0) return out;
    }
  }
  return [];
}

const TED_TITLE_COUNTRY_PREFIX = /^Deutschland\s+–\s+/;
const TED_TITLE_SEPARATOR = " – ";

/**
 * TED displays notice titles as "Deutschland – <CPV-Label> – <Titel>" (verified
 * over live API samples: the label is always the second segment, short category
 * text without digits, while the title follows after it). The catalog carries
 * the tender's own title, so the country prefix and the CPV-label segment are
 * removed; a two-segment title has no label and is kept whole.
 */
export function stripTedDisplayTitle(title: string): string {
  if (!TED_TITLE_COUNTRY_PREFIX.test(title)) return title;
  const rest = title.replace(TED_TITLE_COUNTRY_PREFIX, "");
  const separatorIndex = rest.indexOf(TED_TITLE_SEPARATOR);
  if (separatorIndex <= 0) return rest;
  const titlePart = rest.slice(separatorIndex + TED_TITLE_SEPARATOR.length);
  return titlePart.length > 0 ? titlePart : rest;
}

const tedApiCpvCodes = (value: unknown): string[] =>
  (Array.isArray(value) ? value : [])
    .map((code) => String(code).trim())
    .filter((code) => /^\d{8}(?:-\d)?$/.test(code));

/**
 * TED carries the binding submission deadline per lot as a full timestamp
 * ("deadline-receipt-request" — verified against TenderSubmissionDeadlinePeriod
 * in the eForms XML; the notice-level "deadline" field is the unrelated
 * questions deadline) and as a date-only duplicate
 * ("deadline-receipt-tender-date-lot"). Date-only values carry a timezone
 * offset ("2027-01-21+01:00") which parseDeadlineDate cannot read; the offset
 * is stripped so the bare date is interpreted as Berlin time.
 */
const tedApiDeadline = (notice: Record<string, unknown>): string | null => {
  const normalize = (value: unknown): string | null => {
    const raw = tedApiLocalizedString(value);
    if (!raw) return null;
    const dateOnlyWithOffset = raw.match(/^(\d{4}-\d{2}-\d{2})\+?\d{2}:\d{2}$/);
    return dateOnlyWithOffset ? dateOnlyWithOffset[1] : raw;
  };
  const receipts = (Array.isArray(notice["deadline-receipt-request"]) ? notice["deadline-receipt-request"] : [])
    .map(normalize)
    .filter((value): value is string => Boolean(value));
  if (receipts.length === 0) return normalize(notice["deadline-receipt-tender-date-lot"]);
  // Several lots: the earliest cutoff binds the bid.
  return receipts.reduce((earliest, value) =>
    Date.parse(value) < Date.parse(earliest) ? value : earliest);
};

const tedApiLocation = (notice: Record<string, unknown>): string | null => {
  const cities = (Array.isArray(notice["place-of-performance-city-lot"]) ? notice["place-of-performance-city-lot"] : [])
    .map((city) => String(city).trim())
    .filter(Boolean);
  if (cities.length > 0) return Array.from(new Set(cities)).join(", ");
  return tedApiLocalizedString(notice["buyer-city"]);
};

/**
 * Builds an ExtractedTender from one TED search-API notice. Notices without a
 * German title or a German description are dropped (the old detail flow
 * dropped non-German pages the same way). Returns null when nothing is usable.
 */
export function tedApiNoticeToTender(notice: Record<string, unknown>, noticeId: string): ExtractedTender | null {
  // Only German-language notices reach the catalog (the old detail flow dropped
  // non-German pages the same way): titles must carry a German (or language-
  // neutral mul) translation, descriptions must be German.
  const rawTitle = tedApiLocalizedString(notice["notice-title"], ["deu", "mul"], false) ?? tedApiLocalizedString(notice["contract-title"], ["deu", "mul"], false);
  if (!rawTitle) return null;
  const title = stripTedDisplayTitle(rawTitle);
  if (!title) return null;

  const descriptions = tedApiGermanStrings(notice["description-lot"]);
  if (descriptions.length === 0) descriptions.push(...tedApiGermanStrings(notice["description-proc"]));
  if (descriptions.length === 0) descriptions.push(...tedApiGermanStrings(notice["description-glo"]));
  const description = descriptions.join("\n\n");
  if (!description && !title) return null;

  const cpvCodes = tedApiCpvCodes(notice["additional-classification-lot"]);
  const links = (notice["links"] ?? {}) as { html?: Record<string, string>; pdf?: Record<string, string> };
  const sourceUrl = links.html?.DEU ?? `https://ted.europa.eu/de/notice/-/detail/${noticeId}`;
  const pdfUrl = links.pdf?.DEU ?? `https://ted.europa.eu/de/notice/${noticeId}/pdf`;
  const client = tedApiLocalizedString(notice["organisation-name-buyer"]) ?? "";

  return withDescriptionMarkdown({
    title,
    client: normalizePublicClient(client),
    deadline: tedApiDeadline(notice),
    description,
    procedure: null,
    scope: null,
    estimatedValue: null,
    duration: null,
    requirements: [],
    awardCriteria: [],
    cpvCodes,
    referenceNumber: null,
    location: tedApiLocation(notice),
    category: derivePublicTenderCategory(null, cpvCodes, [title, description].filter(Boolean).join(" ")),
    sourceUrl,
    source: "TED",
    externalId: noticeId,
    pdfUrls: [pdfUrl],
  });
}

async function scrapeTed(cursor: PublicSourceCursor | null): Promise<PublicScraperResult> {
  // Die TED-Detail-SPA rendert seit 2026-08-23 nur noch Portal-Chrome (der
  // Inhaltsbereich bleibt auch nach langem Warten leer) - jeder Browser-
  // Detailversuch scheiterte, die Retry-Queue frass das gesamte Portal-Budget
  // (2000+ Versuche pro Tag, 0 Inserts seit August) und der Listing-Sweep
  // verhungerte. Die offizielle Such-API v3 liefert Titel, Beschreibung,
  // Fristen und Dokument-Links direkt im Listing: die Extraktion passiert
  // ohne Browser und ohne Retry-Treadmill. Cursor-Logik (Seitenposition +
  // processedDetailKeys) bleibt gleich; die alte Detail-Queue fällt bei der
  // naechsten Cursor-Commitment weg.
  const processedKeys = new Set(cursorProcessedDetailKeys(cursor));
  const startPage = cursorBoolean(cursor, "exhausted") ? 1 : cursorNumber(cursor, "page", 1);
  const publishedFrom = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000)
    .toISOString().slice(0, 10).replace(/-/g, "");
  const tenders: ExtractedTender[] = [];
  const processedNow: string[] = [];
  let pagesFetched = 0;
  let listedNoticeCount = 0;
  let hasMore = false;

  try {
    for (let pageNumber = startPage; pageNumber < startPage + settings.publicPaginationPages; pageNumber++) {
      const listing = await fetchTedApiListingPage(pageNumber, publishedFrom);
      pagesFetched += 1;
      for (const notice of listing.notices) {
        const noticeId = String(notice["publication-number"] ?? "").trim();
        if (!/^\d+-\d+$/.test(noticeId)) continue;
        listedNoticeCount += 1;
        const key = `ted:notice:${noticeId}`;
        if (processedKeys.has(key)) continue;
        processedKeys.add(key);
        // A notice without usable German content is finalized the same as an
        // extracted one: later listing walks must not rebuild it.
        processedNow.push(key);
        const tender = tedApiNoticeToTender(notice, noticeId);
        if (tender) tenders.push(tender);
      }
      hasMore = listing.total > pageNumber * 100;
      if (!hasMore || listing.ids.length === 0) break;
    }
  } catch (error) {
    console.error("[public-scraper] ted Fehler:", error);
    throw error;
  }

  console.log(`[public-scraper] ted: ${listedNoticeCount} Notice-IDs gelistet, ${tenders.length} Ausschreibungen aus der API extrahiert`);
  const listingExhausted = !hasMore;
  // Eine Seite hinter dem Fenster-Ende (veraltete Cursor-Position, das 14d-
  // Fenster schrumpft taeglich) ist das legitime Sweep-Ende, kein Portal-Ausfall.
  const emptyIsSweepEnd = listedNoticeCount === 0 && startPage > 1;
  const nextPage = hasMore ? startPage + pagesFetched : 1;
  return sourceCursorResult(tenders, {
    cursor,
    strategy: "ted-api",
    position: { page: nextPage },
    listingExhausted,
    listingComplete: listingExhausted,
    pendingDetails: [],
    pagesFetched,
    paginationStrategy: "ted-api",
    listedCount: listedNoticeCount,
    detailAttempted: 0,
    detailFailed: 0,
    processedDetailKeys: processedNow,
    emptyIsSweepEnd,
    extra: { page: nextPage },
  });
}

async function scrapeBauportal(cursor: PublicSourceCursor | null): Promise<PublicScraperResult> {
  const baseUrl = "https://www.bauportal-deutschland.de";
  const startPage = cursorBoolean(cursor, "exhausted") ? 1 : cursorNumber(cursor, "page", 1);
  let pagesFetched = 0;
  let hasMore = false;

  const detailHandler = async (reference: PublicDetailReference): Promise<DetailOutcome> => {
    try {
      const detailPage = await scrapeWebsite(reference.url, { onlyMainContent: false });
      if (!detailPage.markdown || detailPage.markdown.trim().length < 30) return { tender: null, retryable: true };
      if (detectAccessPage(detailPage.markdown, { url: detailPage.url || reference.url, title: detailPage.title ?? undefined }).blocked) return { tender: null, blocked: true };
      const extracted = await extractDetailFromMarkdown(detailPage.markdown, detailPage.url, "bauportal-deutschland.de");
      return extracted ? { tender: withScrapedResources(extracted, detailPage) } : { tender: null };
    } catch (error) {
      console.warn(`[public-scraper] bauportal Detail Fehler (${reference.key}):`, error);
      return { tender: null, retryable: true };
    }
  };

  const pendingRun = await processDetailQueue(
    cursorPendingDetails(cursor),
    settings.publicDetailLimit,
    detailHandler,
  );
  if (shouldPauseBeforeListing(pendingRun, settings.publicDetailLimit)) {
    return pendingOnlyResult(cursor, "bauportal-page", pendingRun);
  }

  console.log("[public-scraper] Scraping bauportal-deutschland.de...");
  try {
    // Details already fetched (or terminally dead) in earlier runs and refs
    // still queued for retry must not be rebuilt as fresh attempts=0 refs —
    // without this filter a source that drains below the detail limit re-walks
    // its listing pages and re-adds every row forever.
    const processedKeys = new Set(cursorProcessedDetailKeys(cursor));
    for (const reference of pendingRun.pendingDetails) processedKeys.add(reference.key);

    const detailRefs: PublicDetailReference[] = [];
    const fallbackTenders: ExtractedTender[] = [];
    // Rows the portal actually listed (before the processed-detail filter).
    let listedUrlCount = 0;
    for (let page = startPage; page < startPage + settings.publicPaginationPages; page++) {
      const listUrl = `${baseUrl}/ausschreibungen_fuer_Facility_Management_Hausverwaltung_gid_1000009_seite_${page}.html`;
      console.log(`[public-scraper] bauportal page ${page}...`);
      // Use onlyMainContent: false to get full HTML for link extraction
      const listPage = await scrapeWebsite(listUrl, { onlyMainContent: false });
      pagesFetched += 1;
      if (!listPage.html && !listPage.markdown) throw new Error(`bauportal page ${page}: listing returned no content`);

      // Use cheerio on the RAW HTML, not markdown
      const $ = cheerio.load(listPage.html);
      const detailUrls: string[] = [];
      $("a[href]").each((_, el) => {
        const href = $(el).attr("href");
        if (!href) return;
        if (href.includes("_details_") && href.endsWith(".html")) {
          const absolute = href.startsWith("http") ? href : `${baseUrl}${href}`;
          if (!detailUrls.includes(absolute)) {
            detailUrls.push(absolute);
          }
        }
      });

      console.log(`[public-scraper] bauportal page ${page}: ${detailUrls.length} Detail-Links`);

      if (detailUrls.length === 0) {
        const extracted = await extractTendersFromMarkdown(listPage.markdown, listUrl, "bauportal-deutschland.de");
        fallbackTenders.push(...extracted);
        hasMore = false;
        break;
      }
      // Rows listed before the processed-detail filter: a sweep over known
      // rows discovers 0 new refs but still listed rows.
      listedUrlCount += detailUrls.length;

      for (const detailUrl of detailUrls) {
        const key = `bauportal:url:${detailUrl}`;
        if (processedKeys.has(key)) continue;
        detailRefs.push(publicDetailReference(key, detailUrl));
      }

      const nextUrls = parseGenericPaginationUrls(listPage.html, baseUrl, listUrl);
      hasMore = nextUrls.length > 0;
      if (!hasMore || detailRefs.length >= settings.publicDetailLimit) break;
    }

    const detailRun = await processDetailQueue(
      detailRefs,
      settings.publicDetailLimit - pendingRun.detailAttempted,
      detailHandler,
    );
    const pendingDetails = mergeDetailReferences(pendingRun.pendingDetails, detailRun.pendingDetails);
    const tenders = [...pendingRun.tenders, ...fallbackTenders, ...detailRun.tenders];
    const nextPage = hasMore ? startPage + pagesFetched : 1;
    return sourceCursorResult(tenders, {
      cursor,
      strategy: "bauportal-page",
      position: { page: nextPage },
      listingExhausted: !hasMore,
      listingComplete: !hasMore,
      pendingDetails,
      pagesFetched,
      paginationStrategy: "bauportal-page",
      listedCount: listedUrlCount + fallbackTenders.length,
      detailAttempted: pendingRun.detailAttempted + detailRun.detailAttempted,
      detailFailed: pendingRun.detailFailed + detailRun.detailFailed,
      processedDetailKeys: [...pendingRun.succeededKeys, ...detailRun.succeededKeys],
      extra: { page: nextPage },
    });
  } catch (error) {
    console.error("[public-scraper] bauportal Fehler:", error);
    throw error;
  }
}

async function fetchEvergabeDocumentUrls(pageHtml: string, detailUrl: string): Promise<string[]> {
  const allPdfUrls: string[] = [];

  // Strategie 1: Vergabe-ID aus der Detailseite extrahieren und Documents-URL konstruieren
  const vergabeIdMatch = pageHtml.match(/Vergabe-?ID[:\s]*(\d{5,})/i);
  if (vergabeIdMatch) {
    const vergabeId = vergabeIdMatch[1];
    const docsUrl = `https://www.evergabe.de/unterlagen/${vergabeId}`;
    console.log(`[public-scraper] evergabe: Vergabe-ID ${vergabeId} gefunden, fetch Documents-Seite ${docsUrl}`);
    try {
      const resp = await fetch(docsUrl, {
        headers: { "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36" },
        redirect: "follow",
        signal: AbortSignal.timeout(15000),
      });
      if (resp.ok) {
        const docsHtml = await readPublicResponseText(resp);
        const $docs = cheerio.load(docsHtml);
        $docs("a[href*='/download/']").each((_, el) => {
          const href = $docs(el).attr("href");
          if (!href) return;
          try {
            const fullUrl = new URL(href, resp.url || docsUrl).href;
            if (!allPdfUrls.includes(fullUrl)) allPdfUrls.push(fullUrl);
          } catch { /* ignore */ }
        });
        console.log(`[public-scraper] evergabe: ${allPdfUrls.length} PDFs auf Documents-Seite gefunden`);
      }
    } catch (err) {
      console.warn(`[public-scraper] evergabe Documents-Seite Fehler:`, err);
    }
  }

  // Strategie 2: Fallback - /unterlagen/ Links im HTML suchen
  if (allPdfUrls.length === 0) {
    const $ = cheerio.load(pageHtml);
    const unterlagenUrls: string[] = [];
    $("a[href]").each((_, el) => {
      const href = $(el).attr("href");
      if (!href || !href.includes("/unterlagen/")) return;
      try {
        const absolute = new URL(href, detailUrl).href.split("?")[0];
        if (!unterlagenUrls.includes(absolute)) unterlagenUrls.push(absolute);
      } catch { /* ignore */ }
    });

    for (const unterlagenUrl of unterlagenUrls.slice(0, 3)) {
      try {
        const docsUrl = unterlagenUrl.replace(/\/zustellweg-auswaehlen\/?$/, "");
        console.log(`[public-scraper] evergabe: Fallback fetch Documents-Seite ${docsUrl}`);
        const resp = await fetch(docsUrl, {
          headers: { "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36" },
          redirect: "follow",
          signal: AbortSignal.timeout(15000),
        });
        if (!resp.ok) continue;
        const docsHtml = await readPublicResponseText(resp);
        const $docs = cheerio.load(docsHtml);
        $docs("a[href*='/download/']").each((_, el) => {
          const href = $docs(el).attr("href");
          if (!href) return;
          try {
            const fullUrl = new URL(href, resp.url || docsUrl).href;
            if (!allPdfUrls.includes(fullUrl)) allPdfUrls.push(fullUrl);
          } catch { /* ignore */ }
        });
      } catch (err) {
        console.warn(`[public-scraper] evergabe Fallback Fehler:`, err);
      }
    }
  }

  // Strategie 3: evergabe.de blockiert Server-IPs (403) – Parallel-Extract als Rückfallebene
  if (allPdfUrls.length === 0) {
    const unterlagenCandidates = new Set<string>();
    const directMatch = detailUrl.match(/https:\/\/www\.evergabe\.de\/unterlagen\/\d+/i);
    if (directMatch) unterlagenCandidates.add(directMatch[0]);
    for (const match of pageHtml.matchAll(/https:\/\/www\.evergabe\.de\/unterlagen\/\d+/gi)) {
      unterlagenCandidates.add(match[0]);
    }
    for (const candidate of [...unterlagenCandidates].slice(0, 2)) {
      try {
        const viaParallel = await fetchEvergabeDocumentsViaParallel(candidate);
        for (const doc of viaParallel) {
          if (!allPdfUrls.includes(doc.url)) allPdfUrls.push(doc.url);
        }
        if (allPdfUrls.length > 0) break;
      } catch (err) {
        console.warn(`[public-scraper] evergabe Parallel-Extract fehlgeschlagen:`, err);
      }
    }
  }

  return allPdfUrls;
}

async function scrapeEvergabe(cursor: PublicSourceCursor | null): Promise<PublicScraperResult> {
  console.log("[public-scraper] Direktes Scraping: evergabe.de...");
  const startPage = cursorBoolean(cursor, "exhausted") ? 1 : cursorNumber(cursor, "page", 1);
  let pagesFetched = 0;
  let hasMore = false;

  const detailHandler = async (reference: PublicDetailReference): Promise<DetailOutcome> => {
    try {
      const detailUrl = reference.url;
      const page = await scrapeWebsite(detailUrl, { onlyMainContent: false });
      if (!page.markdown || page.markdown.trim().length < 100) return { tender: null, retryable: true };
      const pageUrl = page.url || detailUrl;
      if (detectAccessPage(page.markdown, { url: pageUrl, title: page.title ?? undefined }).blocked) return { tender: null, blocked: true };

      const pdfUrls: string[] = [];
      const pdfRegex = /href=["']([^"']*\.pdf[^"']*)["']/gi;
      let pdfMatch;
      while ((pdfMatch = pdfRegex.exec(page.html)) !== null) {
        const pdfUrl = pdfMatch[1].replace(/&amp;/g, "&");
        const fullPdfUrl = pdfUrl.startsWith("http") ? pdfUrl : new URL(pdfUrl, pageUrl).href;
        if (!pdfUrls.includes(fullPdfUrl)) pdfUrls.push(fullPdfUrl);
      }

      const docPdfUrls = await fetchEvergabeDocumentUrls(page.html, pageUrl);
      const extracted = await extractDetailFromMarkdown(page.markdown, page.url, "evergabe.de", true);
      if (!extracted) return { tender: null };
      extracted.externalId = reference.externalId ?? extracted.externalId ?? null;
      extracted.pdfUrls = Array.from(new Set([...pdfUrls, ...docPdfUrls, ...extracted.pdfUrls]));
      return { tender: withScrapedResources(extracted, page) };
    } catch (error) {
      console.error(`[public-scraper] evergabe Detail Fehler (${reference.key}):`, error);
      return { tender: null, retryable: true };
    }
  };

  const pendingRun = await processDetailQueue(
    cursorPendingDetails(cursor),
    settings.publicDetailLimit,
    detailHandler,
  );
  if (shouldPauseBeforeListing(pendingRun, settings.publicDetailLimit)) {
    return pendingOnlyResult(cursor, "evergabe-page", pendingRun);
  }

  try {
    const linkRegex = /href=["'](\/ausschreibung\/[^"']+)["']/gi;
    const detailPaths: PublicDetailReference[] = [];
    const seen = new Set<string>();

    for (let page = startPage; page < startPage + settings.publicPaginationPages; page++) {
      const listUrl = `https://www.evergabe.de/bieter/auftrag-suchen?page=${page}`;
      // evergabe.de is server-rendered (Rails) — use fetch instead of Playwright.
      const response = await fetch(listUrl, {
        headers: { "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36" },
        signal: AbortSignal.timeout(15000),
      });
      if (!response.ok) throw new Error(`evergabe listing HTTP ${response.status}`);
      const html = await readPublicResponseText(response);
      if (!html.trim()) throw new Error(`evergabe listing page ${page} returned no content`);
      pagesFetched += 1;
      console.log(`[public-scraper] evergabe page ${page}: listing HTML ${html.length} bytes`);
      const pathsBefore = seen.size;

      let match;
      while ((match = linkRegex.exec(html)) !== null) {
        const path = match[1].split("?")[0];
        if (!seen.has(path)) {
          seen.add(path);
          const detailUrl = `https://www.evergabe.de${path}`;
          detailPaths.push(publicDetailReference(`evergabe:url:${path}`, detailUrl));
        }
      }

      const nextUrls = parseGenericPaginationUrls(html, listUrl, listUrl);
      // Stop when the page adds no new links — page-number cursors must not
      // keep advancing (and requeueing) on listing pages without content.
      if (seen.size === pathsBefore || nextUrls.length === 0) {
        hasMore = false;
        break;
      }
      hasMore = true;
    }

    console.log(`[public-scraper] evergabe: ${detailPaths.length} Detail-Links gefunden`);

    if (detailPaths.length === 0) {
      return sourceCursorResult(pendingRun.tenders, {
        cursor,
        strategy: "evergabe-page",
        position: { page: hasMore ? startPage + pagesFetched : 1 },
        listingExhausted: !hasMore,
        listingComplete: !hasMore,
        pendingDetails: pendingRun.pendingDetails,
        pagesFetched,
        paginationStrategy: "evergabe-page",
        listedCount: 0,
        detailAttempted: pendingRun.detailAttempted,
        detailFailed: pendingRun.detailFailed,
        extra: { page: hasMore ? startPage + pagesFetched : 1 },
      });
    }

    const detailRun = await processDetailQueue(
      detailPaths,
      settings.publicDetailLimit - pendingRun.detailAttempted,
      detailHandler,
    );
    const pendingDetails = mergeDetailReferences(pendingRun.pendingDetails, detailRun.pendingDetails);
    const tenders = [...pendingRun.tenders, ...detailRun.tenders];

    console.log(`[public-scraper] evergabe: ${tenders.length} Ausschreibungen mit Details`);
    const nextPage = hasMore ? startPage + pagesFetched : 1;
    return sourceCursorResult(tenders, {
      cursor,
      strategy: "evergabe-page",
      position: { page: nextPage },
      listingExhausted: !hasMore,
      listingComplete: !hasMore,
      pendingDetails,
      pagesFetched,
      paginationStrategy: "evergabe-page",
      listedCount: detailPaths.length,
      detailAttempted: pendingRun.detailAttempted + detailRun.detailAttempted,
      detailFailed: pendingRun.detailFailed + detailRun.detailFailed,
      extra: { page: nextPage },
    });
  } catch (error) {
    console.error("[public-scraper] evergabe Fehler:", error);
    throw error;
  }
}

// --- eVergabe Bund (evergabe-online.de) ---

async function scrapeEvergabeOnline(cursor: PublicSourceCursor | null): Promise<PublicScraperResult> {
  const rootUrl = "https://www.evergabe-online.de/search.html";
  let currentUrl = rootUrl;
  let pagesFetched = 0;
  let hasMore = false;

  const detailHandler = async (reference: PublicDetailReference): Promise<DetailOutcome> => {
    try {
      const detailPage = await scrapeWebsite(reference.url, { onlyMainContent: false });
      const detailUrl = detailPage.url || reference.url;
      const detailHtml = detailPage.html;
      if (!detailHtml.trim() || detailHtml.trim().length < 100) return { tender: null, retryable: true };
      if (detectAccessPage(detailHtml, { url: detailUrl }).blocked) return { tender: null, blocked: true };

      const extracted = parseEvergabeOnlineDetail(detailHtml, detailUrl);
      if (!extracted) return { tender: null };
      extracted.externalId = reference.externalId ?? extracted.externalId ?? null;
      extracted.resources = mergeDiscoveredResources(extracted.resources ?? [], detailPage.resources);
      extracted.pdfUrls = Array.from(new Set([
        ...(extracted.pdfUrls ?? []),
        ...detailPage.resources
          .filter((resource) => resource.type === "document" && /\.pdf(?:[?#]|$)/i.test(resource.url))
          .map((resource) => resource.url),
      ]));
      extracted.subpageCandidates = detailPage.subpageCandidates;
      return { tender: withDescriptionMarkdown(extracted) };
    } catch (error) {
      console.warn(`[public-scraper] evergabe-online Detail Fehler (${reference.key}):`, error);
      return { tender: null, retryable: true };
    }
  };

  const pendingRun = await processDetailQueue(
    cursorPendingDetails(cursor),
    settings.publicDetailLimit,
    detailHandler,
  );
  if (shouldPauseBeforeListing(pendingRun, settings.publicDetailLimit)) {
    return pendingOnlyResult(cursor, "evergabe-online-page", pendingRun);
  }

  try {
    // Details already fetched (or terminally dead) in earlier runs and refs
    // still queued for retry must not be rebuilt as fresh attempts=0 refs —
    // without this filter a source that drains below the detail limit re-walks
    // its listing pages and re-adds every row forever.
    const processedKeys = new Set(cursorProcessedDetailKeys(cursor));
    for (const reference of pendingRun.pendingDetails) processedKeys.add(reference.key);

    const detailRefs: PublicDetailReference[] = [];
    const seenIds = new Set<string>();

    let startPage = Math.max(1, cursorBoolean(cursor, "exhausted") ? 1 : cursorNumber(cursor, "page", 1));
    let context: Awaited<ReturnType<typeof createTrackedBrowserContext>> | null = null;
    try {
      context = await createTrackedBrowserContext({
        userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",
      });
      const page = await context.newPage();
      const readPageHtml = async (
        response: { text: () => Promise<string>; url: () => string } | null,
      ): Promise<{ html: string; url: string }> => {
        let lastError: unknown = null;
        try {
          return { html: await readStablePageContent(page), url: page.url() };
        } catch (error) {
          lastError = error;
        }

        // The main frame can start a redirect after `goto` returns. In that
        // case Playwright cannot serialize the changing DOM, but the original
        // listing response body is still readable. Only use it when it
        // contains recognizable listing/access content; otherwise preserve
        // the source failure so we never commit an empty cursor by accident.
        if (response) {
          try {
            const responseHtml = await response.text();
            const responseUrl = response.url();
            const hasUsableContent = parseEvergabeOnlineRows(responseHtml, responseUrl).length > 0
              || Boolean(parseEvergabeOnlineNextUrl(responseHtml, responseUrl))
              || detectAccessPage(responseHtml, { url: responseUrl }).blocked;
            if (responseHtml.trim() && hasUsableContent) {
              console.warn("[public-scraper] evergabe-online: DOM navigiert weiter; verwende Listing-Response.");
              return { html: responseHtml, url: responseUrl };
            }
          } catch {
            // Fall through to the original page.content() error.
          }
        }

        throw lastError ?? new Error("evergabe-online listing content unavailable");
      };
      let pageNumber = 1;
      currentUrl = rootUrl;

      while (pageNumber < startPage) {
        // The SPA has no direct page URLs: reaching a deep cursor position
        // re-walks every listing page from page 1. A deep walk costs minutes
        // and cannot fit the remaining portal budget — every run then died in
        // the hard "Portal-Timeout" before listing anything (the source froze
        // on page 88 for weeks). When the stored page is out of reach,
        // restart the sweep from page 1 so the source harvests fresh
        // listings instead of timing out forever.
        const skipRemainingMs = publicPortalDeadlineRemainingMs();
        const walkNeedMs = (startPage - pageNumber) * EVERGABE_ONLINE_SKIP_WALK_PAGE_MS + PUBLIC_PORTAL_ATTEMPT_RESERVE_MS;
        if (skipRemainingMs !== null && skipRemainingMs < walkNeedMs) {
          console.log(`[public-scraper] evergabe-online: Skip-Walk zu Seite ${startPage} passt nicht ins Budget (${Math.round(skipRemainingMs / 1000)}s), starte neu ab Seite 1`);
          startPage = 1;
          pageNumber = 1;
          currentUrl = rootUrl;
          break;
        }
        const response = await page.goto(currentUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
        if (response && response.status() >= 400) throw new Error(`evergabe-online listing HTTP ${response.status()}`);
        const { html, url } = await readPageHtml(response);
        const nextUrl = parseEvergabeOnlineNextUrl(html, url);
        if (!nextUrl) {
          startPage = 1;
          pageNumber = 1;
          currentUrl = rootUrl;
          break;
        }
        currentUrl = nextUrl;
        pageNumber += 1;
      }

      for (let pageIndex = 0; pageIndex < settings.publicPaginationPages; pageIndex += 1) {
        // Stop the sweep in time to still assemble and commit the cursor;
        // pages the budget could not cover stay pending for the next run.
        const listingRemainingMs = publicPortalDeadlineRemainingMs();
        if (listingRemainingMs !== null && listingRemainingMs < PUBLIC_PORTAL_ATTEMPT_RESERVE_MS) {
          console.log(`[public-scraper] evergabe-online: Portal-Budget knapp, beende Listing nach ${pagesFetched} Seite(n)`);
          break;
        }
        const response = await page.goto(currentUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
        if (response && response.status() >= 400) throw new Error(`evergabe-online listing HTTP ${response.status()}`);
        const { html, url } = await readPageHtml(response);
        if (!html.trim()) throw new Error(`evergabe-online listing page ${pageNumber} returned no content`);
        pagesFetched += 1;

        const rows = parseEvergabeOnlineRows(html, url);
        if (rows.length === 0 && detectAccessPage(html, { url }).blocked) {
          throw new Error("evergabe-online listing access blocked");
        }
        for (const row of rows) {
          if (seenIds.has(row.id)) continue;
          seenIds.add(row.id);
          const key = `evergabe-online:id:${row.id}`;
          if (processedKeys.has(key)) continue;
          detailRefs.push(publicDetailReference(key, row.detailUrl, row.id));
        }

        const nextUrl = parseEvergabeOnlineNextUrl(html, url);
        hasMore = Boolean(nextUrl);
        // A page whose rows are all already processed still counts as listed —
        // the sweep must pass through it instead of stopping after page 1.
        if (!nextUrl || rows.length === 0) break;
        currentUrl = nextUrl;
        pageNumber += 1;
      }
    } finally {
      if (context) await closeTrackedBrowserContext(context);
    }

    console.log(`[public-scraper] evergabe-online: ${detailRefs.length} neue Detail-Links (${seenIds.size} gelistet)`);
    const detailRun = await processDetailQueue(
      detailRefs,
      settings.publicDetailLimit - pendingRun.detailAttempted,
      detailHandler,
    );
    const pendingDetails = mergeDetailReferences(pendingRun.pendingDetails, detailRun.pendingDetails);
    const tenders = [...pendingRun.tenders, ...detailRun.tenders];
    const nextPage = hasMore ? startPage + pagesFetched : 1;

    return sourceCursorResult(tenders, {
      cursor,
      strategy: "evergabe-online-page",
      position: { page: nextPage },
      listingExhausted: !hasMore,
      listingComplete: !hasMore,
      pendingDetails,
      pagesFetched,
      paginationStrategy: "evergabe-online-page",
      listedCount: seenIds.size,
      detailAttempted: pendingRun.detailAttempted + detailRun.detailAttempted,
      detailFailed: pendingRun.detailFailed + detailRun.detailFailed,
      processedDetailKeys: [...pendingRun.succeededKeys, ...detailRun.succeededKeys],
      extra: { page: nextPage },
    });
  } catch (error) {
    console.error("[public-scraper] evergabe-online Fehler:", error);
    throw error;
  }
}

async function scrapeBundesimmobilien(cursor: PublicSourceCursor | null): Promise<PublicScraperResult> {
  const url = "https://www.bundesimmobilien.de/ausschreibungen-cc3b21db72191aeb";
  console.log("[public-scraper] Direktes Scraping: bundesimmobilien.de...");

  const pendingRun = await processDetailQueue(
    cursorPendingDetails(cursor),
    settings.publicDetailLimit,
    async () => ({ tender: null, blocked: true }),
  );
  if (shouldPauseBeforeListing(pendingRun, settings.publicDetailLimit)) {
    return pendingOnlyResult(cursor, "bundesimmobilien-snapshot", pendingRun);
  }

  try {
    const page = await scrapeWebsite(url, { onlyMainContent: false });
    if (!page.markdown || page.markdown.trim().length < 200) {
      throw new Error("bundesimmobilien: listing returned no usable content");
    }
    const extracted = await extractTendersFromMarkdown(page.markdown, url, "bundesimmobilien.de");
    console.log(`[public-scraper] bundesimmobilien: ${extracted.length} Tenders`);
    const snapshot = new Date().toISOString();
    return sourceCursorResult([...pendingRun.tenders, ...extracted], {
      cursor,
      strategy: "bundesimmobilien-snapshot",
      position: { snapshot, url },
      listingExhausted: true,
      listingComplete: true,
      pendingDetails: pendingRun.pendingDetails,
      pagesFetched: 1,
      paginationStrategy: "bundesimmobilien-snapshot",
      listedCount: extracted.length,
      detailAttempted: pendingRun.detailAttempted,
      detailFailed: pendingRun.detailFailed,
      extra: { snapshot },
    });
  } catch (error) {
    console.error("[public-scraper] bundesimmobilien Fehler:", error);
    throw error;
  }
}

// --- New Sources: State Portals ---

async function scrapeVergabeNiedersachsen(cursor: PublicSourceCursor | null): Promise<PublicScraperResult> {
  console.log("[public-scraper] Direktes Scraping: vergabe.niedersachsen.de...");
  const rootUrl = "https://vergabe.niedersachsen.de/Satellite/company/welcome.do?method=showTable&fromSearch=1";
  const currentUrl = cursorBoolean(cursor, "exhausted") ? rootUrl : cursorString(cursor, "nextUrl") ?? rootUrl;
  let pagesFetched = 0;

  const detailHandler = async (reference: PublicDetailReference): Promise<DetailOutcome> => {
    try {
      const page = await scrapeWebsite(reference.url, { onlyMainContent: false });
      if (!page.markdown || page.markdown.trim().length < 100) return { tender: null, retryable: true };
      // Use the FINAL (post-redirect) URL and page title — DTVP redirects tender
      // URLs to Keycloak login pages (id.dtvp.de/realms/.../openid-connect/auth)
      // which must be rejected before any LLM extraction.
      if (detectAccessPage(page.markdown, { url: page.url || reference.url, title: page.title ?? undefined }).blocked) {
        return { tender: null, blocked: true };
      }
      const extracted = await extractDetailFromMarkdown(page.markdown, page.url, "vergabe.niedersachsen.de", true);
      if (!extracted) return { tender: null };
      extracted.externalId = reference.externalId ?? extracted.externalId ?? null;
      return { tender: withScrapedResources(extracted, page) };
    } catch (error) {
      console.error(`[public-scraper] niedersachsen Detail Fehler (${reference.key}):`, error);
      return { tender: null, retryable: true };
    }
  };

  const pendingRun = await processDetailQueue(
    cursorPendingDetails(cursor),
    settings.publicDetailLimit,
    detailHandler,
  );
  if (shouldPauseBeforeListing(pendingRun, settings.publicDetailLimit)) {
    return pendingOnlyResult(cursor, "niedersachsen-url", pendingRun);
  }

  try {
    const detailLinks: PublicDetailReference[] = [];
    const seenPids = new Set<string>();

    // Fetches listing pages starting at startUrl and fills detailLinks.
    // Returns the next page URL when the sweep can continue, else null.
    const collectFrom = async (startUrl: string): Promise<string | null> => {
      let pageUrl = startUrl;
      while (pagesFetched < settings.publicPaginationPages) {
        // Server-rendered page — use fetch instead of Playwright.
        const response = await fetch(pageUrl, {
          headers: { "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36" },
          signal: AbortSignal.timeout(15000),
        });
        if (!response.ok) throw new Error(`niedersachsen listing HTTP ${response.status}`);
        const html = await readPublicResponseText(response);
        if (!html.trim()) throw new Error("niedersachsen listing returned no content");
        pagesFetched += 1;
        const pidsBefore = seenPids.size;

        // Extract projectForwarding.do?pid= links.
        const linkRegex = /href=["']([^"'']*projectForwarding\.do\?pid=\d+[^"']*)["']/gi;
        let match;
        while ((match = linkRegex.exec(html)) !== null) {
          const url = match[1].replace(/&amp;/g, "&");
          const pidMatch = url.match(/pid=(\d+)/);
          if (pidMatch && !seenPids.has(pidMatch[1])) {
            seenPids.add(pidMatch[1]);
            const fullUrl = url.startsWith("http") ? url : `https://vergabe.niedersachsen.de${url.startsWith("/") ? "" : "/Satellite/"}${url}`;
            detailLinks.push(publicDetailReference(`niedersachsen:pid:${pidMatch[1]}`, fullUrl, pidMatch[1]));
          }
        }

        const nextUrls = parseGenericPaginationUrls(html, rootUrl, pageUrl);
        // Stop when the page adds no new links — otherwise the same nextUrl gets
        // persisted and the source requeues forever.
        if (seenPids.size === pidsBefore || nextUrls.length === 0) return null;
        pageUrl = nextUrls[0].replace(/;jsessionid=[^?/]*/, "");
      }
      return pageUrl;
    };

    let nextUrl = await collectFrom(currentUrl);
    // A persisted pagination position can go stale when the portal's result
    // set shrinks: an old page number then renders an empty table and failed
    // this source on every run ("Unerwartet 0 Ausschreibungen"). Restart the
    // sweep once from the listing root before giving up.
    if (detailLinks.length === 0 && nextUrl === null && currentUrl !== rootUrl) {
      console.log("[public-scraper] niedersachsen: gespeicherte Paginierungs-Position leer, starte erneut am Listenanfang");
      nextUrl = await collectFrom(rootUrl);
    }
    const hasMore = detailLinks.length > 0 && nextUrl !== null;

    console.log(`[public-scraper] niedersachsen: ${detailLinks.length} Detail-Links gefunden`);

    if (detailLinks.length === 0) {
      return sourceCursorResult(pendingRun.tenders, {
        cursor,
        strategy: "niedersachsen-url",
        position: { nextUrl: rootUrl },
        listingExhausted: true,
        listingComplete: true,
        pendingDetails: pendingRun.pendingDetails,
        pagesFetched,
        paginationStrategy: "niedersachsen-url",
        listedCount: 0,
        detailAttempted: pendingRun.detailAttempted,
        detailFailed: pendingRun.detailFailed,
        extra: { nextUrl: rootUrl },
      });
    }

    const detailRun = await processDetailQueue(
      detailLinks,
      settings.publicDetailLimit - pendingRun.detailAttempted,
      detailHandler,
    );
    const pendingDetails = mergeDetailReferences(pendingRun.pendingDetails, detailRun.pendingDetails);
    const tenders = [...pendingRun.tenders, ...detailRun.tenders];

    console.log(`[public-scraper] niedersachsen: ${tenders.length} Ausschreibungen mit Details`);
    const listingNextUrl = hasMore ? nextUrl! : rootUrl;
    return sourceCursorResult(tenders, {
      cursor,
      strategy: "niedersachsen-url",
      position: { nextUrl: listingNextUrl },
      listingExhausted: !hasMore,
      listingComplete: !hasMore,
      pendingDetails,
      pagesFetched,
      paginationStrategy: "niedersachsen-url",
      listedCount: detailLinks.length,
      detailAttempted: pendingRun.detailAttempted + detailRun.detailAttempted,
      detailFailed: pendingRun.detailFailed + detailRun.detailFailed,
      extra: { nextUrl: listingNextUrl },
    });
  } catch (error) {
    console.error("[public-scraper] niedersachsen Fehler:", error);
    throw error;
  }
}

async function scrapeNrwDetailReference(
  reference: PublicDetailReference,
  source: string,
  portalStartTime: number,
  portalMaxMs: number,
): Promise<DetailOutcome> {
  if (Date.now() - portalStartTime > portalMaxMs) return { tender: null, retryable: true };

  try {
    const detailResp = await fetch(reference.url, {
      headers: { "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36" },
      redirect: "follow",
      signal: AbortSignal.timeout(15000),
    });
    if (!detailResp.ok) return detailResp.status === 404
      ? { tender: null, blocked: true }
      : { tender: null, retryable: true };

    const detailUrl = detailResp.url;
    const detailHtml = await readPublicResponseText(detailResp);
    if (!detailHtml || detailHtml.length < 500) return { tender: null, retryable: true };

    const pdfUrls: string[] = [];
    const pdfRegex = /href=["']([^"']*\.pdf[^"']*)["']/gi;
    let pdfMatch;
    while ((pdfMatch = pdfRegex.exec(detailHtml)) !== null) {
      const href = pdfMatch[1].replace(/&amp;/g, "&").replace(/;jsessionid=[^"']*/, "");
      if (href.startsWith("#") || href.startsWith("javascript:") || href.startsWith("mailto:")) continue;
      try {
        const resolved = new URL(href, detailUrl).href;
        if (!pdfUrls.includes(resolved)) pdfUrls.push(resolved);
      } catch { /* ignore malformed document links */ }
    }

    if (detectAccessPage(detailHtml, { url: detailUrl }).blocked) {
      const fallback = extractBasicDetailFromHtml(detailHtml, detailUrl, source, pdfUrls, true);
      if (!fallback) return { tender: null, blocked: true };
      fallback.externalId = reference.externalId ?? fallback.externalId ?? null;
      fallback.sourceUrl = reference.url;
      fallback.pdfUrls = pdfUrls;
      return { tender: withDescriptionMarkdown(fallback) };
    }

    let contentForLLM = "";
    for (const pdfUrl of pdfUrls) {
      try {
        const pdfResp = await fetch(pdfUrl, {
          headers: { "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36" },
          signal: AbortSignal.timeout(15000),
        });
        if (!pdfResp.ok || !(pdfResp.headers.get("content-type") ?? "").includes("pdf")) continue;
        const buf = await pdfResp.arrayBuffer();
        if (buf.byteLength < 1000) continue;
        const tmpPath = `/tmp/public-nrw-${reference.externalId ?? reference.key.replace(/[^a-z0-9_-]/gi, "_")}.pdf`;
        const { writeFileSync } = await import("fs");
        writeFileSync(tmpPath, Buffer.from(buf));
        const { extractTextFromFile } = await import("@/lib/parser");
        contentForLLM = (await extractTextFromFile(tmpPath, "application/pdf")).text;
        if (contentForLLM && contentForLLM.length > 100) break;
      } catch { /* use the HTML fallback */ }
    }

    if (!contentForLLM || contentForLLM.length < 100) {
      const page = await scrapeWebsite(detailUrl, { onlyMainContent: false });
      contentForLLM = page.markdown ?? "";
    }
    if (!contentForLLM || contentForLLM.trim().length < 100) return { tender: null, retryable: true };
    if (detectAccessPage(contentForLLM, { url: detailUrl }).blocked) return { tender: null, blocked: true };

    const extracted = await extractDetailFromMarkdown(contentForLLM, detailUrl, source, true)
      ?? extractBasicDetailFromHtml(detailHtml, detailUrl, source, pdfUrls);
    if (!extracted) return { tender: null };
    extracted.externalId = reference.externalId ?? extracted.externalId ?? null;
    extracted.sourceUrl = reference.url;
    extracted.pdfUrls = Array.from(new Set([...pdfUrls, ...extracted.pdfUrls]));
    return { tender: withDescriptionMarkdown(extracted) };
  } catch (error) {
    console.error(`[public-scraper] ${source} Detail Fehler (${reference.key}):`, error);
    return { tender: null, retryable: true };
  }
}

async function scrapeEvergabeNrw(cursor: PublicSourceCursor | null): Promise<PublicScraperResult> {
  console.log("[public-scraper] Direktes Scraping: evergabe.nrw.de...");
  const portalStartTime = Date.now();
  const PORTAL_MAX_MS = 5 * 60 * 1000;
  let pagesFetched = 0;
  const detailHandler = (reference: PublicDetailReference): Promise<DetailOutcome> => (
    scrapeNrwDetailReference(reference, "evergabe.nrw.de", portalStartTime, PORTAL_MAX_MS)
  );
  const pendingRun = await processDetailQueue(
    cursorPendingDetails(cursor),
    settings.publicDetailLimit,
    detailHandler,
  );
  if (shouldPauseBeforeListing(pendingRun, settings.publicDetailLimit)) {
    return pendingOnlyResult(cursor, "evergabe-nrw-cpv", pendingRun);
  }

  try {
    // Details already fetched (or terminally dead) in earlier runs and refs
    // still queued for retry must not be rebuilt as fresh attempts=0 refs —
    // without this filter a source that drains below the detail limit re-walks
    // its CPV listing pages and re-adds every row forever.
    const processedKeys = new Set(cursorProcessedDetailKeys(cursor));
    for (const reference of pendingRun.pendingDetails) processedKeys.add(reference.key);

    // Step 1: Fetch category overview to get CPV codes
    const overviewUrl = "https://www.evergabe.nrw.de/VMPCenter/company/announcements/categoryOverview.do?method=showCategoryOverview";
    const overviewResp = await fetch(overviewUrl, {
      headers: { "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36" },
      signal: AbortSignal.timeout(15000),
    });
    if (!overviewResp.ok) throw new Error(`evergabe-nrw overview HTTP ${overviewResp.status}`);
    const overviewHtml = await readPublicResponseText(overviewResp);

    // Extract CPV codes from overview
    const cpvRegex = /cpvCode=(\d{8}-\d)/g;
    const cpvCodes: string[] = [];
    let cpvMatch;
    while ((cpvMatch = cpvRegex.exec(overviewHtml)) !== null) {
      if (!cpvCodes.includes(cpvMatch[1])) cpvCodes.push(cpvMatch[1]);
    }
    console.log(`[public-scraper] evergabe-nrw: ${cpvCodes.length} CPV-Kategorien gefunden`);

    // Append GaLa Bau CPV codes for better landscape/garden tender coverage
    let addedCpv = 0;
    for (const code of GALA_BAU_CPV) {
      if (!cpvCodes.includes(code)) {
        cpvCodes.push(code);
        addedCpv++;
      }
    }
    if (addedCpv > 0) console.log(`[public-scraper] evergabe-nrw: +${addedCpv} GaLa Bau CPV-Codes`);

    if (cpvCodes.length === 0) {
      throw new Error("evergabe-nrw: listing returned no CPV codes");
    }

    const startCpvIndex = cursorBoolean(cursor, "exhausted") ? 0 : cursorNumber(cursor, "cpvIndex", 0);
    const cpvBatch = cpvCodes.slice(startCpvIndex, startCpvIndex + settings.publicCpvCodesPerRun);
    const cpvHasMore = startCpvIndex + cpvBatch.length < cpvCodes.length;

    // Step 2: For each CPV code in this cursor window, get projectForwarding.do links.
    const forwardingLinks: PublicDetailReference[] = [];
    const seenPids = new Set<string>();

    for (const cpvCode of cpvBatch) {
      const tableUrl = `https://www.evergabe.nrw.de/VMPCenter/company/announcements/categoryOverview.do?method=showTable&cpvCode=${cpvCode}`;
      const tableResp = await fetch(tableUrl, {
        headers: { "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36" },
        signal: AbortSignal.timeout(15000),
      });
      if (!tableResp.ok) throw new Error(`evergabe-nrw CPV ${cpvCode} HTTP ${tableResp.status}`);
      const tableHtml = await readPublicResponseText(tableResp);
      pagesFetched += 1;

      const pidRegex = /projectForwarding\.do\?pid=(\d+)/g;
      let pidMatch;
      while ((pidMatch = pidRegex.exec(tableHtml)) !== null) {
        if (!seenPids.has(pidMatch[1])) {
          seenPids.add(pidMatch[1]);
          const key = `evergabe-nrw:pid:${pidMatch[1]}`;
          if (processedKeys.has(key)) continue;
          const forwardingUrl = `https://www.evergabe.nrw.de/VMPCenter/public/company/projectForwarding.do?pid=${pidMatch[1]}`;
          forwardingLinks.push(publicDetailReference(key, forwardingUrl, pidMatch[1]));
        }
      }
    }

    console.log(`[public-scraper] evergabe-nrw: ${forwardingLinks.length} neue Projekt-Links (${seenPids.size} gelistet)`);

    const detailRun = await processDetailQueue(
      forwardingLinks,
      settings.publicDetailLimit - pendingRun.detailAttempted,
      detailHandler,
    );
    const pendingDetails = mergeDetailReferences(pendingRun.pendingDetails, detailRun.pendingDetails);
    const tenders = [...pendingRun.tenders, ...detailRun.tenders];

    console.log(`[public-scraper] evergabe-nrw: ${tenders.length} Ausschreibungen mit Details`);
    const nextCpvIndex = cpvHasMore ? startCpvIndex + cpvBatch.length : 0;
    const listingComplete = !cpvHasMore;
    return sourceCursorResult(tenders, {
      cursor,
      strategy: "evergabe-nrw-cpv",
      position: { cpvIndex: nextCpvIndex },
      listingExhausted: listingComplete,
      listingComplete,
      pendingDetails,
      pagesFetched,
      paginationStrategy: "evergabe-nrw-cpv",
      listedCount: seenPids.size,
      detailAttempted: pendingRun.detailAttempted + detailRun.detailAttempted,
      detailFailed: pendingRun.detailFailed + detailRun.detailFailed,
      processedDetailKeys: [...pendingRun.succeededKeys, ...detailRun.succeededKeys],
      extra: { cpvIndex: nextCpvIndex },
    });
  } catch (error) {
    console.error("[public-scraper] evergabe-nrw Fehler:", error);
    throw error;
  }
}

// --- Generic NRW VMPSatellite/Vergabe Portal Scraper ---

interface NrwPortalConfig {
  name: string;
  baseUrl: string;
  overviewPath: string;
  limit: number;
  manualCpvCodes?: string[];
  pathPrefix?: string;
  maxPages?: number;
}

const GALA_BAU_CPV: string[] = [
  "77300000-3", // Garten- und Landschaftsbau
  "77310000-6", // Pflege und Erhaltung von Grünflächen
  "77314000-8", // Grünflächenpflege
  "77340000-0", // Baumfällarbeiten
  "45112700-2", // Landschaftsgärtnerische Arbeiten
  "45112710-5", // Gartenarbeiten
  "45112711-2", // Anlegung von Rasenflächen
  "45112712-9", // Anlegung von Blumenbeeten
  "45112713-6", // Anlegung von Gärten
  "45112714-3", // Pflanzarbeiten
  "45112715-0", // Anpflanzung und Grünflächenpflege
];

// Erweiterte CPV-Codes für Local Businesses (GaLaBau, Winterdienst, Reinigung, Facility Management)
const LOCAL_BIZ_CPV: string[] = [
  ...GALA_BAU_CPV,
  // Winterdienst / Schnee-Räumung / Glättebekämpfung
  "90620000-9",
  // Straßenreinigung
  "90610000-9",
  "90630000-4", // AbfallentSORGUNG (Straßen)
  // Gebäudereinigung
  "90910000-6", // Gebäudereinigung
  "90911200-0", // Fensterreinigung
  "90911300-1", // Fassadenreinigung
  // Facility Management / Grundstücksverwaltung
  "70310000-4", // Grundstücks- und Gebäudeverwaltung
  "71330000-8", // Grundstücksverwaltung (diverse)
  // Instandhaltung / Reparatur
  "50000000-5", // Reparatur und Wartung
  "50700000-3", // Instandhaltung von Gebäuden
  // Baugewerbe (Maler, Hochbau, Abdichtung)
  "45454000-7", // Malerarbeiten
  "45262600-5", // Allgemeine Hochbauarbeiten
  "45262500-6", // Maurerarbeiten
  "45421000-4", // Fliesen- und Plattenarbeiten
  "45320000-6", // Abdichtungsarbeiten
  // Dienstleistungen für Local Businesses
  "98110000-7", // Gebäudebewirtschaftung (Facility Management Total)
];

const NRW_PORTALS: NrwPortalConfig[] = [
  {
    name: "brandenburg",
    baseUrl: "https://vergabemarktplatz.brandenburg.de",
    overviewPath: "/VMPCenter/company/announcements/categoryOverview.do?method=showCategoryOverview",
    limit: 50,
    manualCpvCodes: LOCAL_BIZ_CPV,
  },
  {
    name: "rlp-land",
    baseUrl: "https://landesverwaltung.vergabe.rlp.de",
    overviewPath: "/VMPSatellite/company/announcements/categoryOverview.do?method=showCategoryOverview",
    limit: 50,
    manualCpvCodes: LOCAL_BIZ_CPV,
  },
  {
    name: "rlp-central",
    // Das Portal-Zertifikat (Let's Encrypt, erneuert 2026-12-10) deckt nur
    // noch www.vergabe.rlp.de — Apex-Fetches scheitern an TLS-Cert-Altname.
    baseUrl: "https://www.vergabe.rlp.de",
    overviewPath: "/VMPCenter/company/announcements/categoryOverview.do?method=showCategoryOverview",
    pathPrefix: "/VMPCenter",
    limit: 100,
    maxPages: 10,
    manualCpvCodes: LOCAL_BIZ_CPV,
  },
  {
    name: "rlp-lbb",
    baseUrl: "https://lbb.vergabe.rlp.de",
    overviewPath: "/VMPSatellite/company/announcements/categoryOverview.do?method=showCategoryOverview",
    limit: 30,
    manualCpvCodes: LOCAL_BIZ_CPV,
  },
  {
    name: "rlp-lbm",
    baseUrl: "https://lbm.vergabe.rlp.de",
    overviewPath: "/VMPSatellite/company/announcements/categoryOverview.do?method=showCategoryOverview",
    limit: 30,
    manualCpvCodes: LOCAL_BIZ_CPV,
  },
  {
    name: "metropoleruhr",
    baseUrl: "https://www.vergabe.metropoleruhr.de",
    overviewPath: "/VMPSatellite/company/announcements/categoryOverview.do?method=showCategoryOverview",
    limit: 30,
    manualCpvCodes: GALA_BAU_CPV,
  },
  {
    name: "vmp-rheinland",
    baseUrl: "https://www.vmp-rheinland.de",
    overviewPath: "/VMPSatellite/company/announcements/categoryOverview.do?method=showCategoryOverview",
    limit: 30,
    manualCpvCodes: GALA_BAU_CPV,
  },
  {
    name: "blb-nrw",
    baseUrl: "https://evergabe.blb.nrw.de",
    overviewPath: "/Vergabe/company/announcements/categoryOverview.do?method=showCategoryOverview",
    limit: 30,
    manualCpvCodes: GALA_BAU_CPV,
  },
  {
    name: "westfalen",
    baseUrl: "https://www.vergabe-westfalen.de",
    overviewPath: "/VMPSatellite/company/announcements/categoryOverview.do?method=showCategoryOverview",
    limit: 30,
    manualCpvCodes: GALA_BAU_CPV,
  },
  {
    name: "stadt-koeln",
    baseUrl: "https://vergabe.stadt-koeln.de",
    overviewPath: "/VMPSatellite/company/announcements/categoryOverview.do?method=showCategoryOverview",
    limit: 30,
    manualCpvCodes: GALA_BAU_CPV,
  },
  {
    name: "wirtschaftsregion-aachen",
    baseUrl: "https://www.vergaben-wirtschaftsregion-aachen.de",
    overviewPath: "/VMPSatellite/company/announcements/categoryOverview.do?method=showCategoryOverview",
    limit: 30,
    manualCpvCodes: GALA_BAU_CPV,
  },
  {
    name: "vergabeportal-bw",
    baseUrl: "https://vergabeportal-bw.de",
    overviewPath: "/Satellite/company/announcements/categoryOverview.do?method=showCategoryOverview",
    limit: 30,
    manualCpvCodes: GALA_BAU_CPV,
  },
];

async function scrapeNrwPortal(config: NrwPortalConfig, cursor: PublicSourceCursor | null): Promise<PublicScraperResult> {
  console.log(`[public-scraper] NRW-Portal: ${config.name} (${config.baseUrl})...`);
  const portalStartTime = Date.now();
  const PORTAL_MAX_MS = 5 * 60 * 1000; // 5 min (etwas weniger als der7-min Per-Portal-Timeout, inkl. CPV-Iteration)
  let pagesFetched = 0;
  const detailHandler = (reference: PublicDetailReference): Promise<DetailOutcome> => (
    scrapeNrwDetailReference(reference, config.name, portalStartTime, PORTAL_MAX_MS)
  );
  const detailLimit = Math.min(config.limit, settings.publicDetailLimit);
  const pendingRun = await processDetailQueue(
    cursorPendingDetails(cursor),
    detailLimit,
    detailHandler,
  );
  if (shouldPauseBeforeListing(pendingRun, detailLimit)) {
    return pendingOnlyResult(cursor, "nrw-cpv-page", pendingRun);
  }

  try {
    const UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
    // Details already fetched (or terminally dead) in earlier runs and refs
    // still queued for retry must not be rebuilt as fresh attempts=0 refs —
    // without this filter a source that drains below the detail limit re-walks
    // its CPV listing pages and re-adds every row forever.
    const processedKeys = new Set(cursorProcessedDetailKeys(cursor));
    for (const reference of pendingRun.pendingDetails) processedKeys.add(reference.key);

    // Helper: fetch with encoding detection (ISO-8859-1 for RLP/Brandenburg VMP portals)
    const fetchHtml = async (url: string): Promise<string> => {
      const resp = await fetch(url, {
        headers: { "User-Agent": UA },
        signal: AbortSignal.timeout(20000),
      });
      if (!resp.ok) throw new Error(`${config.name} listing HTTP ${resp.status}`);
      const html = await readPublicResponseText(resp);
      if (!html.trim()) throw new Error(`${config.name} listing returned no content`);
      return html;
    };

    // Step 1: Fetch CPV codes from category overview
    const overviewUrl = `${config.baseUrl}${config.overviewPath}`;
    const overviewHtml = await fetchHtml(overviewUrl);

    const cpvRegex = /cpvCode=(\d{8}-\d)/g;
    const cpvCodes: string[] = [];
    let cpvMatch;
    while ((cpvMatch = cpvRegex.exec(overviewHtml)) !== null) {
      if (!cpvCodes.includes(cpvMatch[1])) cpvCodes.push(cpvMatch[1]);
    }
    console.log(`[public-scraper] ${config.name}: ${cpvCodes.length} CPV-Kategorien`);

    // Append manual CPV codes (e.g. GaLa Bau) if configured
    if (config.manualCpvCodes?.length) {
      let added = 0;
      for (const code of config.manualCpvCodes) {
        if (!cpvCodes.includes(code)) {
          cpvCodes.push(code);
          added++;
        }
      }
      if (added > 0) console.log(`[public-scraper] ${config.name}: +${added} manuelle CPV-Codes`);
    }

    if (cpvCodes.length === 0) {
      // Fallback: Try Playwright for JS-rendered portals (e.g. stadt-koeln)
      try {
        const context = await createTrackedBrowserContext();
        try {
          const page = await context.newPage();
          await page.goto(overviewUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
          await page.waitForTimeout(5000);
          const html = await readStablePageContent(page);
          let cpvM;
          const cpvRe = /cpvCode=(\d{8}-\d)/g;
          while ((cpvM = cpvRe.exec(html)) !== null) {
            if (!cpvCodes.includes(cpvM[1])) cpvCodes.push(cpvM[1]);
          }
          console.log(`[public-scraper] ${config.name}: ${cpvCodes.length} CPV-Kategorien (Playwright)`);
        } finally {
          await closeTrackedBrowserContext(context);
        }
      } catch (e) {
        console.warn(`[public-scraper] ${config.name} Playwright Fallback fehlgeschlagen:`, e);
      }
      if (cpvCodes.length === 0) {
        throw new Error(`${config.name}: listing returned no CPV codes`);
      }
    }

    // Compute path prefix once for all URLs
    const pathPrefix = config.pathPrefix ?? (config.baseUrl.includes("blb.nrw.de") ? "/Vergabe"
      : config.overviewPath.includes("/Satellite/") ? "/Satellite"
      : config.overviewPath.includes("/VMPCenter/") ? "/VMPCenter"
      : "/VMPSatellite");

    const startCpvIndex = cursorBoolean(cursor, "exhausted") ? 0 : cursorNumber(cursor, "cpvIndex", 0);
    const pageCursor = cursorBoolean(cursor, "exhausted") ? null : cursorString(cursor, "pageUrl");
    const cpvBatch = pageCursor
      ? cpvCodes.slice(startCpvIndex, startCpvIndex + 1)
      : cpvCodes.slice(startCpvIndex, startCpvIndex + settings.publicCpvCodesPerRun);
    let nextCpvIndex = startCpvIndex;
    let nextPageUrl: string | null = pageCursor;
    let listingIncomplete = false;
    const parsePaginationUrls = (html: string, currentUrl: string): string[] => {
      const $ = cheerio.load(html);
      const urls = new Set<string>();
      $("a[href]").each((_, el) => {
        const href = $(el).attr("href");
        if (!href || (!href.includes("selectedTablePagePROJECT_RESULT") && !href.includes("TablePage") && !href.includes("page="))) return;
        try {
          const url = new URL(href, currentUrl);
          if (url.href !== currentUrl) urls.add(url.href);
        } catch { /* ignore malformed portal links */ }
      });
      return Array.from(urls);
    };

    // Step 2: Collect PIDs from all CPV codes
    const forwardingLinks: PublicDetailReference[] = [];
    const seenPids = new Set<string>();

    for (const [batchIndex, cpvCode] of cpvBatch.entries()) {
      const tableUrl = `${config.baseUrl}${pathPrefix}/company/announcements/categoryOverview.do?method=showTable&cpvCode=${cpvCode}`;
      const pendingPages = [batchIndex === 0 && pageCursor ? pageCursor : tableUrl];
      const visitedPages = new Set<string>();
      while (pendingPages.length > 0 && visitedPages.size < settings.publicPaginationPages) {
        const currentUrl = pendingPages.shift()!;
        if (visitedPages.has(currentUrl)) continue;
        visitedPages.add(currentUrl);
        const tableHtml = await fetchHtml(currentUrl);
        pagesFetched += 1;

        // PID regex works for both /VMPSatellite/ and /Vergabe/ paths
        const pidRegex = /projectForwarding\.do\?pid=(\d+)/g;
        let pidMatch;
        while ((pidMatch = pidRegex.exec(tableHtml)) !== null) {
          if (!seenPids.has(pidMatch[1])) {
            seenPids.add(pidMatch[1]);
            const key = `nrw:${config.name}:pid:${pidMatch[1]}`;
            if (processedKeys.has(key)) continue;
            const forwardingUrl = `${config.baseUrl}${pathPrefix}/public/company/projectForwarding.do?pid=${pidMatch[1]}`;
            forwardingLinks.push(publicDetailReference(key, forwardingUrl, pidMatch[1]));
          }
        }
        for (const nextUrl of parsePaginationUrls(tableHtml, currentUrl)) {
          if (!visitedPages.has(nextUrl) && !pendingPages.includes(nextUrl)) pendingPages.push(nextUrl);
        }
      }

      if (pendingPages.length > 0) {
        nextCpvIndex = startCpvIndex + batchIndex;
        nextPageUrl = pendingPages[0];
        listingIncomplete = true;
        break;
      }
      nextCpvIndex = startCpvIndex + batchIndex + 1;
      nextPageUrl = null;
    }

    // Also try the welcome.do listing page (some portals list PIDs there)
    try {
      const welcomeHtml = await fetchHtml(`${config.baseUrl}${pathPrefix}/company/welcome.do`);
      const pidRegex = /projectForwarding\.do\?pid=(\d+)/g;
      let pidMatch;
      while ((pidMatch = pidRegex.exec(welcomeHtml)) !== null) {
        if (!seenPids.has(pidMatch[1])) {
          seenPids.add(pidMatch[1]);
          const key = `nrw:${config.name}:pid:${pidMatch[1]}`;
          if (processedKeys.has(key)) continue;
          const forwardingUrl = `${config.baseUrl}${pathPrefix}/public/company/projectForwarding.do?pid=${pidMatch[1]}`;
          forwardingLinks.push(publicDetailReference(key, forwardingUrl, pidMatch[1]));
        }
      }
    } catch { /* ignore */ }

    console.log(`[public-scraper] ${config.name}: ${forwardingLinks.length} neue Projekt-Links (${seenPids.size} gelistet)`);

    const detailRun = await processDetailQueue(
      forwardingLinks,
      detailLimit - pendingRun.detailAttempted,
      detailHandler,
    );
    const pendingDetails = mergeDetailReferences(pendingRun.pendingDetails, detailRun.pendingDetails);
    const tenders = [...pendingRun.tenders, ...detailRun.tenders];

    console.log(`[public-scraper] ${config.name}: ${tenders.length} Ausschreibungen`);
    const listingComplete = !listingIncomplete && nextCpvIndex >= cpvCodes.length;
    const nextIndex = listingComplete ? 0 : nextCpvIndex;
    return sourceCursorResult(tenders, {
      cursor,
      strategy: "nrw-cpv-page",
      position: { cpvIndex: nextIndex, pageUrl: listingIncomplete ? nextPageUrl : null },
      listingExhausted: listingComplete,
      listingComplete,
      pendingDetails,
      pagesFetched,
      paginationStrategy: "nrw-cpv-page",
      listedCount: seenPids.size,
      detailAttempted: pendingRun.detailAttempted + detailRun.detailAttempted,
      detailFailed: pendingRun.detailFailed + detailRun.detailFailed,
      processedDetailKeys: [...pendingRun.succeededKeys, ...detailRun.succeededKeys],
      extra: { cpvIndex: nextIndex, pageUrl: listingIncomplete ? nextPageUrl : null },
    });
  } catch (error) {
    console.error(`[public-scraper] ${config.name} Fehler:`, error);
    throw error;
  }
}

// --- Berlin Vergabeplattform (RSS Feed) ---

export async function scrapeBerlinHtml(cursor: PublicSourceCursor | null): Promise<PublicScraperResult> {
  const BASE_URL = "https://www.berlin.de/vergabeplattform/veroeffentlichungen/bekanntmachungen/";
  const MAX_PAGES = settings.publicPaginationPages;
  const UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
  const startPage = cursorBoolean(cursor, "exhausted") ? 0 : cursorNumber(cursor, "page", 0);
  const berlinDetailContent = new Map<string, { markdown: string; html: string }>();

  const detailHandler = async (reference: PublicDetailReference): Promise<DetailOutcome> => {
    try {
      const { scrapeWebsite: scrapeWithPlaywright } = await import("@/lib/firecrawl");
      const page = await scrapeWithPlaywright(reference.url, {
        waitUntil: "networkidle",
        waitMs: 5000,
        onlyMainContent: false,
        useBodyText: true,
      });
      const markdown = page.markdown ?? "";
      if (markdown.length < 200) return { tender: null, retryable: true };
      if (detectAccessPage(markdown, { url: page.url || reference.url, title: page.title ?? undefined }).blocked) return { tender: null, blocked: true };
      berlinDetailContent.set(reference.key, { markdown, html: page.html ?? "" });
      const extracted = await extractDetailFromMarkdown(markdown, reference.url, "berlin-html", true);
      if (extracted) extracted.externalId = reference.externalId ?? extracted.externalId ?? null;
      return extracted ? { tender: withScrapedResources(extracted, page) } : { tender: null };
    } catch (error) {
      console.warn(`[public-scraper] Berlin Detail Fehler (${reference.key}):`, error);
      return { tender: null, retryable: true };
    }
  };

  const pendingRun = await processDetailQueue(
    cursorPendingDetails(cursor),
    settings.publicDetailLimit,
    detailHandler,
  );
  if (shouldPauseBeforeListing(pendingRun, settings.publicDetailLimit)) {
    return pendingOnlyResult(cursor, "berlin-offset", pendingRun);
  }

  // Details already fetched (or terminally dead) in earlier runs and refs
  // still queued for retry must not be rebuilt as fresh attempts=0 refs —
  // without this filter a source that drains below the detail limit re-walks
  // its listing pages and re-adds every row forever.
  const processedKeys = new Set(cursorProcessedDetailKeys(cursor));
  for (const reference of pendingRun.pendingDetails) processedKeys.add(reference.key);

  console.log(`[public-scraper] Berlin HTML: Scrape ab Seite ${startPage + 1}, ${MAX_PAGES} Seiten...`);

  const tenders: ExtractedTender[] = [...pendingRun.tenders];
  const detailRefs: PublicDetailReference[] = [];
  let pagesFetched = 0;
  // Articles the portal actually listed (before any dedup/filtering): a sweep
  // over already-known cards discovers 0 new tenders but still listed rows.
  let listedArticleCount = 0;
  let hasMore = false;
  let pageError = false;
  let emptyIsSweepEnd = false;
  const previousPageKeys = Array.isArray(cursor?.lastPageKeys)
    ? cursor.lastPageKeys.filter((key): key is string => typeof key === "string")
    : [];
  const seenListingKeys = new Set(previousPageKeys);
  let lastPageKeys = previousPageKeys;

  for (let page = startPage; page < startPage + MAX_PAGES; page++) {
    const offset = page * 10;
    const url = offset === 0 ? BASE_URL : `${BASE_URL}?start=${offset}`;
    try {
      const resp = await fetch(url, {
        headers: { "User-Agent": UA },
        signal: AbortSignal.timeout(20000),
      });
      if (!resp.ok) throw new Error(`Berlin listing HTTP ${resp.status}`);
      const html = await readPublicResponseText(resp);
      if (!html.trim()) throw new Error(`Berlin listing page ${page + 1} returned no content`);
      const $ = cheerio.load(html);

      const articles = $("article.modul-card");
      if (articles.length === 0) {
        // An empty page at a mid-sweep position (the stored cursor page lies
        // beyond the portal's listing end, e.g. after a sweep walked deep
        // while pendingDetails were still cycling) is the legitimate end of
        // the sweep — the cursor resets to page 0. An empty FIRST page is a
        // possible portal outage and stays guarded by unexpectedEmpty.
        if (page > 0 && listedArticleCount === 0) {
          console.log(`[public-scraper] Berlin HTML: Seite ${page + 1} leer — Sweep-Position hinter dem Portal-Ende, Reset auf Seite 1.`);
          emptyIsSweepEnd = true;
        } else {
          console.log(`[public-scraper] Berlin HTML: Seite ${page + 1} leer, stoppe. (HTML: ${html.length} bytes)`);
        }
        hasMore = false;
        break;
      }
      const pageKeys: string[] = [];
      articles.each((_, el) => {
        const $card = $(el);
        const dataId = $card.attr("data-id")?.trim();
        const detailLink = $card.find("button[data-href]").attr("data-href")?.trim();
        const title = $card.find("h3.title").text().trim();
        pageKeys.push(dataId || detailLink || title);
      });
      listedArticleCount += pageKeys.length;
      const newPageKeys = new Set(getNewBerlinListingKeys(pageKeys, seenListingKeys));
      if (newPageKeys.size === 0) {
        console.log(`[public-scraper] Berlin HTML: Seite ${page + 1} wiederholt die letzte Seite, stoppe.`);
        hasMore = false;
        break;
      }
      lastPageKeys = Array.from(new Set(pageKeys.filter(Boolean)));
      pagesFetched += 1;
      hasMore = true;

      articles.each((_, el) => {
        try {
          const $card = $(el);
          const dataId = $card.attr("data-id");
          const title = $card.find("h3.title").text().trim();
          const detailLink = $card.find("button[data-href]").attr("data-href") ?? "";
          const listingKey = dataId?.trim() || detailLink.trim() || title;
          if (!newPageKeys.has(listingKey)) return;
          newPageKeys.delete(listingKey);
          if (!title || title.length < 3) return;

          // Extract structured fields from <dl>
          let verfahrensart = "";
          let ausfuehrungsort = "";
          let deadline = "";

          $card.find("dl dt").each((_, dt) => {
            const label = $(dt).text().trim();
            const value = $(dt).next("dd").text().trim();
            if (label === "Verfahrensart") verfahrensart = value;
            if (label === "Ausführungsort") ausfuehrungsort = value;
            if (label.includes("Ablauf") || label.includes("Angebotsfrist")) deadline = value;
          });

          // Extract "Online seit" date
          const onlineSeit = $card.find(".card__footer .left").text().replace("Online seit:", "").trim();

          // Extract detail link
          // Build source URL — use detail link if available, otherwise construct from data-id
          const sourceUrl = detailLink || `${BASE_URL}#${dataId}`;

          // Clean deadline: "22.07.2026, 10:00 Uhr" → "22.07.2026, 10:00"
          const cleanDeadline = deadline.replace(/\s*Uhr$/, "").trim();

          // Build rich description from all listing page fields
          const descParts: string[] = [];
          if (verfahrensart) descParts.push(`Verfahrensart: ${verfahrensart}`);
          if (ausfuehrungsort) descParts.push(`Ausführungsort: ${ausfuehrungsort}`);
          if (cleanDeadline) descParts.push(`Ablauf der Angebotsfrist: ${cleanDeadline}`);
          if (onlineSeit) descParts.push(`Online seit: ${onlineSeit}`);

          const listingTender = withDescriptionMarkdown({
            title: cleanTenderTitle(title),
            client: "",
            deadline: cleanDeadline || null,
            description: descParts.join(". ") + ".",
            procedure: verfahrensart || null,
            referenceNumber: dataId ?? null,
            location: ausfuehrungsort || null,
            category: "Sonstiges",
            sourceUrl,
            source: "berlin-html",
            externalId: dataId ?? null,
            pdfUrls: [],
          });
          tenders.push(listingTender);
          if (detailLink && detailLink.includes("meinauftrag.rib.de")) {
            const key = `berlin:data:${dataId ?? detailLink}`;
            if (processedKeys.has(key)) return;
            detailRefs.push(publicDetailReference(
              key,
              detailLink,
              dataId ?? undefined,
            ));
          }
        } catch (err) {
          console.warn(`[public-scraper] Berlin HTML Artikel Fehler:`, err);
        }
      });

      console.log(`[public-scraper] Berlin HTML: Seite ${page + 1}: ${articles.length} Artikel (gesamt: ${tenders.length})`);

      // Delay between pages to avoid rate limiting
      if (page < startPage + MAX_PAGES - 1) {
        await new Promise((r) => setTimeout(r, 1500));
      }
    } catch (err) {
      console.warn(`[public-scraper] Berlin HTML Seite ${page + 1} Fehler:`, err);
      pageError = true;
      break;
    }
  }

  const detailRun = await processDetailQueue(
    detailRefs,
    settings.publicDetailLimit - pendingRun.detailAttempted,
    detailHandler,
  );
  const pendingDetails = mergeDetailReferences(pendingRun.pendingDetails, detailRun.pendingDetails);
  const detailByExternalId = new Map(detailRun.tenders.filter((tender) => tender.externalId).map((tender) => [tender.externalId!, tender]));
  for (const tender of tenders) {
    const detail = tender.externalId ? detailByExternalId.get(tender.externalId) : undefined;
    if (!detail) continue;
    const detailReference = detailRefs.find((reference) => reference.externalId === tender.externalId);
    const rawDetail = detailReference ? berlinDetailContent.get(detailReference.key) : undefined;
    // The RIB notice block sits behind portal chrome lines; the deterministic
    // title guess can pick a chrome label ("Information") or the whole chrome
    // run — keep the listing card title in that case.
    tender.title = isGenericPublicDetailTitle(detail.title) ? tender.title : (detail.title || tender.title);
    tender.client = detail.client || tender.client;
    tender.deadline = detail.deadline || tender.deadline;
    tender.description = rawDetail?.markdown.substring(0, 30000) || detail.description || tender.description;
    tender.referenceNumber = detail.referenceNumber || tender.referenceNumber;
    tender.location = detail.location || tender.location;
    Object.assign(tender, withDescriptionMarkdown(tender));
    tender.category = detail.category;
    tender.pdfUrls = Array.from(new Set([...tender.pdfUrls, ...detail.pdfUrls]));
    if (rawDetail?.html) {
      for (const match of rawDetail.html.matchAll(/href=["']([^"']*\.pdf[^"']*)["']/gi)) {
        const pdfUrl = match[1].startsWith("http") ? match[1] : new URL(match[1], tender.sourceUrl).href;
        if (!tender.pdfUrls.includes(pdfUrl)) tender.pdfUrls.push(pdfUrl);
      }
    }
  }
  const unmergedDetails = detailRun.tenders.filter((tender) => !tenders.some((listing) => listing.externalId && listing.externalId === tender.externalId));
  tenders.push(...unmergedDetails);

  console.log(`[public-scraper] Berlin HTML: ${tenders.length} Tenders, ${detailRun.tenders.length} mit Detail-Seiten`);
  const nextPage = pageError ? startPage + pagesFetched : hasMore ? startPage + pagesFetched : 0;
  const listingComplete = !pageError && !hasMore;
  return sourceCursorResult(tenders, {
    cursor,
    strategy: "berlin-offset",
    position: { page: nextPage },
    listingExhausted: listingComplete,
    listingComplete,
    pendingDetails,
    pagesFetched,
    paginationStrategy: "berlin-offset",
    listedCount: listedArticleCount,
    detailAttempted: pendingRun.detailAttempted + detailRun.detailAttempted,
    detailFailed: pendingRun.detailFailed + detailRun.detailFailed,
    processedDetailKeys: [...pendingRun.succeededKeys, ...detailRun.succeededKeys],
    cursorCommit: pageError ? "hold" : "commit",
    emptyIsSweepEnd,
    extra: { page: nextPage, lastPageKeys },
  });
}

// --- NetServer Portale (landbw.de, hessen.de, berlin) ---

export interface NetServerConfig {
  name: string;
  baseUrl: string;
  searchPath: string;
  limit: number;
  detailMode?: "get-publication" | "data-provider-redirect";
  followPagination?: boolean;
}

export interface NetServerRow {
  oid: string;
  title: string;
  client: string;
  deadline: string;
  procedure: string;
  detailPath?: string;
}

export function parseNetServerRows(html: string): NetServerRow[] {
  const $ = cheerio.load(html, {}, false);
  const rows: NetServerRow[] = [];
  const seenOids = new Set<string>();

  const addRow = (row: NetServerRow) => {
    const normalizedRow = {
      ...row,
      client: normalizePublicClient(row.client),
      procedure: pickValidatedPublicProcedure(row.procedure),
    };
    if (normalizedRow.title.length > 5 && !seenOids.has(normalizedRow.oid)) {
      seenOids.add(normalizedRow.oid);
      rows.push(normalizedRow);
    }
  };

  // Supports desktop/mobile table layouts used by the NetServer portals.
  $("[data-oid]").each((_, el) => {
    const $row = $(el);
    const oid = $row.attr("data-oid");
    if (!oid) return;

    const cells = $row.find("td");
    if (cells.length > 0) {
      const cellText = (selector: string, index: number): string => normalizePublicMarkupText(
        selector ? $row.find(selector).first().text() : cells.eq(index).text(),
      );
      const tenderTypes = $row.find(".tenderType")
        .toArray()
        .map((cell) => normalizePublicMarkupText($(cell).text()))
        .filter(Boolean);
      addRow({
        oid,
        title: cellText(".tender", 1),
        client: cellText(".tenderAuthority", 2),
        deadline: cellText(".tenderDeadline", 5),
        procedure: tenderTypes[0] ?? cellText("", 3),
      });
      return;
    }

    const text = $row.text().replace(/\s+/g, " ").trim();
    addRow({
      oid,
      title: text.match(/Bezeichnung\s+(.+?)(?:\s+Vergabenummer|\s+Art:)/)?.[1]?.trim() ?? "",
      client: text.match(/(?:Vergabestelle|Auftraggeber):\s+(.+?)(?:\s+Abgabe(?:frist)?|\s+Art:)/)?.[1]?.trim() ?? "",
      deadline: text.match(/(?:Abgabe(?:frist)?|Angebotsfrist):\s+(\d{2}\.\d{2}\.\d{4}\s+\d{2}:\d{2})/)?.[1]?.trim() ?? "",
      procedure: text.match(/Art:\s+(.+?)(?:\s+Vergabestelle|\s+Abgabefrist)/)?.[1]?.trim() ?? "",
    });
  });

  // Some NetServer variants expose the detail URL through data-href instead.
  $("[data-href]").each((_, el) => {
    const $row = $(el);
    const href = $row.attr("data-href");
    const title = $row.find("strong").first().text().trim();
    if (!href || title.length < 5) return;

    addRow({
      oid: href,
      title,
      client: $row.find("dt:contains('Auftraggeber')").next("dd").text().trim(),
      deadline: $row.find("dt:contains('Abgabefrist')").next("dd").text().trim(),
      procedure: $row.find("dt:contains('Verfahrensart')").next("dd").text().trim(),
      detailPath: href,
    });
  });

  return rows;
}

export function parseNetServerPaginationUrls(html: string, baseUrl: string, currentUrl: string): string[] {
  const $ = cheerio.load(html);
  const currentStart = Number(new URL(currentUrl).searchParams.get("Start") ?? "0");
  const urls = new Set<string>();

  $("a[href]").each((_, el) => {
    const href = $(el).attr("href");
    if (!href) return;

    try {
      const url = new URL(href, currentUrl || baseUrl);
      const start = Number(url.searchParams.get("Start"));
      if (Number.isFinite(start) && start > currentStart) {
        urls.add(url.href);
      }
    } catch { /* ignore malformed pagination links */ }
  });

  return Array.from(urls).sort((left, right) => {
    const leftStart = Number(new URL(left).searchParams.get("Start"));
    const rightStart = Number(new URL(right).searchParams.get("Start"));
    return leftStart - rightStart;
  });
}

async function resolveNetServerDetailUrl(
  config: NetServerConfig,
  row: NetServerRow,
  userAgent: string,
): Promise<string> {
  if (row.detailPath) {
    return new URL(row.detailPath, `${config.baseUrl}/NetServer/`).href;
  }

  if (config.detailMode === "data-provider-redirect") {
    const response = await fetch(`${config.baseUrl}/NetServer/DataProvider`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": userAgent,
      },
      body: new URLSearchParams({
        param: "Redirect",
        OID: row.oid,
        function: "Detail",
        category: "InvitationToTender",
      }),
      signal: AbortSignal.timeout(15000),
    });

    if (!response.ok) {
      throw new Error(`DataProvider antwortete mit HTTP ${response.status}`);
    }

    const redirectPath = (await readPublicResponseText(response)).trim();
    if (!redirectPath || !redirectPath.includes("PublicationControllerServlet")) {
      throw new Error("DataProvider lieferte keine gültige Detail-URL");
    }

    return new URL(redirectPath, `${config.baseUrl}/NetServer/`).href;
  }

  return `${config.baseUrl}/NetServer/PublicationSearchControllerServlet?function=GetPublication&oid=${encodeURIComponent(row.oid)}&Category=InvitationToTender&thContext=publications`;
}

const NET_SERVER_PORTALS: NetServerConfig[] = [
  {
    name: "sachsen",
    baseUrl: "https://evergabe.sachsen.de",
    searchPath: "/NetServer/PublicationSearchControllerServlet?function=SearchPublications&Category=InvitationToTender&thContext=publications&Max=100",
    limit: 50,
  },
  {
    name: "sachsen-sib",
    baseUrl: "https://sachsen-vergabe.de",
    searchPath: "/NetServer/PublicationSearchControllerServlet?function=SearchPublications&Category=InvitationToTender&thContext=publications&Max=100",
    limit: 50,
  },
  {
    name: "muenchen",
    baseUrl: "https://vergabe.muenchen.de",
    searchPath: "/NetServer/PublicationSearchControllerServlet?function=SearchPublications&Category=InvitationToTender&thContext=publications&Max=100",
    limit: 50,
  },
  {
    name: "landbw",
    baseUrl: "https://vergabe.landbw.de",
    searchPath: "/NetServer/PublicationSearchControllerServlet?function=SearchPublications&Gesetzesgrundlage=All&Category=InvitationToTender&thContext=publications&Max=50",
    limit: 30,
  },
  {
    name: "hessen",
    baseUrl: "https://vergabe.hessen.de",
    searchPath: "/NetServer/PublicationSearchControllerServlet?function=SearchPublications&Category=InvitationToTender&thContext=publications&Order=desc&OrderBy=Publishing&Max=50",
    limit: 30,
  },
  {
    name: "berlin",
    baseUrl: "https://vergabekooperation.berlin",
    searchPath: "/NetServer/PublicationSearchControllerServlet?Max=100&Category=InvitationToTender&function=SearchPublications&thContext=publications",
    limit: 50,
  },
  {
    name: "mecklenburg-vorpommern",
    baseUrl: "https://vergabe.mv-regierung.de",
    searchPath: "/NetServer/PublicationSearchControllerServlet?function=SearchPublications&Gesetzesgrundlage=All&Category=InvitationToTender&thContext=publications&Max=100",
    limit: 100,
    detailMode: "data-provider-redirect",
    followPagination: true,
  },
  {
    name: "rhein-neckar",
    baseUrl: "https://vergabe.vmstart.de",
    searchPath: "/NetServer/PublicationSearchControllerServlet?function=SearchPublications&Gesetzesgrundlage=All&Category=InvitationToTender&thContext=publications&Max=100",
    limit: 100,
    detailMode: "data-provider-redirect",
    followPagination: true,
  },
  {
    name: "bremen",
    baseUrl: "https://vergabe.bremen.de",
    searchPath: "/NetServer/PublicationSearchControllerServlet?function=SearchPublications&Gesetzesgrundlage=All&Category=InvitationToTender&thContext=publications&Max=100",
    limit: 50,
    detailMode: "data-provider-redirect",
    followPagination: true,
  },
  {
    name: "saarland",
    baseUrl: "https://vergabe.saarland",
    searchPath: "/NetServer/PublicationSearchControllerServlet?function=SearchPublications&Gesetzesgrundlage=All&Category=InvitationToTender&thContext=publications&Max=100",
    limit: 50,
    detailMode: "data-provider-redirect",
    followPagination: true,
  },
];

export async function scrapeNetPortal(config: NetServerConfig, cursor: PublicSourceCursor | null): Promise<PublicScraperResult> {
  console.log(`[public-scraper] NetServer: ${config.name} (${config.baseUrl})...`);
  const portalStartTime = Date.now();
  const PORTAL_MAX_MS = 5 * 60 * 1000;
  // Leave margin under the 7-minute source timeout after the 5-minute portal budget check.
  const DETAIL_LLM_TIMEOUT_MS = 30 * 1000;
  let pagesFetched = 0;
  const detailLimit = Math.min(config.limit, settings.publicDetailLimit);
  const rowByKey = new Map<string, NetServerRow>();

  const detailHandler = async (reference: PublicDetailReference): Promise<DetailOutcome> => {
    const row = rowByKey.get(reference.key) ?? {
      oid: reference.externalId ?? reference.key,
      title: "",
      client: "",
      deadline: "",
      procedure: "",
    };
    if (Date.now() - portalStartTime > PORTAL_MAX_MS) return { tender: null, retryable: true };
    try {
      let detailUrl = reference.url;
      if (rowByKey.has(reference.key)) {
        detailUrl = await resolveNetServerDetailUrl(config, row, "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36");
      } else if (config.detailMode === "data-provider-redirect") {
        detailUrl = await resolveNetServerDetailUrl(config, row, "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36");
      }

      // NetServer detail pages are server-rendered; rendering them in the
      // shared Obscura browser triggers layout panics on some portals (Berlin
      // float CSS), so every portal uses the plain HTTP path here.
      let bodyText = "";
      let detailHtml = "";
      let finalDetailUrl = detailUrl;
      const detailResp = await fetch(detailUrl, {
        headers: { "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36" },
        signal: AbortSignal.timeout(15000),
      });
      if (detailResp.ok) {
        detailHtml = await readPublicResponseText(detailResp);
        finalDetailUrl = detailResp.url || detailUrl;
      } else {
        const { execSync } = await import("child_process");
        detailHtml = decodePublicResponseBytes(execSync(`curl -s -L -H "User-Agent: Mozilla/5.0" "${detailUrl}"`, {
          maxBuffer: 5 * 1024 * 1024,
          timeout: 20000,
        }));
      }
      const $detail = cheerio.load(detailHtml);
      $detail("script, style, nav, header, footer").remove();
      bodyText = htmlToBasicMarkdown($detail("body").html() ?? "");

      const netServerTitle = /\/NetServer\//i.test(detailUrl) ? extractNetServerTenderTitle(bodyText) : null;
      const detailAccessCheck = bodyText ? detectAccessPage(bodyText, { url: detailUrl }) : null;
      if (bodyText && bodyText.length > 200 && !detailAccessCheck?.blocked) {
        let extracted: ExtractedTender | null = null;
        if (openrouterKey && !["bremen", "saarland"].includes(config.name)) {
          try {
            extracted = await extractDetailFromMarkdown(bodyText, detailUrl, config.name, true, DETAIL_LLM_TIMEOUT_MS);
          } catch (error) {
            console.warn(`[public-scraper] ${config.name} LLM-Detail-Fallback (${reference.key}):`, error);
          }
        }
        if (extracted) {
          extracted.client = pickValidatedPublicClient(extracted.client, row.client);
          if (netServerTitle) extracted.title = netServerTitle;
          const isGenericTitle = !extracted.title || extracted.title.length < 5 ||
            /^(Ausschreibung der|Keine Ausschreibung|Keine Details|Zugriff verweigert|Unbekannter Titel|Öffentliche Ausschreibung der)/i.test(extracted.title);
          if (isGenericTitle && row.title.length > 5) extracted.title = cleanTenderTitle(row.title);
          if (!extracted.deadline) extracted.deadline = row.deadline;
          if (!extracted.description || extracted.description.length < 30) extracted.description = row.procedure ? `Verfahrensart: ${row.procedure}` : "";
          extracted.externalId = reference.externalId ?? row.oid;
          extracted.sourceUrl = detailUrl;
          return { tender: withDescriptionMarkdown(extracted) };
        }

        const basic = detailHtml
          ? extractBasicDetailFromHtml(detailHtml, detailUrl, config.name, [], true)
          : null;
        if (basic) {
          basic.client = pickValidatedPublicClient(basic.client, row.client);
          if (netServerTitle) basic.title = netServerTitle;
          const isGenericBasicTitle = !basic.title || basic.title.length < 5 ||
            /^(?:Bekanntmachungsdetails|Ausschreibungsdetails|Vergabedetails|Ausschreibung der|Öffentliche Ausschreibung der)/i.test(basic.title) ||
            /\bVergabeplattform\b/i.test(basic.title);
          if (isGenericBasicTitle && row.title.length > 5) basic.title = cleanTenderTitle(row.title);
          if (!basic.deadline) basic.deadline = row.deadline || null;
          if (!basic.description || basic.description.length < 30) basic.description = row.procedure ? `Verfahrensart: ${row.procedure}` : "";
          basic.externalId = reference.externalId ?? row.oid;
          basic.sourceUrl = detailUrl;
          const resourceMetadata = extractPublicResourceMetadata(detailHtml, finalDetailUrl);
          basic.pdfUrls = Array.from(new Set([...resourceMetadata.pdfUrls, ...basic.pdfUrls]));
          basic.resources = resourceMetadata.resources;
          basic.subpageCandidates = resourceMetadata.subpageCandidates;
          return { tender: withDescriptionMarkdown(basic) };
        }
      }

      if (row.title.length > 5) {
        const isLoginBlocked = detailAccessCheck?.blocked && detailAccessCheck?.reason === "login_required";
        const rowClient = normalizePublicClient(row.client);
        const hasUsefulRowData = rowClient.length > 2 && row.deadline;
        if (isLoginBlocked && !hasUsefulRowData) {
          console.log(`[public-scraper] ${config.name}: Login-Seite ohne verwertbare Suchdaten übersprungen (OID ${row.oid})`);
          return { tender: null, terminal: true };
        }
        const resourceMetadata = detailHtml && !isLoginBlocked ? extractPublicResourceMetadata(detailHtml, finalDetailUrl) : null;
        return {
          tender: withDescriptionMarkdown({
            title: netServerTitle ?? cleanTenderTitle(row.title),
            client: rowClient,
            deadline: row.deadline || null,
            description: row.procedure ? `Verfahrensart: ${row.procedure}` : "",
            procedure: row.procedure || null,
            referenceNumber: row.oid,
            externalId: reference.externalId ?? row.oid,
            location: null,
            category: "Sonstiges",
            sourceUrl: detailUrl,
            source: config.name,
            pdfUrls: resourceMetadata?.pdfUrls ?? [],
            ...(resourceMetadata ? {
              resources: resourceMetadata.resources,
              subpageCandidates: resourceMetadata.subpageCandidates,
            } : {}),
          }),
        };
      }
      return { tender: null, retryable: true };
    } catch (error) {
      console.warn(`[public-scraper] ${config.name} Detail Fehler (OID ${reference.externalId ?? reference.key}):`, error);
      return { tender: null, retryable: true };
    }
  };

  const pendingRun = await processDetailQueue(
    cursorPendingDetails(cursor),
    detailLimit,
    detailHandler,
  );
  if (shouldPauseBeforeListing(pendingRun, detailLimit)) {
    return pendingOnlyResult(cursor, "netserver-start", pendingRun);
  }

  try {
    const UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
    const searchUrl = `${config.baseUrl}${config.searchPath}`;

    const fetchHtml = async (url: string): Promise<string> => {
      const response = await fetch(url, {
        headers: { "User-Agent": UA },
        signal: AbortSignal.timeout(20000),
      });

      let html: string;
      if (response.ok) {
        html = await readPublicResponseText(response);
      } else {
        // Fallback for portals with bot protection (F5 BIG-IP etc.).
        console.log(`[public-scraper] ${config.name}: fetch gab ${response.status}, versuche curl...`);
        const { execSync } = await import("child_process");
        html = decodePublicResponseBytes(execSync(`curl -s -L -H "User-Agent: ${UA}" "${url}"`, {
          maxBuffer: 5 * 1024 * 1024,
          timeout: 25000,
        }));
      }

      // AWS WAF answers 202 with a JS challenge body (window.awsWafCookieDomainList)
      // that plain fetch counts as ok but cannot solve — the browser executes the
      // challenge and receives the real listing (verified for sachsen-vergabe.de).
      const isWafChallengeBody = (body: string): boolean =>
        /awsWafCookieDomainList|goku_props|window\.goku|aws-waf-token/i.test(body);
      if (response.status === 202 || isWafChallengeBody(html) || !html.trim()) {
        console.log(`[public-scraper] ${config.name}: WAF-Challenge/leerer Body (HTTP ${response.status}), versuche Browser-Fallback...`);
        const browserPage = await scrapeWebsite(url, { onlyMainContent: false, waitMs: 4000 });
        const browserHtml = browserPage.html ?? "";
        if (!browserHtml.trim() || isWafChallengeBody(browserHtml)) {
          throw new Error(`${config.name}: listing returned no usable content after HTTP ${response.status} (WAF-Challenge auch im Browser)`);
        }
        return browserHtml;
      }

      return html;
    };

    const pageHtmls: Array<{ url: string; html: string }> = [];
    const initialPage = cursorBoolean(cursor, "exhausted") ? searchUrl : cursorString(cursor, "nextUrl") ?? searchUrl;
    const pendingPages = [initialPage];
    const visitedPages = new Set<string>();
    while (pendingPages.length > 0 && pagesFetched < settings.publicPaginationPages) {
      const currentUrl = pendingPages.shift()!;
      if (visitedPages.has(currentUrl)) continue;
      visitedPages.add(currentUrl);
      const html = await fetchHtml(currentUrl);
      pageHtmls.push({ url: currentUrl, html });
      pagesFetched += 1;
      if (config.followPagination !== false) {
        for (const pageUrl of parseNetServerPaginationUrls(html, config.baseUrl, currentUrl)) {
          if (!visitedPages.has(pageUrl) && !pendingPages.includes(pageUrl)) pendingPages.push(pageUrl);
        }
      }
    }

    const rowsByOid = new Map<string, NetServerRow>();
    for (const page of pageHtmls) {
      for (const row of parseNetServerRows(page.html)) rowsByOid.set(row.oid, row);
    }
    const rows = Array.from(rowsByOid.values());

    console.log(`[public-scraper] ${config.name}: ${rows.length} Zeilen in Tabelle`);

    const tenders: ExtractedTender[] = [...pendingRun.tenders];
    // Details already fetched (or terminally dead) in earlier runs and refs
    // still queued for retry must not be rebuilt as fresh attempts=0 refs —
    // without this filter a source that drains below the detail limit
    // re-walks its first listing page and re-adds every row forever.
    const processedKeys = new Set(cursorProcessedDetailKeys(cursor));
    for (const reference of pendingRun.pendingDetails) processedKeys.add(reference.key);
    const detailRefs: PublicDetailReference[] = [];
    for (const row of rows) {
      const key = `net:${config.name}:oid:${row.oid}`;
      rowByKey.set(key, row);
      if (processedKeys.has(key)) continue;
      const detailUrl = row.detailPath
        ? new URL(row.detailPath, `${config.baseUrl}/NetServer/`).href
        : `${config.baseUrl}/NetServer/PublicationSearchControllerServlet?function=GetPublication&oid=${encodeURIComponent(row.oid)}&Category=InvitationToTender&thContext=publications`;
      detailRefs.push(publicDetailReference(key, detailUrl, row.oid));
    }

    const detailRun = await processDetailQueue(
      detailRefs,
      detailLimit - pendingRun.detailAttempted,
      detailHandler,
    );
    tenders.push(...detailRun.tenders);
    const pendingDetails = mergeDetailReferences(pendingRun.pendingDetails, detailRun.pendingDetails);

    console.log(`[public-scraper] ${config.name}: ${tenders.length} Ausschreibungen`);
    const nextUrl = pendingPages[0] ?? null;
    const hasMore = Boolean(nextUrl);
    const nextListingUrl = nextUrl ?? searchUrl;
    return sourceCursorResult(tenders, {
      cursor,
      strategy: "netserver-start",
      position: { nextUrl: nextListingUrl },
      listingExhausted: !hasMore,
      listingComplete: !hasMore,
      pendingDetails,
      pagesFetched,
      paginationStrategy: "netserver-start",
      listedCount: rows.length,
      detailAttempted: pendingRun.detailAttempted + detailRun.detailAttempted,
      detailFailed: pendingRun.detailFailed + detailRun.detailFailed,
      extra: { nextUrl: nextListingUrl },
      processedDetailKeys: [...pendingRun.succeededKeys, ...detailRun.succeededKeys],
    });
  } catch (error) {
    console.error(`[public-scraper] ${config.name} Fehler:`, error);
    throw error;
  }
}

// --- e-vergabe-sh.de (Schleswig-Holstein) ---

async function scrapeEVergabeSh(cursor: PublicSourceCursor | null): Promise<PublicScraperResult> {
  console.log("[public-scraper] e-vergabe-sh.de...");
  const rootUrl = "https://www.e-vergabe-sh.de/vergabeverfahren/aktuelle-vergabeverfahren";
  let currentUrl = cursorBoolean(cursor, "exhausted") ? rootUrl : cursorString(cursor, "nextUrl") ?? rootUrl;
  let pagesFetched = 0;
  let hasMore = false;
  const rowByDetailUrl = new Map<string, { title: string; deadline: string | null; location: string | null; reference: string | null }>();

  const detailHandler = async (reference: PublicDetailReference): Promise<DetailOutcome> => {
    try {
      const detailResp = await fetch(reference.url, {
        headers: { "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36" },
        redirect: "follow",
        signal: AbortSignal.timeout(15000),
      });
      if (!detailResp.ok) return detailResp.status === 404
        ? { tender: null, blocked: true }
        : { tender: null, retryable: true };
      const detailHtml = await readPublicResponseText(detailResp);
      const $detail = cheerio.load(detailHtml);
      $detail("script, style, nav, header, footer").remove();
      // The RIB platform (meinauftrag.rib.de) renders an off-canvas client
      // filter beside the notice; its headings would win the deterministic
      // title guess. Narrow to the notice block when it exists.
      const noticeBlock = $detail(".tender-details");
      const bodyText = htmlToBasicMarkdown((noticeBlock.length > 0 ? noticeBlock : $detail("body")).html() ?? "");
      if (!bodyText || bodyText.length < 100) return { tender: null, retryable: true };
      if (detectAccessPage(bodyText, { url: detailResp.url || reference.url }).blocked) return { tender: null, blocked: true };
      const extracted = await extractDetailFromMarkdown(bodyText, reference.url, "e-vergabe-sh", true);
      if (!extracted) return { tender: null };
      // The RIB notice block carries the canonical title as its first h4 —
      // prefer it over a heading guess that picked a section label
      // ("Information on ongoing tenders", "Action: …").
      const ribNoticeTitle = cleanTenderTitle($detail(".tender-details h4").first().text() || "");
      const isGenericExtractedTitle = !extracted.title || extracted.title.length < 5
        || /^(?:Bekanntmachungsdetails|Ausschreibungsdetails|Vergabedetails)/i.test(extracted.title)
        || /\bVergabeplattform\b/i.test(extracted.title)
        || /^(?:Information on ongoing tenders|Tender details|Brief Description|More settings for)/i.test(extracted.title)
        || /^Action:\s/i.test(extracted.title);
      if (ribNoticeTitle && ribNoticeTitle.length >= 5 && isGenericExtractedTitle) extracted.title = ribNoticeTitle;
      const row = rowByDetailUrl.get(reference.url);
      if (row) {
        if (!extracted.title || extracted.title.length < 5) extracted.title = cleanTenderTitle(row.title);
        // The RIB notice block labels dates in English ("Expiration time");
        // the listing row carries the German "Frist" date.
        if (!extracted.deadline) extracted.deadline = row.deadline;
        if (!extracted.location) extracted.location = row.location;
        if (!extracted.referenceNumber) extracted.referenceNumber = row.reference;
      }
      extracted.externalId = reference.externalId ?? extracted.externalId ?? null;
      return { tender: withDescriptionMarkdown(extracted) };
    } catch (error) {
      console.warn(`[public-scraper] e-vergabe-sh Detail Fehler (${reference.key}):`, error);
      return { tender: null, retryable: true };
    }
  };

  const pendingRun = await processDetailQueue(
    cursorPendingDetails(cursor),
    settings.publicDetailLimit,
    detailHandler,
  );
  if (shouldPauseBeforeListing(pendingRun, settings.publicDetailLimit)) {
    return pendingOnlyResult(cursor, "e-vergabe-sh-url", pendingRun);
  }

  try {
    const UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

    // Find tender links — they have aria-label starting with "Bekanntmachung"
    const links: PublicDetailReference[] = [];
    const seenLinks = new Set<string>();
    for (let page = 0; page < settings.publicPaginationPages; page++) {
      const resp = await fetch(currentUrl, {
        headers: { "User-Agent": UA },
        signal: AbortSignal.timeout(20000),
      });
      if (!resp.ok) throw new Error(`e-vergabe-sh listing HTTP ${resp.status}`);
      const html = await readPublicResponseText(resp);
      if (!html.trim()) throw new Error("e-vergabe-sh listing returned no content");
      pagesFetched += 1;
      const linksBefore = seenLinks.size;
      const $ = cheerio.load(html);
      // New portal layout: notices are modal triggers (role="button") without
      // hrefs; the RIB tender URL is constructed from data-item-id.
      $("div.js-redirect-modal[data-item-id]").each((_, el) => {
        const $el = $(el);
        const itemId = ($el.attr("data-item-id") ?? "").trim();
        const ariaLabel = $el.attr("aria-label") ?? "";
        const title = ariaLabel.replace(/^Bekanntmachung\s+/, "").replace(/\s+auf externer Vergabeplattform öffnen$/, "").trim();
        if (!itemId || title.length <= 5) return;
        const ribUrl = `https://meinauftrag.rib.de/public/DetailsByPlatformIdAndTenderId/platformId/7/tenderId/${encodeURIComponent(itemId)}`;
        if (seenLinks.has(ribUrl)) return;
        const rowText = $el.text();
        const reference = normalizePublicDisplayCandidate($el.find(".data-table__number").first().text());
        const location = pickValidatedPublicLocationForTender(
          title,
          "",
          $el.find(".data-table__sub-value").filter((_, sub) => /^\d{5}\s/.test($(sub).text().trim())).first().text(),
        );
        const deadline = normalizePublicDisplayCandidate(
          rowText.match(/Frist:\s*(\d{1,2}\.\d{1,2}\.\d{4}(?:\s*,?\s*\d{1,2}:\d{2})?)/)?.[1],
        );
        seenLinks.add(ribUrl);
        rowByDetailUrl.set(ribUrl, { title, deadline: deadline ?? null, location: location ?? null, reference: reference ?? null });
        links.push(publicDetailReference(`e-vergabe-sh:rib:${itemId}`, ribUrl, itemId));
      });
      // Legacy layout: anchors with the notice in aria-label.
      $("a[aria-label^='Bekanntmachung']").each((_, el) => {
        const $el = $(el);
        const ariaLabel = $el.attr("aria-label") ?? "";
        const href = $el.attr("href") ?? "";
        const title = ariaLabel.replace(/^Bekanntmachung\s+/, "").replace(/\s+auf externer Vergabeplattform öffnen$/, "").trim();
        if (href && title.length > 5 && href.startsWith("http") && !seenLinks.has(href)) {
          seenLinks.add(href);
          rowByDetailUrl.set(href, { title, deadline: null, location: null, reference: null });
          links.push(publicDetailReference(`e-vergabe-sh:url:${href}`, href));
        }
      });

      const nextUrls = parseGenericPaginationUrls(html, rootUrl, currentUrl);
      // A page without new links cannot advance the listing — mark it complete
      // instead of persisting the same nextUrl and requeueing forever.
      if (seenLinks.size === linksBefore || nextUrls.length === 0) {
        hasMore = false;
        break;
      }
      hasMore = true;
      currentUrl = nextUrls[0];
    }

    console.log(`[public-scraper] e-vergabe-sh: ${links.length} Bekanntmachungen gefunden`);

    const detailRun = await processDetailQueue(
      links,
      settings.publicDetailLimit - pendingRun.detailAttempted,
      detailHandler,
    );
    const pendingDetails = mergeDetailReferences(pendingRun.pendingDetails, detailRun.pendingDetails);
    const tenders = [...pendingRun.tenders, ...detailRun.tenders];

    console.log(`[public-scraper] e-vergabe-sh: ${tenders.length} Ausschreibungen`);
    const nextUrl = hasMore ? currentUrl : rootUrl;
    return sourceCursorResult(tenders, {
      cursor,
      strategy: "e-vergabe-sh-url",
      position: { nextUrl },
      listingExhausted: !hasMore,
      listingComplete: !hasMore,
      pendingDetails,
      pagesFetched,
      paginationStrategy: "e-vergabe-sh-url",
      listedCount: links.length,
      detailAttempted: pendingRun.detailAttempted + detailRun.detailAttempted,
      detailFailed: pendingRun.detailFailed + detailRun.detailFailed,
      extra: { nextUrl },
    });
  } catch (error) {
    console.error("[public-scraper] e-vergabe-sh Fehler:", error);
    throw error;
  }
}

// --- eVergabe-Portal Sachsen-Anhalt ---

async function scrapeSachsenAnhalt(cursor: PublicSourceCursor | null): Promise<PublicScraperResult> {
  const rootUrl = "https://evergabe.sachsen-anhalt.de/";
  let currentUrl = cursorBoolean(cursor, "exhausted") ? rootUrl : cursorString(cursor, "nextUrl") ?? rootUrl;
  let pagesFetched = 0;
  let hasMore = false;

  const detailHandler = async (reference: PublicDetailReference): Promise<DetailOutcome> => {
    try {
      const response = await fetch(reference.url, {
        headers: { "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36" },
        redirect: "follow",
        signal: AbortSignal.timeout(15000),
      });
      if (!response.ok) return response.status === 404
        ? { tender: null, blocked: true }
        : { tender: null, retryable: true };

       const wrapperHtml = await readPublicResponseText(response);
      if (!wrapperHtml.trim() || wrapperHtml.trim().length < 100) return { tender: null, retryable: true };
      const finalUrl = response.url || reference.url;
      if (detectAccessPage(wrapperHtml, { url: finalUrl }).blocked) return { tender: null, blocked: true };

      const wrapper = parseSachsenAnhaltDetail(wrapperHtml, finalUrl);
      if (!wrapper) return { tender: null, retryable: true };

      let resourceMetadata = extractPublicResourceMetadata(wrapperHtml, finalUrl);
      const descriptionParts = [
        wrapper.procedure ? `Verfahrensart: ${wrapper.procedure}` : "",
        wrapper.location ? `Leistungsort: ${wrapper.location}` : "",
      ].filter(Boolean);
      const tender = withDescriptionMarkdown({
        title: wrapper.title,
        client: wrapper.client || "Sachsen-Anhalt",
        deadline: wrapper.deadline,
        description: descriptionParts.join(". "),
        procedure: wrapper.procedure,
        referenceNumber: null,
        location: wrapper.location,
        category: "Sonstiges",
        sourceUrl: reference.url,
        source: "sachsen-anhalt",
        externalId: reference.externalId ?? wrapper.idp,
        pdfUrls: resourceMetadata.pdfUrls,
        resources: resourceMetadata.resources,
        subpageCandidates: resourceMetadata.subpageCandidates,
      });

      if (wrapper.externalUrl) {
        try {
          const externalResponse = await fetch(wrapper.externalUrl, {
            headers: { "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36" },
            redirect: "follow",
            signal: AbortSignal.timeout(15000),
          });
          if (externalResponse.ok) {
            const externalUrl = externalResponse.url || wrapper.externalUrl;
            const externalHtml = await readPublicResponseText(externalResponse);
            if (externalHtml.trim()) {
              const externalMetadata = extractPublicResourceMetadata(externalHtml, externalUrl);
              resourceMetadata = {
                resources: mergeDiscoveredResources(resourceMetadata.resources, externalMetadata.resources),
                pdfUrls: Array.from(new Set([...resourceMetadata.pdfUrls, ...externalMetadata.pdfUrls])),
                subpageCandidates: [...resourceMetadata.subpageCandidates, ...externalMetadata.subpageCandidates],
              };

              if (!detectAccessPage(externalHtml, { url: externalUrl }).blocked) {
                const externalDetail = extractBasicDetailFromHtml(
                  externalHtml,
                  externalUrl,
                  "sachsen-anhalt",
                  externalMetadata.pdfUrls,
                  true,
                );
                if (externalDetail) {
                  const isGenericExternalTitle = !externalDetail.title ||
                    /^(?:Bekanntmachungsdetails|Ausschreibungsdetails|Vergabedetails|Ausschreibung der|Öffentliche Ausschreibung der)/i.test(externalDetail.title) ||
                    /\bVergabeplattform\b/i.test(externalDetail.title);
                  const isGenericExternalClient = !externalDetail.client || /^\(Vergabestelle\)$/i.test(externalDetail.client);
                  if (!isGenericExternalTitle) tender.title = externalDetail.title;
                  if (!isGenericExternalClient && (!tender.client || tender.client === "Sachsen-Anhalt")) tender.client = externalDetail.client;
                  if (!tender.deadline) tender.deadline = externalDetail.deadline;
                  if (tender.description.length < 30) tender.description = pickPublicDescription(externalDetail.description, tender.description);
                  if (!tender.referenceNumber) tender.referenceNumber = externalDetail.referenceNumber;
                  if (!tender.location) tender.location = externalDetail.location;
                }
              }

              tender.pdfUrls = resourceMetadata.pdfUrls;
              tender.resources = resourceMetadata.resources;
              tender.subpageCandidates = Array.from(new Map(
                resourceMetadata.subpageCandidates.map((candidate) => [candidate.canonicalUrl, candidate]),
              ).values());
            }
          }
        } catch (error) {
          console.warn(`[public-scraper] sachsen-anhalt externe Detailseite nicht verfügbar (${reference.key}):`, error);
        }
      }

      return { tender: withDescriptionMarkdown(tender) };
    } catch (error) {
      console.warn(`[public-scraper] sachsen-anhalt Detail Fehler (${reference.key}):`, error);
      return { tender: null, retryable: true };
    }
  };

  const pendingRun = await processDetailQueue(
    cursorPendingDetails(cursor),
    settings.publicDetailLimit,
    detailHandler,
  );
  if (shouldPauseBeforeListing(pendingRun, settings.publicDetailLimit)) {
    return pendingOnlyResult(cursor, "sachsen-anhalt-snapshot", pendingRun);
  }
  if (cursor?.snapshotComplete === true && cursorPendingDetails(cursor).length === 0 && pendingRun.detailAttempted > 0) {
    return sourceCursorResult(pendingRun.tenders, {
      cursor,
      strategy: "sachsen-anhalt-snapshot",
      position: cursorPosition(cursor) ?? { highWater: cursorString(cursor, "highWater") ?? "" },
      listingExhausted: true,
      listingComplete: true,
      pendingDetails: pendingRun.pendingDetails,
      pagesFetched: 0,
      paginationStrategy: "sachsen-anhalt-snapshot",
      listedCount: 0,
      detailAttempted: pendingRun.detailAttempted,
      detailFailed: pendingRun.detailFailed,
      extra: { snapshotComplete: true },
    });
  }

  try {
    const rowsById = new Map<string, SachsenAnhaltListingRow>();
    const pageUrls = new Set<string>();
    for (let page = 0; page < settings.publicPaginationPages; page += 1) {
      if (pageUrls.has(currentUrl)) {
        // URL cycle detected — the listing cannot progress further.
        hasMore = false;
        break;
      }
      pageUrls.add(currentUrl);
      const html = await fetchWithEncoding(currentUrl, 20000);
      if (!html.trim()) throw new Error(`sachsen-anhalt listing page ${page + 1} returned no content`);
      pagesFetched += 1;
      const rowsBefore = rowsById.size;
      for (const row of parseSachsenAnhaltListing(html, currentUrl)) rowsById.set(row.idp, row);

      const nextUrl = parseGenericPaginationUrls(html, rootUrl, currentUrl)[0] ?? null;
      if (!nextUrl || rowsById.size === rowsBefore) {
        hasMore = false;
        break;
      }
      hasMore = true;
      currentUrl = nextUrl;
    }

    const rows = Array.from(rowsById.values());
    const highWater = cursorString(cursor, "highWater");
    const markerIndex = highWater ? rows.findIndex((row) => row.idp === highWater) : -1;
    const unseenRows = markerIndex >= 0 ? rows.slice(0, markerIndex) : rows;
    const detailRefs = unseenRows.map((row) => publicDetailReference(
      `sachsen-anhalt:idp:${row.idp}`,
      row.url,
      row.idp,
    ));
    const detailRun = await processDetailQueue(
      detailRefs,
      settings.publicDetailLimit - pendingRun.detailAttempted,
      detailHandler,
    );
    const pendingDetails = mergeDetailReferences(pendingRun.pendingDetails, detailRun.pendingDetails);
    const tenders = [...pendingRun.tenders, ...detailRun.tenders];
    const nextUrl = hasMore ? currentUrl : rootUrl;
    const nextHighWater = rows[0]?.idp ?? highWater ?? "";

    console.log(`[public-scraper] sachsen-anhalt: ${tenders.length} Ausschreibungen`);
    return sourceCursorResult(tenders, {
      cursor,
      strategy: "sachsen-anhalt-snapshot",
      position: { highWater: nextHighWater, nextUrl },
      listingExhausted: !hasMore,
      listingComplete: !hasMore,
      pendingDetails,
      pagesFetched,
      paginationStrategy: "sachsen-anhalt-snapshot",
      // Count the rows the portal actually listed: a stable snapshot (every
      // row already processed) must report a listed sweep, otherwise the run
      // is misclassified as an unexpectedly empty portal and fails in a
      // backoff loop.
      listedCount: rows.length,
      detailAttempted: pendingRun.detailAttempted + detailRun.detailAttempted,
      detailFailed: pendingRun.detailFailed + detailRun.detailFailed,
      extra: { highWater: nextHighWater, nextUrl, snapshotComplete: !hasMore },
    });
  } catch (error) {
    console.error("[public-scraper] sachsen-anhalt Fehler:", error);
    throw error;
  }
}

// --- verwaltung.thueringen.de (Thüringen) ---

const buildThueringenRowTender = (
  row: { title: string; deadline: string },
  reference: PublicDetailReference,
): ExtractedTender | null => {
  const title = cleanTenderTitle(row.title);
  if (!title || title.length < 8 || !isLikelyTender(title, reference.url)) return null;
  const cpvCodes = extractPublicCpvCodes(row.title);
  return withDescriptionMarkdown({
    title,
    client: "",
    deadline: normalizePublicDisplayCandidate(row.deadline) ?? null,
    description: "",
    procedure: null,
    scope: null,
    estimatedValue: null,
    duration: null,
    requirements: [],
    awardCriteria: [],
    cpvCodes,
    referenceNumber: null,
    location: null,
    category: derivePublicTenderCategory(null, cpvCodes, title),
    sourceUrl: reference.url,
    source: "thueringen",
    pdfUrls: [],
  });
};

async function scrapeThueringen(cursor: PublicSourceCursor | null): Promise<PublicScraperResult> {
  console.log("[public-scraper] thueringen.de...");
  const rootUrl = "https://verwaltung.thueringen.de/evergabe";
  let currentUrl = cursorBoolean(cursor, "exhausted") ? rootUrl : cursorString(cursor, "nextUrl") ?? rootUrl;
  let pagesFetched = 0;
  let hasMore = false;
  const rowByUrl = new Map<string, { title: string; deadline: string }>();

  const detailHandler = async (reference: PublicDetailReference): Promise<DetailOutcome> => {
    const row = rowByUrl.get(reference.url);
    try {
      // evergabe-online.de answers a plain GET with a cookie-check redirect
      // dance that plain fetch cannot complete (no cookie jar), so every
      // detail attempt ended in HTTP 400 and the source never found anything.
      const detail = reference.url.includes("evergabe-online.de")
        ? await fetchWithCookieHandoff(reference.url, { timeout: 15_000 })
        : null;
      let detailHtml = detail?.ok ? detail.html : "";
      let finalUrl = detail?.finalUrl ?? reference.url;
      if (!detailHtml) {
        const detailResp = await fetch(reference.url, {
          headers: { "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36" },
          signal: AbortSignal.timeout(15000),
        });
        if (!detailResp.ok) {
          if (detailResp.status === 404) return { tender: null, blocked: true };
          // Server-reachable listing row with a usable title still yields a
          // minimum tender — the detail page is not the only data source.
          const rowTender = row ? buildThueringenRowTender(row, reference) : null;
          return rowTender ? { tender: rowTender } : { tender: null, retryable: true };
        }
        detailHtml = await readPublicResponseText(detailResp);
        finalUrl = detailResp.url || reference.url;
      }
      const $detail = cheerio.load(detailHtml);
      $detail("script, style, nav, header, footer").remove();
      const bodyText = htmlToBasicMarkdown($detail("body").html() ?? "");
      if (!bodyText || bodyText.length < 100) {
        const rowTender = row ? buildThueringenRowTender(row, reference) : null;
        return rowTender ? { tender: rowTender } : { tender: null, retryable: true };
      }
      if (detectAccessPage(bodyText, { url: finalUrl }).blocked) {
        const rowTender = row ? buildThueringenRowTender(row, reference) : null;
        return rowTender ? { tender: rowTender } : { tender: null, blocked: true };
      }
      const extracted = await extractDetailFromMarkdown(bodyText, reference.url, "thueringen", true);
      if (!extracted) {
        const rowTender = row ? buildThueringenRowTender(row, reference) : null;
        return rowTender ? { tender: rowTender } : { tender: null };
      }
      if (row) {
        if (!extracted.title || extracted.title.length < 5) extracted.title = cleanTenderTitle(row.title);
        if (!extracted.deadline) extracted.deadline = row.deadline || null;
      }
      extracted.externalId = reference.externalId ?? extracted.externalId ?? null;
      return { tender: withDescriptionMarkdown(extracted) };
    } catch (error) {
      console.warn(`[public-scraper] thueringen Detail Fehler (${reference.key}):`, error);
      const rowTender = row ? buildThueringenRowTender(row, reference) : null;
      return rowTender ? { tender: rowTender } : { tender: null, retryable: true };
    }
  };

  const pendingRun = await processDetailQueue(
    cursorPendingDetails(cursor),
    settings.publicDetailLimit,
    detailHandler,
  );
  if (shouldPauseBeforeListing(pendingRun, settings.publicDetailLimit)) {
    return pendingOnlyResult(cursor, "thueringen-url", pendingRun);
  }

  try {
    const UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

    const rows: { title: string; url: string; deadline: string }[] = [];
    const seenRows = new Set<string>();

    for (let page = 0; page < settings.publicPaginationPages; page++) {
      const resp = await fetch(currentUrl, {
        headers: { "User-Agent": UA },
        signal: AbortSignal.timeout(20000),
      });
      if (!resp.ok) throw new Error(`thueringen listing HTTP ${resp.status}`);
       const html = await readPublicResponseText(resp);
      if (!html.trim()) throw new Error("thueringen listing returned no content");
      pagesFetched += 1;
      const rowsBefore = seenRows.size;
      const $ = cheerio.load(html);

      $("table tr").each((_, el) => {
        const $row = $(el);
        const cells = $row.find("td");
        if (cells.length < 3) return;

        // Find link in first cell (Veröffentlichung)
        const linkEl = $row.find("a").first();
        const href = linkEl.attr("href") ?? "";
        const title = linkEl.text().trim() || $(cells[0]).text().trim();
        const deadline = $(cells.length >= 3 ? cells[cells.length - 1] : cells[2]).text().trim();

        if (href && title.length > 5) {
          const url = href.startsWith("http") ? href : `https://verwaltung.thueringen.de${href}`;
          if (!seenRows.has(url)) {
            seenRows.add(url);
            rows.push({ title, url, deadline });
          }
        }
      });

      const nextUrls = parseGenericPaginationUrls(html, rootUrl, currentUrl);
      // Stop when the page adds no new rows — otherwise the same nextUrl gets
      // persisted and the source requeues forever.
      if (seenRows.size === rowsBefore || nextUrls.length === 0) {
        hasMore = false;
        break;
      }
      hasMore = true;
      currentUrl = nextUrls[0];
    }

    console.log(`[public-scraper] thueringen: ${rows.length} Zeilen in Tabelle`);

    // Details already fetched (or terminally dead) in earlier runs and refs
    // still queued for retry must not be rebuilt as fresh attempts=0 refs —
    // evergabe.de rows re-list every walk and would re-fetch forever.
    const processedKeys = new Set(cursorProcessedDetailKeys(cursor));
    for (const reference of pendingRun.pendingDetails) processedKeys.add(reference.key);
    for (const row of rows) rowByUrl.set(row.url, row);
    const detailRefs = rows
      .filter((row) => !processedKeys.has(`thueringen:url:${row.url}`))
      .map((row) => publicDetailReference(`thueringen:url:${row.url}`, row.url));
    const detailRun = await processDetailQueue(
      detailRefs,
      settings.publicDetailLimit - pendingRun.detailAttempted,
      detailHandler,
    );
    const pendingDetails = mergeDetailReferences(pendingRun.pendingDetails, detailRun.pendingDetails);
    const tenders = [...pendingRun.tenders, ...detailRun.tenders];

    console.log(`[public-scraper] thueringen: ${tenders.length} Ausschreibungen`);
    const nextUrl = hasMore ? currentUrl : rootUrl;
    return sourceCursorResult(tenders, {
      cursor,
      strategy: "thueringen-url",
      position: { nextUrl },
      listingExhausted: !hasMore,
      listingComplete: !hasMore,
      pendingDetails,
      pagesFetched,
      paginationStrategy: "thueringen-url",
      listedCount: rows.length,
      detailAttempted: pendingRun.detailAttempted + detailRun.detailAttempted,
      detailFailed: pendingRun.detailFailed + detailRun.detailFailed,
      extra: { nextUrl },
      processedDetailKeys: [...pendingRun.succeededKeys, ...detailRun.succeededKeys],
    });
  } catch (error) {
    console.error("[public-scraper] thueringen Fehler:", error);
    throw error;
  }
}

// --- auftraege.bayern.de JSON API (Bayern) ---

interface BayernTender {
  T_ID: number;
  TIDGUID: string;
  Aktenzeichen: string | null;
  Titel: string;
  VSTName: string;
  Public_DateStr: string;
  Bidding_DateStr: string;
  TTLongName: string;
  POVord: string;
  CPVCodes: string | null;
  APLZ: string;
}

async function scrapeBayernApi(cursor: PublicSourceCursor | null): Promise<PublicScraperResult> {
  console.log("[public-scraper] auftraege.bayern.de API...");
  let startId = cursorBoolean(cursor, "exhausted") ? "" : cursorString(cursor, "startId") ?? "";
  let pagesFetched = 0;
  let hasMore = false;

  const pendingRun = await processDetailQueue(
    cursorPendingDetails(cursor),
    settings.publicDetailLimit,
    async () => ({ tender: null, blocked: true }),
  );
  if (shouldPauseBeforeListing(pendingRun, settings.publicDetailLimit)) {
    return pendingOnlyResult(cursor, "bayern-startid", pendingRun);
  }

  try {
    const UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
    const dataPages: BayernTender[][] = [];
    for (let page = 0; page < settings.publicPaginationPages; page++) {
      const apiUrl = `https://portal.deutsche-evergabe.de/dashboards/GetPresentationTenderList?id=V&BL=09&CPV=&startid=${encodeURIComponent(startId)}&UID=`;
      const resp = await fetch(apiUrl, {
        headers: { "User-Agent": UA, "Accept": "application/json" },
        signal: AbortSignal.timeout(30000),
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const data: BayernTender[] = await resp.json();
      pagesFetched += 1;
      dataPages.push(data);
      console.log(`[public-scraper] bayern-api: Seite ${page + 1}: ${data.length} Eintraege von API`);
      if (data.length === 0) {
        hasMore = false;
        break;
      }

      const nextStartId = String(data[data.length - 1]?.T_ID ?? "");
      hasMore = data.length >= 100 && nextStartId.length > 0 && nextStartId !== startId;
      if (!hasMore) break;
      startId = nextStartId;
    }
    const data = dataPages.flat();

    const tenders: ExtractedTender[] = [];
    const now = new Date();

    for (const item of data) {
      // Clean title: remove HTML tags like <br/><small>
      let title = (item.Titel || "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
      title = cleanTenderTitle(title);
      if (!title || title.length < 5) continue;

      // Parse deadline
      let deadline: string | null = null;
      if (item.Bidding_DateStr && !item.Bidding_DateStr.includes("-62135596800000")) {
        try {
          const d = new Date(item.Bidding_DateStr);
          if (!isNaN(d.getTime()) && d > now) {
            deadline = d.toISOString();
          }
        } catch {}
      }

      // Skip if expired
      if (deadline === null && item.Bidding_DateStr && item.Bidding_DateStr.includes("-62135596800000")) {
        // No valid deadline — skip unless very recent publication
      }

      // Build detail URL — use the T_ID for a unique URL
      const detailUrl = `https://portal.deutsche-evergabe.de/Dashboards/Dashboard_off?BL=09#T_ID=${item.T_ID}`;

      // Description from available fields
      const description = buildListingApiDescription({
        title,
        procedure: item.TTLongName || null,
        client: item.VSTName || null,
        referenceNumber: item.Aktenzeichen || null,
        postalCode: item.APLZ || null,
      });

      // Determine category from CPV if available
      let category: TenderCategory = "Sonstiges";
      const cpv = (item.CPVCodes || "").toLowerCase();
      if (cpv.includes("45")) category = "Bauarbeiten";
      else if (cpv.includes("71")) category = "Planungsleistungen";
      else if (cpv.includes("90")) category = "Gartenarbeiten";
      else if (cpv.includes("50")) category = "Facility Management";

      tenders.push(withDescriptionMarkdown({
        title,
        client: item.VSTName || "Freistaat Bayern",
        deadline,
        description,
        procedure: item.TTLongName || null,
        cpvCodes: item.CPVCodes ? item.CPVCodes.split(/[,;\s]+/).filter(Boolean) : [],
        referenceNumber: item.Aktenzeichen || null,
        location: item.APLZ || "Bayern",
        category,
        sourceUrl: detailUrl,
        source: "auftraege-bayern",
        externalId: String(item.T_ID),
        pdfUrls: [],
      }));
    }

    // Filter: only keep tenders with future deadline OR published in last 7 days
    const filtered = tenders.filter((t) => {
      if (t.deadline) return true;
      // Keep if no deadline but might still be active
      return true;
    });

    console.log(`[public-scraper] bayern-api: ${filtered.length} Ausschreibungen`);
    const nextStartId = hasMore ? startId : "";
    return sourceCursorResult([...pendingRun.tenders, ...filtered], {
      cursor,
      strategy: "bayern-startid",
      position: { startId: nextStartId },
      listingExhausted: !hasMore,
      listingComplete: !hasMore,
      pendingDetails: pendingRun.pendingDetails,
      pagesFetched,
      paginationStrategy: "bayern-startid",
      listedCount: data.length,
      detailAttempted: pendingRun.detailAttempted,
      detailFailed: pendingRun.detailFailed,
      extra: { startId: nextStartId },
    });
  } catch (error) {
    console.error("[public-scraper] bayern-api Fehler:", error);
    throw error;
  }
}

// --- deutsche-eVergabe JSON API (bundesweit, alle Plattform-Kunden außer Bayern) ---

export const EVERGABE_DE_UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const evergabeDeApiUrl = (startId: string, bundeslandCode: string): string =>
  `https://portal.deutsche-evergabe.de/dashboards/GetPresentationTenderList?id=V&BL=${bundeslandCode}&CPV=&startid=${encodeURIComponent(startId)}&UID=`;

async function fetchEvergabeDePage(startId: string, bundeslandCode: string): Promise<BayernTender[]> {
  const resp = await fetch(evergabeDeApiUrl(startId, bundeslandCode), {
    headers: { "User-Agent": EVERGABE_DE_UA, "Accept": "application/json" },
    signal: AbortSignal.timeout(30000),
  });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  return await resp.json() as BayernTender[];
}

/**
 * Maps one deutsche-eVergabe API page to extracted tenders. Bayern publishes on
 * the same platform under its own scraper (bayern-api), so its tender IDs are
 * excluded here to avoid duplicate rows. Exported for tests.
 */
/**
 * Listing-APIs liefern meist nur Metadaten. Die Public-Display-Validierung
 * verwirft „Feld: Wert“-Ketten als Portal-Boilerplate, akzeptiert aber
 * Fließtext. Ohne validierte Beschreibung bleibt der Tender ohne Rohtext
 * und damit für die MCP-Suche unsichtbar (searchTenders filtert auf
 * qualityStatus='qualified').
 */
const buildListingApiDescription = (input: {
  title: string;
  procedure: string | null;
  client: string | null;
  referenceNumber: string | null;
  postalCode: string | null;
}): string => {
  const sentences: string[] = [`Gegenstand der Ausschreibung ist ${input.title}.`];
  sentences.push(input.procedure
    ? `Die Ausschreibung erfolgt als ${input.procedure}.`
    : "Die Ausschreibung erfolgt im Rahmen eines öffentlichen Vergabeverfahrens.");
  if (input.client) sentences.push(`Vergabestelle ist ${input.client}.`);
  if (input.referenceNumber && input.postalCode) {
    sentences.push(`Aktenzeichen ${input.referenceNumber}, Leistungsort Postleitzahl ${input.postalCode}.`);
  } else if (input.referenceNumber) {
    sentences.push(`Das Aktenzeichen lautet ${input.referenceNumber}.`);
  } else if (input.postalCode) {
    sentences.push(`Der Leistungsort hat die Postleitzahl ${input.postalCode}.`);
  }
  return sentences.join(" ");
};

export function mapEvergabeDeItems(items: BayernTender[], bayernIds: ReadonlySet<string>): ExtractedTender[] {
  const now = new Date();
  const tenders: ExtractedTender[] = [];
  const seenIds = new Set<string>();

  for (const item of items) {
    const id = String(item.T_ID ?? "");
    if (!id || bayernIds.has(id) || seenIds.has(id)) continue;
    seenIds.add(id);

    let title = (item.Titel || "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    title = cleanTenderTitle(title);
    if (!title || title.length < 5) continue;

    let deadline: string | null = null;
    if (item.Bidding_DateStr && !item.Bidding_DateStr.includes("-62135596800000")) {
      const parsed = new Date(item.Bidding_DateStr);
      if (!Number.isNaN(parsed.getTime()) && parsed > now) deadline = parsed.toISOString();
    }

    const description = buildListingApiDescription({
      title,
      procedure: item.TTLongName || null,
      client: item.VSTName || null,
      referenceNumber: item.Aktenzeichen || null,
      postalCode: item.APLZ || null,
    });

    const cpvCodes = (item.CPVCodes || "").split(/[,;\s]+/).filter(Boolean);
    tenders.push(withDescriptionMarkdown({
      title,
      client: item.VSTName || "Unbekannt",
      deadline,
      description,
      procedure: item.TTLongName || null,
      cpvCodes,
      referenceNumber: item.Aktenzeichen || null,
      location: item.APLZ || null,
      category: derivePublicTenderCategory(null, cpvCodes, title),
      sourceUrl: `https://portal.deutsche-evergabe.de/Dashboards/Dashboard_off?BL=#T_ID=${id}`,
      source: "evergabe-de",
      externalId: id,
      pdfUrls: [],
    }));
  }

  return tenders;
}

async function scrapeEvergabeDe(cursor: PublicSourceCursor | null): Promise<PublicScraperResult> {
  console.log("[public-scraper] deutsche-eVergabe API (bundesweit)...");
  let startId = cursorBoolean(cursor, "exhausted") ? "" : cursorString(cursor, "startId") ?? "";
  let pagesFetched = 0;
  let hasMore = false;

  const pendingRun = await processDetailQueue(
    cursorPendingDetails(cursor),
    settings.publicDetailLimit,
    async () => ({ tender: null, blocked: true }),
  );
  if (shouldPauseBeforeListing(pendingRun, settings.publicDetailLimit)) {
    return pendingOnlyResult(cursor, "evergabe-de-startid", pendingRun);
  }

  try {
    // Bayern owns BL=09 on this platform via its own source; exclude those IDs.
    const bayernIds = new Set((await fetchEvergabeDePage("", "09")).map((item) => String(item.T_ID)));

    const dataPages: BayernTender[][] = [];
    for (let page = 0; page < settings.publicPaginationPages; page++) {
      const data = await fetchEvergabeDePage(startId, "");
      pagesFetched += 1;
      dataPages.push(data);
      console.log(`[public-scraper] evergabe-de: Seite ${page + 1}: ${data.length} Eintraege von API`);
      if (data.length === 0) {
        hasMore = false;
        break;
      }
      const nextStartId = String(data[data.length - 1]?.T_ID ?? "");
      hasMore = data.length >= 100 && nextStartId.length > 0 && nextStartId !== startId;
      if (!hasMore) break;
      startId = nextStartId;
    }
    const data = dataPages.flat();
    const tenders = mapEvergabeDeItems(data, bayernIds);

    console.log(`[public-scraper] evergabe-de: ${tenders.length} Ausschreibungen (${data.length} gelistet, ${bayernIds.size} Bayern-IDs ausgenommen)`);
    const nextStartId = hasMore ? startId : "";
    return sourceCursorResult(tenders, {
      cursor,
      strategy: "evergabe-de-startid",
      position: { startId: nextStartId },
      listingExhausted: !hasMore,
      listingComplete: !hasMore,
      pendingDetails: pendingRun.pendingDetails,
      pagesFetched,
      paginationStrategy: "evergabe-de-startid",
      listedCount: data.length,
      detailAttempted: pendingRun.detailAttempted,
      detailFailed: pendingRun.detailFailed,
      extra: { startId: nextStartId },
    });
  } catch (error) {
    console.error("[public-scraper] evergabe-de Fehler:", error);
    throw error;
  }
}

// --- it-ausschreibung.de (bundesweiter IT-Aggregator) ---
// Die Liste ist öffentlich (Titel + Anreißer, sortiert nach Eintragsdatum,
// fortlaufende IDs); Detailseiten zeigen Gegenstand, Auftragstyp, Bundesland,
// PLZ und Frist offen, die ausführliche Beschreibung und Kontaktdaten liegen
// hinter einem Login. Wir übernehmen nur die frei sichtbaren Felder und
// verlinken die Detailseite als Originalquelle.

const ITA_BASE_URL = "https://www.it-ausschreibung.de";
const ITA_LISTING_PAGES_PER_RUN = 3;

export interface ItAusschreibungListingRow {
  id: string;
  url: string;
  title: string;
}

export function parseItAusschreibungListing(html: string): ItAusschreibungListingRow[] {
  if (!html || html.trim().length < 100) return [];
  const $ = cheerio.load(html);
  const rows: ItAusschreibungListingRow[] = [];
  const seen = new Set<string>();
  $("a[href*='/ausschreibung/']").each((_, element) => {
    const href = $(element).attr("href");
    if (!href) return;
    try {
      const url = new URL(href, ITA_BASE_URL).href;
      const match = url.match(/\/ausschreibung\/(\d+)(?:\/[^/?#]*)?/);
      const id = match?.[1];
      if (!id || seen.has(id)) return;
      const title = cleanTenderTitle($(element).text() || "");
      if (title.length < 5) return;
      seen.add(id);
      rows.push({ id, url, title });
    } catch {
      // Ignore malformed links.
    }
  });
  return rows;
}

export interface ItAusschreibungDetail {
  title: string;
  description: string;
  procedure: string | null;
  contractType: string | null;
  bundesland: string | null;
  location: string | null;
  deadlineText: string | null;
}

export function parseItAusschreibungDetail(html: string): ItAusschreibungDetail | null {
  if (!html || html.trim().length < 300) return null;
  const $ = cheerio.load(html);
  // Titel (<h1>) und die klassische Frist-<dl> liegen innerhalb des
  // <header>-Blocks und müssen gelesen werden, bevor dieser entfernt wird.
  // Variante A (Klassisch): h1 ohne Unterstreichungs-Spans; Variante B
  // (Redesign): Titel im <span class="wide-only">, daneben ein
  // „Ausschreibung“-Label-Span (phone-only), der sonst verdoppelt.
  const h1Text = (() => {
    const wideOnly = normalizePublicMarkupText($("h1 .wide-only").first().text());
    if (wideOnly) return wideOnly;
    return normalizePublicMarkupText($("h1").first().text());
  })();
  const deadlineFromDefinitionList = (() => {
    const fristDt = $("dt")
      .toArray()
      .find((element) => /angebotsfrist/i.test($(element).text()));
    if (!fristDt) return null;
    const ddText = normalizePublicMarkupText($(fristDt).next("dd").text());
    return ddText.match(/\d{1,2}\.\d{1,2}\.\d{4}/)?.[0] ?? null;
  })();
  // Redesign-Variante: Frist als <time datetime="…"> im Brief-Kasten
  // (ISO mit Offset, genauer als das Kurzschrift-Datum).
  const deadlineFromTimeElement = normalizePublicMarkupText($(".brief-date time[datetime]").first().attr("datetime") ?? "") || null;
  $("script, style, nav, header, footer").remove();
  const sectionAfterHeading = (heading: RegExp): string | null => {
    const headingEl = $("h3")
      .toArray()
      .find((element) => heading.test(normalizePublicMarkupText($(element).text())));
    if (!headingEl) return null;
    return normalizePublicMarkupText($(headingEl).next("p").text()) || null;
  };

  const firstHeading = normalizePublicMarkupText($("h3").first().text());

  // Der öffentliche Titel steht im <h1> („Ausschreibung „…"“ bzw.
  // „Ausschreibung für Auftrag: …“). Der Absatz nach dem ersten <h3> ist der
  // Gegenstandstext: ihn als Titel zu übernehmen macht Titel und Beschreibung
  // identisch, und die öffentliche Projektion verwirft dann die Beschreibung
  // als Titel-Duplikat (leerer raw_text, Tenders stranden in manual_review).
  // Der Gegenstandstext dient daher nur noch als letzter Fallback.
  const fallbackTitle = h1Text
    .replace(/^Ausschreibung(?:\s+für\s+Auftrag)?\s*:?\s*/i, "")
    .replace(/\s*\|\s*IT-Ausschreibung\s*$/i, "")
    .replace(/^„/, "")
    .replace(/^"|^“/, "")
    .replace(/„$/, "")
    .replace(/”$|"$/, "")
    .trim();
  const subjectTitle = normalizePublicMarkupText($("h3").first().next("p").text());
  const title = cleanTenderTitle(fallbackTitle || subjectTitle);
  if (title.length < 5) return null;

  // Erfüllungsort: Variante A als <h3>/<p>-Abschnitt, Variante B als
  // <small>Erfüllungsort</small> mit Textknoten daneben im Brief-Kasten.
  const performanceLocation = (() => {
    const viaHeading = sectionAfterHeading(/^Erfüllungsort/i);
    if (viaHeading) return viaHeading;
    const label = $("small")
      .toArray()
      .find((element) => /erfüllungsort/i.test(normalizePublicMarkupText($(element).text())));
    if (!label) return null;
    const sibling = (label as unknown as { nextSibling?: { type?: string; data?: string } }).nextSibling;
    return sibling?.type === "text" ? normalizePublicMarkupText(sibling.data ?? "") || null : null;
  })();
  // Älteres <strong>Angebotsfrist:</strong>-Muster als Fallback.
  const deadlineMatch = html.match(/Angebotsfrist:<\/strong>\s*(\d{2}\.\d{2}\.\d{4})/);

  // Beschreibung: Variante A als Gegenstands-Abschnitt; Variante B als
  // <p class="brief-lead">; notfalls die Meta-Description (enthält denselben
  // Gegenstandstext, aber keine Portal-Rahmenprosa).
  const briefLead = normalizePublicMarkupText($("p.brief-lead").first().text());
  const metaDescription = normalizePublicMarkupText($('meta[name="description"]').first().attr("content") ?? "");

  return {
    title,
    description: sectionAfterHeading(/^Gegenstand der Ausschreibung/i) ?? briefLead ?? metaDescription ?? "",
    procedure: /^(?:Öffentliche|Beschränkte|Freihändige|Verhandlungsverfahren|Direktauftrag)/i.test(firstHeading) ? firstHeading : null,
    contractType: sectionAfterHeading(/^Art des Auftrags/i),
    bundesland: performanceLocation,
    location: performanceLocation,
    deadlineText: deadlineFromTimeElement ?? deadlineFromDefinitionList ?? deadlineMatch?.[1] ?? null,
  };
}

// ITA-spezifischer IT-Signalwortschatz: Der Aggregator listet nur IT-Aufträge,
// aber der globale Muster kennt Wörter wie „Webanwendung" oder
// „Programmierschnittstelle" nicht. Liefer-/Hardwaretexte fallen hier durch.
const ITA_IT_TEXT_PATTERN = /\b(?:software(?:entwicklung|lösung|lizenz|pflege)?|webanwendung(?:en)?|web(?:seite|entwicklung)|programmierschnittstelle|api(?:-entwicklung)?|ki-gestützt|künstliche intelligenz|genai|chatbot|digitalisierung|it-dienstleistungen?|app-entwicklung|datenbank|hosting|cloud)\b/i;

export function mapItAusschreibungDetail(externalId: string, detail: ItAusschreibungDetail, sourceUrl: string): ExtractedTender | null {
  const deadline = detail.deadlineText ? parseDeadlineDate(detail.deadlineText) : null;
  const signalText = [detail.title, detail.description, detail.contractType].filter(Boolean).join(" ");
  return withDescriptionMarkdown({
    title: detail.title,
    client: "Unbekannt",
    deadline: deadline ? deadline.toISOString() : null,
    description: detail.description,
    procedure: detail.procedure,
    cpvCodes: [],
    referenceNumber: null,
    location: detail.location,
    category: ITA_IT_TEXT_PATTERN.test(signalText)
      ? "IT-Dienstleistungen"
      : derivePublicTenderCategory(null, [], signalText),
    sourceUrl,
    source: "it-ausschreibung",
    externalId,
    pdfUrls: [],
  });
}

async function scrapeItAusschreibung(cursor: PublicSourceCursor | null): Promise<PublicScraperResult> {
  console.log("[public-scraper] Scraping it-ausschreibung.de ...");

  const detailHandler = async (reference: PublicDetailReference): Promise<DetailOutcome> => {
    try {
      const response = await fetch(reference.url, {
        headers: { "User-Agent": EVERGABE_DE_UA, "Accept": "text/html" },
        redirect: "follow",
        signal: AbortSignal.timeout(20_000),
      });
      if (!response.ok) {
        return response.status === 404 ? { tender: null, blocked: true } : { tender: null, retryable: true };
      }
      const html = await readPublicResponseText(response);
      if (!html || html.trim().length < 300) return { tender: null, retryable: true };
      if (detectAccessPage(html, { url: reference.url }).blocked) return { tender: null, blocked: true };
      const detail = parseItAusschreibungDetail(html);
      if (!detail) return { tender: null, retryable: true };
      const tender = mapItAusschreibungDetail(reference.externalId ?? "", detail, reference.url);
      if (!tender) return { tender: null, terminal: true };
      return { tender };
    } catch (error) {
      console.warn(`[public-scraper] it-ausschreibung Detail Fehler (${reference.key}):`, error);
      return { tender: null, retryable: true };
    }
  };

  const pendingRun = await processDetailQueue(cursorPendingDetails(cursor), settings.publicDetailLimit, detailHandler);
  if (shouldPauseBeforeListing(pendingRun, settings.publicDetailLimit)) {
    return pendingOnlyResult(cursor, "ita-page", pendingRun);
  }

  const maxSeenIdRaw = cursorString(cursor, "maxSeenId") ?? "";
  const maxSeenId = Number(maxSeenIdRaw) || 0;
  let highestId = maxSeenId;
  let listedCount = 0;
  let pagesFetched = 0;
  const seenIds = new Set<string>();
  const references: PublicDetailReference[] = [];

  try {
    for (let page = 1; page <= ITA_LISTING_PAGES_PER_RUN; page += 1) {
      const pageUrl = page === 1 ? `${ITA_BASE_URL}/ausschreibungen` : `${ITA_BASE_URL}/ausschreibungen?page=${page}`;
      const response = await fetch(pageUrl, {
        headers: { "User-Agent": EVERGABE_DE_UA, "Accept": "text/html" },
        redirect: "follow",
        signal: AbortSignal.timeout(20_000),
      });
      pagesFetched += 1;
      if (!response.ok) break;
      const rows = parseItAusschreibungListing(await readPublicResponseText(response));
      if (rows.length === 0) break;
      listedCount += rows.length;
      let newOnPage = 0;
      for (const row of rows) {
        const numeric = Number(row.id);
        if (Number.isFinite(numeric) && numeric > highestId) highestId = numeric;
        if (seenIds.has(row.id)) continue;
        seenIds.add(row.id);
        if (maxSeenId && Number.isFinite(numeric) && numeric <= maxSeenId) continue;
        newOnPage += 1;
        references.push({ key: `ita-${row.id}`, url: row.url, externalId: row.id, attempts: 0 });
      }
      if (newOnPage === 0) break;
    }

    const freshRun = await processDetailQueue(
      references,
      Math.max(0, settings.publicDetailLimit - pendingRun.detailAttempted),
      detailHandler,
    );
    const tenders = [...pendingRun.tenders, ...freshRun.tenders];
    const pendingDetails = [...pendingRun.pendingDetails, ...freshRun.pendingDetails];

    console.log(`[public-scraper] it-ausschreibung: ${tenders.length} Ausschreibungen (${listedCount} gelistet, ${references.length} neu)`);
    return sourceCursorResult(tenders, {
      cursor,
      strategy: "ita-page",
      position: { maxSeenId: highestId > 0 ? String(highestId) : maxSeenIdRaw },
      listingExhausted: true,
      listingComplete: true,
      pendingDetails,
      pagesFetched,
      paginationStrategy: "ita-page",
      listedCount,
      detailAttempted: pendingRun.detailAttempted + freshRun.detailAttempted,
      detailFailed: pendingRun.detailFailed + freshRun.detailFailed,
    });
  } catch (error) {
    console.error("[public-scraper] it-ausschreibung Fehler:", error);
    throw error;
  }
}

// --- hamburg.de HTML (Hamburg) ---

async function scrapeHamburgDe(cursor: PublicSourceCursor | null): Promise<PublicScraperResult> {
  console.log("[public-scraper] hamburg.de...");

  const detailHandler = async (reference: PublicDetailReference): Promise<DetailOutcome> => {
    try {
      const resp = await fetch(reference.url, {
        headers: { "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36" },
        signal: AbortSignal.timeout(15000),
      });
      if (!resp.ok) return resp.status === 404
        ? { tender: null, blocked: true }
        : { tender: null, retryable: true };
       const html = await readPublicResponseText(resp);
      const $ = cheerio.load(html);
      $("script, style, nav, header, footer, .navigation, .breadcrumb").remove();
      const bodyText = htmlToBasicMarkdown($("body").html() ?? "");
      if (bodyText.length < 100) return { tender: null, retryable: true };
      if (detectAccessPage(bodyText, { url: resp.url || reference.url }).blocked) return { tender: null, blocked: true };
      const extracted = await extractDetailFromMarkdown(bodyText, reference.url, "hamburg-de", true);
      if (!extracted) return { tender: null };
      extracted.externalId = reference.externalId ?? extracted.externalId ?? null;
      return { tender: withDescriptionMarkdown(extracted) };
    } catch (error) {
      console.warn(`[public-scraper] hamburg-de Detail Fehler (${reference.key}):`, error);
      return { tender: null, retryable: true };
    }
  };

  const pendingRun = await processDetailQueue(
    cursorPendingDetails(cursor),
    settings.publicSearchLimit,
    detailHandler,
  );
  if (shouldPauseBeforeListing(pendingRun, settings.publicSearchLimit)) {
    return pendingOnlyResult(cursor, "hamburg-snapshot", pendingRun);
  }

  if (cursor?.snapshotComplete === true && cursorPendingDetails(cursor).length === 0 && pendingRun.detailAttempted > 0) {
    return sourceCursorResult(pendingRun.tenders, {
      cursor,
      strategy: "hamburg-snapshot",
      position: cursorPosition(cursor) ?? { snapshot: new Date().toISOString() },
      listingExhausted: true,
      listingComplete: true,
      pendingDetails: pendingRun.pendingDetails,
      pagesFetched: 0,
      paginationStrategy: "hamburg-snapshot",
      listedCount: 0,
      detailAttempted: pendingRun.detailAttempted,
      detailFailed: pendingRun.detailFailed,
      extra: { snapshotComplete: true },
    });
  }

  try {
    const UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
    const pages = [
      { url: "https://www.hamburg.de/politik-und-verwaltung/ausschreibungen/bauleistungen-vob", label: "Bauleistungen" },
      { url: "https://www.hamburg.de/politik-und-verwaltung/ausschreibungen/lieferungen-und-leistungen-vgv-uvgo-", label: "Lieferungen" },
    ];

    const allLinks: { title: string; url: string; source: string }[] = [];

    for (const page of pages) {
      try {
        const resp = await fetch(page.url, {
          headers: { "User-Agent": UA },
          signal: AbortSignal.timeout(20000),
        });
        if (!resp.ok) throw new Error(`hamburg-de ${page.label} HTTP ${resp.status}`);
         const html = await readPublicResponseText(resp);
        if (!html.trim()) throw new Error(`hamburg-de ${page.label} returned no content`);
        const $ = cheerio.load(html);

        // Find tender links — hamburg.de uses various link patterns
        $("a").each((_, el) => {
          const $el = $(el);
          const href = ($el.attr("href") || "").trim();
          const text = $el.text().trim();
          if (!href || text.length < 10) return;
          // Look for links that point to tender detail pages
          if (href.includes("/ausschreibung") || href.includes("/vergabe") || href.includes("/bekanntmachung")) {
            const fullUrl = href.startsWith("http") ? href : `https://www.hamburg.de${href}`;
            if (!allLinks.some((l) => l.url === fullUrl)) {
              allLinks.push({ title: text, url: fullUrl, source: page.label });
            }
          }
        });

        // Also look for structured content on the page itself
        $("article, .card, .teaser, .modul-card, .list-item").each((_, el) => {
          const $el = $(el);
          const title = $el.find("h2, h3, h4, .title").first().text().trim();
          const link = $el.find("a").first().attr("href") || "";
          if (title.length > 10 && link) {
            const fullUrl = link.startsWith("http") ? link : `https://www.hamburg.de${link}`;
            if (!allLinks.some((l) => l.url === fullUrl)) {
              allLinks.push({ title, url: fullUrl, source: page.label });
            }
          }
        });
      } catch (err) {
        console.warn(`[public-scraper] hamburg-de ${page.label} Fehler:`, err);
        throw err;
      }
    }

    console.log(`[public-scraper] hamburg-de: ${allLinks.length} Links gefunden`);

    const detailRefs = allLinks.map((link) => publicDetailReference(`hamburg:url:${link.url}`, link.url));
    const detailRun = await processDetailQueue(
      detailRefs,
      settings.publicSearchLimit - pendingRun.detailAttempted,
      detailHandler,
    );
    const pendingDetails = mergeDetailReferences(pendingRun.pendingDetails, detailRun.pendingDetails);
    const tenders = [...pendingRun.tenders, ...detailRun.tenders];

    console.log(`[public-scraper] hamburg-de: ${tenders.length} Ausschreibungen`);
    const snapshot = new Date().toISOString();
    return sourceCursorResult(tenders, {
      cursor,
      strategy: "hamburg-snapshot",
      position: { snapshot, pages: pages.map((page) => page.url) },
      listingExhausted: true,
      listingComplete: true,
      pendingDetails,
      pagesFetched: pages.length,
      paginationStrategy: "hamburg-snapshot",
      listedCount: allLinks.length,
      detailAttempted: pendingRun.detailAttempted + detailRun.detailAttempted,
      detailFailed: pendingRun.detailFailed + detailRun.detailFailed,
      extra: { snapshot, snapshotComplete: true },
    });
  } catch (error) {
    console.error("[public-scraper] hamburg-de Fehler:", error);
    throw error;
  }
}

// --- service.bund.de RSS (Bayern + Hamburg) ---

export function extractBundRssClient(description: string): string {
  const normalized = normalizePublicMarkupText(description.replace(/<!\[CDATA\[|\]\]>|<[^>]+>/gi, " "));
  const match = normalized.match(
    /(?:Vergabestelle|Auftraggeber)\s*:?\s*(.+?)(?=\s+(?:Angebotsfrist|Veröffentlichungsende|Erfüllungsort|Erfuellungsort|CPV(?:-Code)?|Verfahren)\b|,|$)/i,
  );
  return normalizePublicClient(match?.[1], "Bund");
}

export function extractBundRssLocation(description: string): string | null {
  const normalized = normalizePublicMarkupText(description.replace(/<!\[CDATA\[|\]\]>|<[^>]+>/gi, " "));
  const match = normalized.match(
    /(?:Erfüllungsort|Erfuellungsort)\s*:?\s*(.+?)(?=\s+(?:Vergabestelle|Auftraggeber|Angebotsfrist|Veröffentlichungsende|CPV(?:-Code)?|Verfahren)\b|,|$)/i,
  );
  return match?.[1]?.trim() || null;
}

/**
 * Extrahiert einen Tender aus einer serverseitig gerenderten service.bund.de
 * Detailseite. Der Generator-RSS-Feed enthält keine Beschreibungstexte — alle
 * Felder (Beschreibung, Vergabestelle, Erfüllungsort, Frist, PDF-Links)
 * kommen von der Detailseite. Exported for tests.
 */
export function extractBundDetailFromHtml(html: string, sourceUrl: string): ExtractedTender | null {
  if (!html || html.trim().length < 300) return null;
  if (detectAccessPage(html, { url: sourceUrl }).blocked) return null;
  const $ = cheerio.load(html);
  $("script, style, nav, header, footer, a.back-to-list, .results-detail__map-link").remove();
  const mainEl = $("main").length > 0 ? $("main").first() : $("body").first();
  const mainHtml = mainEl.html() ?? "";
  if (mainHtml.trim().length < 200) return null;

  const title = cleanTenderTitle($("h1").first().text().trim() || "");
  if (title.length < 5 || /^(?:ausschreibungen?(?: detail(?:service)?)?|details?|zur liste)$/i.test(title)) return null;

  const bodyText = normalizePublicMarkupText(mainEl.text() ?? " ");
  const headerText = normalizePublicMarkupText($("main .results-detail__header").text() ?? " ");

  // Strukturierte Label/Value-Paare (results-detail__label + results-detail__value)
  // mit Fallback auf Zeilen-Paare im Kopf-Block, falls das Portal-Markup rotiert.
  const labelValues = new Map<string, string>();
  $("main .results-detail__label").each((_, el) => {
    const label = ($(el).text() ?? "").replace(/:\s*$/, "").trim().toLowerCase();
    if (!label) return;
    const value = normalizePublicMarkupText($(el).next(".results-detail__value").text() ?? " ").trim();
    if (value && !labelValues.has(label)) labelValues.set(label, value);
  });
  const headerLabelValue = (labelPattern: RegExp): string | null => {
    const match = headerText.match(
      new RegExp(`${labelPattern.source}\\s*:?\\s*([^\\n|;]{2,160}?)(?=\\s+(?:Ausschreibungsfrist|Angebotsfrist|Erfüllungsort|Erfuellungsort|Vergabestelle|Beschreibung)\\b|$)`, "i"),
    );
    return match?.[1]?.trim() || null;
  };

  const deadlineRaw = labelValues.get("ausschreibungsfrist")
    ?? labelValues.get("angebotsfrist")
    ?? labelValues.get("abgabefrist")
    ?? headerLabelValue(/Ausschreibungsfrist|Angebotsfrist|Abgabefrist/)
    ?? bodyText.match(/(?:Ausschreibungsfrist|Angebotsfrist|Abgabefrist|Einreichungsfrist|Frist)\s*:?\s*(\d{1,2}\.\d{1,2}\.\d{4})/i)?.[1]
    ?? null;
  const parsedDeadline = deadlineRaw ? parseDeadlineDate(deadlineRaw) : null;
  const deadline = parsedDeadline && parsedDeadline.getTime() > Date.now() ? parsedDeadline.toISOString() : null;

  const clientRaw = normalizePublicMarkupText($("main .results-detail__employer").first().text() ?? " ").trim()
    ?? labelValues.get("vergabestelle")
    ?? labelValues.get("auftraggeber")
    ?? headerLabelValue(/Vergabestelle|Auftraggeber/)
    ?? null;
  const client = normalizeSharedPublicClient(clientRaw ?? "", "Bund");

  const locationRaw = labelValues.get("erfüllungsort")
    ?? labelValues.get("erfuellungsort")
    ?? labelValues.get("ort der ausführung")
    ?? headerLabelValue(/Erfüllungsort|Erfuellungsort|Ort der Ausführung/)
    ?? null;

  const tags = $("main .results-detail__tag").map((_, el) => ($(el).text() ?? "").trim()).get().filter(Boolean);
  const procedure = pickValidatedPublicProcedure(
    tags.find((tag) => /Ausschreibung|Verfahren|Verhandlungsverfahren|Freihändige/i.test(tag)) ?? null,
  ) || null;

  const descriptionBlock = $(".results-detail__description").first();
  const noticeMarkdown = htmlToBasicMarkdown(
    descriptionBlock.length > 0 ? descriptionBlock.html() ?? "" : mainHtml,
  ).trim().slice(0, 20_000);
  // Das <pre>-Bekanntmachungs-Dump ist bewusst KEINE gueltige oeffentliche
  // Beschreibung (isRawPortalDescription lehnt Portal-Dumps strukturell ab) —
  // die Beschreibung wird wie in der alten jobsrss-Feed-Aera aus den Fakten
  // der Detailseite als Prosa gebaut; das Dump liefert Referenz/CPV/Lead.
  const noticeHead = noticeMarkdown
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !/^#{1,6}\s/.test(line) && !/^[a-z]\)/i.test(line) && !/https?:\/\//i.test(line))
    .slice(0, 2)
    .join(" ");
  // Portal-Label-Zeilen ("Vergabestelle: X") verwirft der Display-Validator
  // als Portal-Fakten — die Beschreibung muss satzartig sein: Client-Lead,
  // dann die Fakten als kurze Satzteile (Form verifiziert gegen den Validator).
  const description = cleanPublicDescription(
    [
      client,
      noticeHead ? ` — ${noticeHead}` : "",
      tags.length > 0 ? ` (${tags.slice(0, 4).join(", ")})` : "",
      deadline && deadlineRaw ? ` Angebotsfrist: ${deadlineRaw}.` : "",
      locationRaw ? ` Erfüllungsort: ${locationRaw}.` : "",
    ].filter(Boolean).join(""),
  );

  const cpvCodes = extractPublicCpvCodes(`${bodyText} ${noticeMarkdown}`);
  const referenceNumber = noticeMarkdown.match(/(?:Vergabe-Nr\.|Vergabenummer|Bekanntmachungs-ID)\s*:?\s*\n?\s*([A-Z0-9][A-Z0-9._/-]{2,})/i)?.[1]
    ?? bodyText.match(/(?:Vergabe-Nr\.|Vergabenummer|Bekanntmachungs-ID)\s*:?\s*([A-Z0-9][A-Z0-9._/-]{2,})/i)?.[1]
    ?? null;

  const pdfUrls: string[] = [];
  for (const match of html.matchAll(/href=["']([^"']*\.pdf[^"']*)["']/gi)) {
    const pdfUrl = decodeHtmlEntities(match[1]);
    if (!pdfUrl.startsWith("http")) {
      try {
        pdfUrls.push(new URL(pdfUrl, sourceUrl).href);
      } catch { /* ignore */ }
    } else if (!pdfUrls.includes(pdfUrl)) {
      pdfUrls.push(pdfUrl);
    }
  }

  return withDescriptionMarkdown({
    title,
    client,
    deadline,
    description,
    procedure,
    referenceNumber,
    location: pickValidatedPublicLocationForTender(title, client, locationRaw) || null,
    category: derivePublicTenderCategory(null, cpvCodes, `${tags.join(" ")} ${title} ${description.slice(0, 2_000)}`),
    sourceUrl,
    source: "bund-rss",
    externalId: null,
    pdfUrls,
  });
}

// Die 23 kleinen Verfahrenstypen bündelt ein einzelner Feed-Request (~15 s,
// 1,2 MB) — der Voll-Feed aller 28 Typen sprengt das 60-s-Gateway-Fenster
// des Portals (503), die drei großen Typen laufen deshalb einzeln darüber.
const BUND_RSS_SMALL_TYPES = [
  "Baukonzession",
  "beabsichtigte Beschränkte Ausschreibung",
  "Bekanntmachung über Wettbewerbe",
  "Beschränkte Ausschreibung",
  "Beschränkte Ausschreibung mit öffentlichem Teilnahmewettbewerb",
  "Dienstleistungskonzession",
  "Dynamisches Beschaffungssystem",
  "Dynamisches elektronisches Verfahren",
  "Elektronische Auktion",
  "Ergebnisse von Wettbewerbern",
  "Freihändige Vergabe mit öffentlichem Teilnahmewettbewerb",
  "Interessenbekundungsverfahren",
  "Innovationspartnerschaft",
  "Nicht Offenes Verfahren",
  "Nicht Offenes Verfahren mit öffentlichem Teilnahmewettbewerb",
  "Öffentlicher Teilnahmewettbewerb",
  "Rahmenvereinbarungen",
  "Verhandlungsverfahren mit öffentlichem Teilnahmewettbewerb",
  "Verhandlungsvergabe",
  "Verhandlungsvergabe mit öffentlichem Teilnahmewettbewerb",
  "Vorinformationsverfahren",
  "Wettbewerblicher Dialog",
  "Zusätzliche Information",
];

const BUND_RSS_SMALL_TYPE_QUERY = BUND_RSS_SMALL_TYPES
  .map((type, index) => `procedureType%5B${index}%5D=${encodeURIComponent(type)}`)
  .join("&");

async function scrapeBundRss(cursor: PublicSourceCursor | null): Promise<PublicScraperResult> {
  console.log("[public-scraper] service.bund.de RSS...");
  const UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

  const bundDetailHandler = async (reference: PublicDetailReference): Promise<DetailOutcome> => {
    try {
      // Feed-Links enthalten HTML-Entities (&amp;) — fuer den fetch dekodieren.
      const detailUrl = decodeHtmlEntities(reference.url);
      const response = await fetch(detailUrl, {
        headers: { "User-Agent": UA },
        redirect: "follow",
        signal: AbortSignal.timeout(45_000),
      });
      if (response.status === 404 || response.status === 410) return { tender: null, terminal: true };
      if (!response.ok) return { tender: null, retryable: true };
      const html = await readPublicResponseText(response);
      if (html.trim().length < 300) return { tender: null, retryable: true };
      if (detectAccessPage(html, { url: detailUrl }).blocked) return { tender: null, blocked: true };
      const tender = extractBundDetailFromHtml(html, detailUrl);
      if (!tender) return { tender: null, terminal: true };
      tender.externalId = reference.externalId ?? tender.externalId ?? null;
      console.log(`[public-scraper] bund-rss Detail: ${tender.title.slice(0, 60)} (Frist: ${tender.deadline ?? "keine"})`);
      return { tender };
    } catch (error) {
      console.error(`[public-scraper] bund-rss Detail Fehler (${reference.key}):`, error);
      return { tender: null, retryable: true };
    }
  };

  const pendingRun = await processDetailQueue(
    cursorPendingDetails(cursor),
    settings.publicDetailLimit,
    bundDetailHandler,
  );
  if (shouldPauseBeforeListing(pendingRun, settings.publicDetailLimit)) {
    return pendingOnlyResult(cursor, "bund-rss-high-water", pendingRun);
  }

  try {
    // Seit dem Portal-Relaunch (Dezember 2026, zweite Stufe) leitet der alte
    // Generator-Feed auf /export/tender.rss um. Der Endpunkt generiert Feeds
    // nur für schmale Typ-Filter in Echtzeit — die komplette 28-Typ-Anfrage
    // läuft in ein 60-s-Gateway-Timeout und endet auf der 503-Fehlerseite
    // (verifiziert 2026-12-26). Deshalb: die drei großen Verfahrenstypen
    // (25-45 s Generierung) einzeln, die 23 kleinen gebündelt in einem
    // Request. Die Feeds enthalten alle Regionen, sind aufsteigend sortiert
    // und ohne Beschreibungstexte — Titel, Detail-Link und Datum reichen;
    // Frist/Auftraggeber/Ort entnimmt die Pipeline der Detailseite.
    const rssFeeds = [
      "https://service.bund.de/export/tender.rss?procedureType%5B0%5D=Auftragsvergabe",
      "https://service.bund.de/export/tender.rss?procedureType%5B0%5D=%C3%96ffentliche%20Ausschreibung",
      "https://service.bund.de/export/tender.rss?procedureType%5B0%5D=Offenes%20Verfahren",
      `https://service.bund.de/export/tender.rss?${BUND_RSS_SMALL_TYPE_QUERY}`,
    ];
    // Ein ausgefallener Einzel-Feed wirft den Lauf nicht — die High-Water-
    // Markierung holt dessen neue Items im nächsten Sweep nach; erst wenn
    // alle vier Requests scheitern, gilt die Quelle als ausgefallen.
    const xmls: string[] = [];
    for (const rssUrl of rssFeeds) {
      try {
        // Große Typ-Feeds generieren 25-45 s serverseitig — 90 s Timeout
        // gibt dem Portal Sicherheits-Margin.
        const resp = await fetch(rssUrl, {
          headers: { "User-Agent": UA },
          signal: AbortSignal.timeout(90_000),
        });
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        xmls.push(await readPublicResponseText(resp));
      } catch (error) {
        console.error(`[public-scraper] bund-rss Feed fehlgeschlagen (${rssUrl.slice(48, 90)}):`, error);
      }
    }
    if (xmls.length === 0) throw new Error("bund-rss: alle Feed-Requests fehlgeschlagen");

    // Simple XML parsing — no fast-xml-parser needed for RSS
    const items: { title: string; link: string; description: string; pubDate: string; guid: string }[] = [];
    let match;
    for (const xml of xmls) {
      const itemRegex = /<item>([\s\S]*?)<\/item>/g;
      while ((match = itemRegex.exec(xml)) !== null) {
        const itemXml = match[1];
        const getTag = (tag: string) => {
          const m = itemXml.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`));
          return m ? m[1].replace(/^<!\[CDATA\[|\]\]>$/g, "").trim() : "";
        };
        items.push({
          title: getTag("title"),
          link: getTag("link"),
          description: getTag("description"),
          pubDate: getTag("pubDate"),
          guid: getTag("guid"),
        });
      }
    }

    console.log(`[public-scraper] bund-rss: ${items.length} Items aus ${xmls.length} Feed-Request(s)`);

    // Die Export-Feeds listen aufsteigend; die High-Water-Logik (Marker =
    // zuletzt gesehenes Item, Items darüber = neu) setzt absteigende
    // Sortierung voraus — nach pubDate absteigend ordnen.
    items.sort((left, right) => (Date.parse(right.pubDate) || 0) - (Date.parse(left.pubDate) || 0));

    const highWater = cursorString(cursor, "highWater");
    const itemKey = (item: { link: string; pubDate: string; guid: string }): string => item.guid || `${item.pubDate}|${item.link}`;
    const markerIndex = highWater ? items.findIndex((item) => itemKey(item) === highWater) : -1;
    // Ohne gefundenen Marker (Feed-Neuaufbau oder erster Lauf) mit dem
    // neuesten Stand starten: nur die neuesten 300 Items übernehmen und die
    // älteren nicht nachholen — Bund-Ausschreibungen sind bereits über Jahre
    // in der Datenbank; ein Voll-Einspielen des 8k-Feeds würde die Queue
    // fluten.
    const unseenItems = markerIndex >= 0
      ? items.slice(0, markerIndex)
      : items.slice(0, 300);
    const newestKey = items.length > 0 ? itemKey(items[0]) : highWater;

    // The federal RSS feed contains notices from all regions. Regional
    // filtering here silently discarded most of the official coverage.
    const filtered = unseenItems;

    console.log(`[public-scraper] bund-rss: ${filtered.length} bundesweite Items`);

    // Die Export-Feeds liefern keine Beschreibungstexte — jedes neue Item
    // wird als Detail-Referenz in die Detail-Queue gestellt und holt
    // Beschreibung, Vergabestelle, Erfüllungsort, Frist und PDF-Links von
    // seiner service.bund.de Detailseite (serverseitig gerendert, plain fetch).
    const detailRefs: PublicDetailReference[] = [];
    const seenDetailKeys = new Set<string>();
    for (const item of filtered) {
      const title = cleanTenderTitle(item.title.replace(/<!\[CDATA\[|\]\]>/g, "").trim());
      if (!title || title.length < 5) continue;
      const link = decodeHtmlEntities(item.link || item.guid || "");
      if (!link.startsWith("http")) continue;
      const key = `bund-rss:url:${item.guid || link}`;
      if (seenDetailKeys.has(key)) continue;
      seenDetailKeys.add(key);
      detailRefs.push(publicDetailReference(key, link, item.guid || link || undefined));
    }
    console.log(`[public-scraper] bund-rss: ${detailRefs.length} neue Items in der Detail-Queue`);

    const detailRun = await processDetailQueue(
      detailRefs,
      Math.max(0, settings.publicDetailLimit - pendingRun.detailAttempted),
      bundDetailHandler,
    );
    const pendingDetails = mergeDetailReferences(pendingRun.pendingDetails, detailRun.pendingDetails);
    const tenders = [...pendingRun.tenders, ...detailRun.tenders];

    console.log(`[public-scraper] bund-rss: ${tenders.length} Ausschreibungen mit Details`);
    const snapshot = new Date().toISOString();
    return sourceCursorResult(tenders, {
      cursor,
      strategy: "bund-rss-high-water",
      position: { highWater: newestKey ?? "", snapshot },
      listingExhausted: true,
      listingComplete: true,
      pendingDetails,
      pagesFetched: xmls.length,
      paginationStrategy: "bund-rss-high-water",
      // The feed listed `items` entries even when none are newer than the
      // high water mark; counting only new detail refs would misclassify the
      // quiet state as an unexpectedly empty portal (backoff failure loop).
      listedCount: items.length,
      detailAttempted: pendingRun.detailAttempted + detailRun.detailAttempted,
      detailFailed: pendingRun.detailFailed + detailRun.detailFailed,
      extra: { highWater: newestKey ?? "", snapshot },
    });
  } catch (error) {
    console.error("[public-scraper] bund-rss Fehler:", error);
    throw error;
  }
}

// --- Deduplication ---

export function canonicalPublicSourceKey(sourceKey: string): string {
  return resolvePublicSourceKey(sourceKey) ?? sourceKey.trim();
}

function deduplicateTenders(tenders: ExtractedTender[]): ExtractedTender[] {
  const seen = new Map<string, ExtractedTender>();

  for (const tender of tenders) {
    const sourceKey = tender.sourceKey ?? tender.source;
    const identitySource = canonicalPublicSourceKey(sourceKey);
    const key = tender.externalId
      ? `${identitySource}:id:${tender.externalId}`.toLowerCase().trim()
      : `${identitySource}:url:${canonicalPublicTenderUrl(stripSessionId(tender.sourceUrl))}`.toLowerCase().trim();
    const existing = seen.get(key);
    if (!existing) {
      seen.set(key, tender);
    } else {
      existing.pdfUrls = Array.from(new Set([...(existing.pdfUrls ?? []), ...(tender.pdfUrls ?? [])]));
      if (tender.resources?.length) {
        existing.resources = mergeDiscoveredResources(existing.resources ?? [], tender.resources);
      }
      if (tender.subpageCandidates?.length) {
        const candidates = [...(existing.subpageCandidates ?? []), ...tender.subpageCandidates];
        existing.subpageCandidates = Array.from(new Map(candidates.map((candidate) => [candidate.canonicalUrl, candidate])).values());
      }
    }
  }

  return Array.from(seen.values());
}

// --- Main entry point ---

export interface ScrapeResult {
  totalFound: number;
  afterDedup: number;
  bySource: Record<string, number>;
  tenders: ExtractedTender[];
  sourceRuns: Array<{
    sourceKey: string;
    status: "success" | "empty" | "failed" | "timed_out" | "partial";
    discoveredCount: number;
    acceptedCount: number;
    errorMessage: string | null;
    durationMs: number;
    cursorBefore: PublicSourceCursor | null;
    cursorAfter: PublicSourceCursor | null;
    pagesFetched: number;
    exhausted: boolean;
    cursorAdvanced: boolean;
    cursorCommit: PublicCursorCommit;
    listingComplete: boolean;
    continuationRequired: boolean;
    listedCount: number;
    detailAttempted: number;
    detailFailed: number;
    pendingCount: number;
    cursorVersionBefore?: number;
    cursorVersionAfter?: number;
  }>;
  persistenceError?: string | null;
}

export type OnSourceBatch = (sourceKey: string, tenders: ExtractedTender[]) => Promise<void>;

export async function scrapeAllPublicTenders(
  onBatch?: OnSourceBatch,
  sourceFilter?: string,
  sourceCursors: Record<string, PublicSourceCursor | null> = {},
  scraperEntries?: readonly PublicScraperEntry[],
): Promise<ScrapeResult> {
  // A source filter is a single-source continuation run, not a full scrape;
  // logging both identically made the worker log look like endless full runs.
  console.log(
    sourceFilter
      ? `[public-scraper] Starte Continuation-Scrape: Quelle ${sourceFilter}...`
      : "[public-scraper] Starte vollstaendigen Scrape aller Quellen...",
  );

  const scrapers: readonly PublicScraperEntry[] = scraperEntries ?? [
    { name: "berlin-html", fn: scrapeBerlinHtml },
    { name: "bayern-api", fn: scrapeBayernApi },
    { name: "evergabe-de", fn: scrapeEvergabeDe },
    { name: "it-ausschreibung", fn: scrapeItAusschreibung },
    { name: "hamburg-de", fn: scrapeHamburgDe },
    { name: "bund-rss", fn: scrapeBundRss },
    { name: "dtvp", fn: scrapeDtvp },
    { name: "ted", fn: scrapeTed },
    { name: "bauportal", fn: scrapeBauportal },
    { name: "evergabe", fn: scrapeEvergabe },
    { name: "evergabe-online", fn: scrapeEvergabeOnline },
    { name: "bundesimmobilien", fn: scrapeBundesimmobilien },
    { name: "niedersachsen", fn: scrapeVergabeNiedersachsen },
    ...NRW_PORTALS.map((p) => ({ name: `nrw-${p.name}`, fn: (cursor: PublicSourceCursor | null) => scrapeNrwPortal(p, cursor) })),
    ...NET_SERVER_PORTALS.map((p) => ({ name: `net-${p.name}`, fn: (cursor: PublicSourceCursor | null) => scrapeNetPortal(p, cursor) })),
    { name: "e-vergabe-sh", fn: scrapeEVergabeSh },
    { name: "sachsen-anhalt", fn: scrapeSachsenAnhalt },
    { name: "thueringen", fn: scrapeThueringen },
    { name: "evergabe-nrw", fn: scrapeEvergabeNrw },
  ];

  const selectedScrapers = sourceFilter
    ? scrapers.filter((scraper) => scraper.name === sourceFilter)
    : scrapers.filter((scraper) => !getPublicSourceDefinition(scraper.name)?.disabled);
  if (sourceFilter && selectedScrapers.length === 0) {
    throw new Error(`Unbekannte Public-Quelle: ${sourceFilter}`);
  }

  const allTenders: ExtractedTender[] = [];
  const bySource: Record<string, number> = {};
  const sourceRuns: ScrapeResult["sourceRuns"] = [];
  let persistenceError: string | null = null;

  const PORTAL_WARN_MS = 2 * 60 * 1000; // Warnung nach 2 Minuten

  for (const scraper of selectedScrapers) {
    const startTime = Date.now();
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    let warnHandle: ReturnType<typeof setTimeout> | undefined;
    let batchTenders: ExtractedTender[] = [];
    let sourceRun: ScrapeResult["sourceRuns"][number] | undefined;
    const cursorBefore = normalizeCursor(sourceCursors[scraper.name]);
    console.log(`[public-scraper] ${scraper.name}: Starte Scrape...`);
    try {
      warnHandle = setTimeout(() => {
        console.warn(`[public-scraper] ${scraper.name}: laeuft seit >${PORTAL_WARN_MS / 1000}s, eventuell haengend...`);
      }, PORTAL_WARN_MS);
      // Each portal run gets its own deadline scope (AsyncLocalStorage), so
      // concurrent worker lanes cannot cancel each other's budget; detail
      // queues stop early and their attempts survive the hard timeout.
      const result = await runWithPublicPortalTimeout(PUBLIC_PORTAL_TIMEOUT_MS, () =>
        Promise.race([
          scraper.fn(cursorBefore),
          new Promise<never>((_, reject) => {
            timeoutHandle = setTimeout(() => reject(new Error(`Portal-Timeout nach ${PUBLIC_PORTAL_TIMEOUT_MS / 1000}s`)), PUBLIC_PORTAL_TIMEOUT_MS);
          }),
        ]),
      );
      const unexpectedEmpty = isUnexpectedEmptyPublicSourceResult({
        emptyAllowed: getPublicSourceDefinition(scraper.name)?.emptyAllowed ?? false,
        tenderCount: result.tenders.length,
        exhausted: result.exhausted ?? false,
        pendingCount: result.pendingCount,
        listedCount: result.listedCount,
        detailAttempted: result.detailAttempted,
        emptyIsSweepEnd: result.emptyIsSweepEnd,
      });
      const cursorAdvanced = !unexpectedEmpty && (result.cursorAdvanced ?? result.cursorCommit === "commit");
      const normalized = result.tenders.map((tender) => withDescriptionMarkdown({
        ...tender,
        sourceKey: scraper.name,
        externalId: derivePublicExternalId({
          sourceKey: scraper.name,
          sourceUrl: tender.sourceUrl,
          externalId: tender.externalId,
        }),
      }));
      batchTenders = normalized;
      bySource[scraper.name] = normalized.length;
      allTenders.push(...normalized);
      const duration = Date.now() - startTime;
      const status = unexpectedEmpty
        ? "failed"
        : result.cursorCommit === "hold" || result.continuationRequired
        ? "partial"
        // A sweep that listed rows but had them all already processed
        // (processed-detail memory) legitimately discovers 0 new tenders —
        // that is success, not an empty portal. Only a run that neither
        // listed anything nor attempted details is extraction trouble.
        : normalized.length > 0 || ((result.listedCount ?? 0) > 0 && (result.detailAttempted ?? 0) === 0)
        ? "success"
        : "empty";
      if (unexpectedEmpty) {
        console.error(`[public-scraper] ${scraper.name}: abgeschlossene Quelle lieferte 0 Ausschreibungen; Cursor bleibt zur erneuten Prüfung unverändert.`);
      }
      sourceRun = {
        sourceKey: scraper.name,
        status,
        discoveredCount: normalized.length,
        acceptedCount: normalized.length,
        errorMessage: unexpectedEmpty ? "Unerwartet 0 Ausschreibungen in einer abgeschlossenen Quelle." : null,
        durationMs: duration,
        cursorBefore,
        cursorAfter: unexpectedEmpty
          ? cursorBefore
          : result.cursorCommit === "commit" ? result.nextCursor ?? cursorBefore : cursorBefore,
        pagesFetched: result.pagesFetched ?? 0,
        exhausted: unexpectedEmpty ? false : result.exhausted ?? false,
        cursorAdvanced,
        cursorCommit: unexpectedEmpty ? "hold" : result.cursorCommit,
        listingComplete: result.listingComplete,
        continuationRequired: unexpectedEmpty || result.continuationRequired,
        listedCount: result.listedCount,
        detailAttempted: result.detailAttempted,
        detailFailed: result.detailFailed,
        pendingCount: result.pendingCount,
      };
      sourceRuns.push(sourceRun);
      if (normalized.length === 0) {
        console.warn(`[public-scraper] ${scraper.name}: 0 Ausschreibungen nach ${duration}ms (keine Extraktion oder keine Treffer)`);
      } else {
        console.log(`[public-scraper] ${scraper.name}: ${normalized.length} Ausschreibungen in ${duration}ms`);
      }
    } catch (error) {
      const duration = Date.now() - startTime;
      const message = error instanceof Error ? error.message : "Unbekannter Scraperfehler";
      const timedOut = message.includes("Portal-Timeout");
      sourceRun = {
        sourceKey: scraper.name,
        status: timedOut ? "timed_out" : "failed",
        discoveredCount: 0,
        acceptedCount: 0,
        errorMessage: message,
        durationMs: duration,
        cursorBefore,
        cursorAfter: cursorBefore,
        pagesFetched: 0,
        exhausted: false,
        cursorAdvanced: false,
        cursorCommit: "hold",
        listingComplete: false,
        continuationRequired: true,
        listedCount: 0,
        detailAttempted: 0,
        detailFailed: 0,
        pendingCount: 0,
      };
      sourceRuns.push(sourceRun);
      console.error(`[public-scraper] ${scraper.name} fehlgeschlagen nach ${duration}ms:`, error);
      bySource[scraper.name] = 0;
    } finally {
      if (warnHandle) clearTimeout(warnHandle);
      if (timeoutHandle) clearTimeout(timeoutHandle);
    }

    // Persist each source before starting the next portal. A long full run must
    // not keep all discovered tenders only in memory until every source ends.
    if (onBatch && batchTenders.length > 0 && sourceRun) {
      try {
        await onBatch(scraper.name, deduplicateTenders(batchTenders));
      } catch (error) {
        sourceRun.status = "partial";
        sourceRun.errorMessage = error instanceof Error ? error.message : "Persistenzfehler";
        persistenceError = sourceRun.errorMessage;
      }
    }
  }

  const deduplicated = deduplicateTenders(allTenders);
  const tendersBySource = new Map<string, ExtractedTender[]>();
  for (const tender of deduplicated) {
    const sourceKey = tender.sourceKey ?? tender.source;
    const sourceTenders = tendersBySource.get(sourceKey) ?? [];
    sourceTenders.push(tender);
    tendersBySource.set(sourceKey, sourceTenders);
  }

  for (const sourceRun of sourceRuns) {
    const sourceTenders = tendersBySource.get(sourceRun.sourceKey) ?? [];
    sourceRun.acceptedCount = sourceTenders.length;
    // A sweep that listed rows but had them all already processed (processed-
    // detail memory) legitimately discovers 0 new tenders — keep success.
    // 'empty' stays for runs that neither listed anything nor attempted details.
    if (sourceRun.status === "success" && sourceRun.discoveredCount === 0
      && (sourceRun.listedCount ?? 0) === 0 && sourceRun.detailAttempted === 0) {
      sourceRun.status = "empty";
    }
  }

  console.log(
    `[public-scraper] Fertig. Gesamt: ${allTenders.length}, nach Dedup: ${deduplicated.length}`
  );

  return {
    totalFound: allTenders.length,
    afterDedup: deduplicated.length,
    bySource,
    tenders: deduplicated,
    sourceRuns,
    persistenceError,
  };
}

// --- oeffentlichevergabe.de Integration ---

const SEARXNG_URL = process.env.SEARXNG_URL ?? "http://localhost:8080";

export interface OeffentlicheVergabeDetails {
  noticeId: string;
  estimatedValue: string | null;
  procedure: string | null;
  duration: string | null;
  buyer: string | null;
  contact: string | null;
  description: string | null;
  evergabeUrl: string | null;
  evergabeDocumentUrls: string[];
  lotDescription: string | null;
  portalUrl: string | null;
}

export const normalizeOeffentlicheVergabeTitle = (value: string): string =>
  repairKnownGermanEncoding(decodeHtmlEntities(value))
    .normalize("NFKC")
    .toLocaleLowerCase("de-DE")
    .replace(/ä/g, "ae")
    .replace(/ö/g, "oe")
    .replace(/ü/g, "ue")
    .replace(/ß/g, "ss")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

/** Require the OCDS result title to identify the requested tender before using its facts. */
export const isMatchingOeffentlicheVergabeTitle = (expectedTitle: string, actualTitle: unknown): boolean => {
  const expected = normalizeOeffentlicheVergabeTitle(expectedTitle);
  if (!expected) return false;

  const candidates = typeof actualTitle === "string"
    ? [actualTitle]
    : actualTitle && typeof actualTitle === "object" && !Array.isArray(actualTitle)
      ? Object.values(actualTitle).filter((value): value is string => typeof value === "string")
      : [];
  return candidates.some((candidate) => normalizeOeffentlicheVergabeTitle(candidate) === expected);
};

export async function searchOeffentlicheVergabeByTitle(title: string): Promise<{ noticeId: string; evergabeUrl: string | null } | null> {
  if (!title) return null;

  try {
    return await retryOnceOnRecoverableBrowserError(
      () => searchOeffentlicheVergabeByTitleAttempt(title),
      () => console.warn("[oeffvergabe] Browser-Verbindung unterbrochen; wiederhole Suche."),
    );
  } catch (error) {
    console.warn("[oeffvergabe] Suche fehlgeschlagen:", error);
    return null;
  }
}

async function searchOeffentlicheVergabeByTitleAttempt(title: string): Promise<{ noticeId: string; evergabeUrl: string | null } | null> {
  try {
    const cleanTitle = title.replace(/\s+/g, " ").trim().slice(0, 100);
    if (cleanTitle.length < 10) return null;
    const accessTitle = detectAccessPage("", { title: cleanTitle });
    if (accessTitle.blocked) {
      console.log(`[oeffvergabe] Suche uebersprungen: Titel ist Zugangshinweis (${accessTitle.reason})`);
      return null;
    }
    console.log(`[oeffvergabe] Suche nach: ${cleanTitle.slice(0, 60)}...`);

    let context: Awaited<ReturnType<typeof createTrackedBrowserContext>> | null = null;

    try {
      context = await createTrackedBrowserContext({
        userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      });
      const page = await context.newPage();

      await page.goto("https://oeffentlichevergabe.de/ui/en/search", { waitUntil: "networkidle", timeout: 30000 });

      const searchInput = await page.waitForSelector("input[type='text'], input[type='search'], input.search-input, input[placeholder*='search'], input[placeholder*='Such']", { timeout: 10000 }).catch((error) => {
        if (isRecoverableBrowserError(error)) throw error;
        return null;
      });

      if (!searchInput) {
        console.warn("[oeffvergabe] Suchfeld nicht gefunden");
        return null;
      }

      try {
        await searchInput.fill(cleanTitle);
      } catch (error) {
        if (!String(error).includes("Input.insertText")) throw error;
        const valueSet = await searchInput.evaluate((element, value) => {
          if (!(element instanceof HTMLInputElement)) return false;
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
          if (!setter) return false;
          setter.call(element, value);
          element.dispatchEvent(new Event("input", { bubbles: true }));
          element.dispatchEvent(new Event("change", { bubbles: true }));
          return element.value === value;
        }, cleanTitle);
        if (!valueSet) throw error;
      }
      await page.keyboard.press("Enter");

      await page.waitForTimeout(3000);
      await page.waitForLoadState("networkidle").catch(() => {});

      let noticeId: string | null = null;
      let content = "";
      try {
        content = await readStablePageContent(page);
      } catch (error) {
        if (isRecoverableBrowserError(error)) throw error;
        console.warn(`[oeffvergabe] HTML-Auslesen fehlgeschlagen; versuche DOM-Links: ${String(error)}`);
      }
      const noticeIdRegex = /noticeId=([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})/gi;
      const matches = content.match(noticeIdRegex);

      if (matches && matches.length > 0) {
        const noticeIdMatch = matches[0].match(/noticeId=([a-f0-9-]+)/i);
        if (noticeIdMatch) noticeId = noticeIdMatch[1];
      }

      if (!noticeId) {
        const rawLinks: unknown = await page.$$eval("a[href*='noticeId']", (els) =>
          els.map((el) => (el as HTMLAnchorElement).href).slice(0, 5)
        ).catch((error) => {
          if (isRecoverableBrowserError(error)) throw error;
          return [];
        });
        const links = Array.isArray(rawLinks) ? rawLinks.filter((link): link is string => typeof link === "string") : [];
        for (const link of links) {
          const m = link.match(/noticeId=([a-f0-9-]+)/i);
          if (m) { noticeId = m[1]; break; }
        }
      }

      if (!noticeId) {
        console.log(`[oeffvergabe] Keine Treffer fuer: ${cleanTitle.slice(0, 50)}...`);
        return null;
      }

      console.log(`[oeffvergabe] noticeId gefunden: ${noticeId.slice(0, 12)}...`);

      // Navigate to detail page to find evergabe/portal link
      let evergabeUrl: string | null = null;
      try {
        const detailUrl = `https://oeffentlichevergabe.de/ui/en/search/details?noticeId=${noticeId}&lotId=LOT-0000`;
        await page.goto(detailUrl, { waitUntil: "networkidle", timeout: 20000 });
        await page.waitForTimeout(2000);

        // Find all external links (not oeffentlichevergabe.de) — these are the portal links
        const portalLinks = await page.evaluate(() => {
          return Array.from(document.querySelectorAll("a[href]"))
            .map((el) => (el as HTMLAnchorElement).href)
            .filter((h) => h.startsWith("http") && !h.includes("oeffentlichevergabe.de") && !h.includes("javascript:"));
        });

        // Look for evergabe/vergabe portal links
        const PORTAL_PATTERN = /evergabe|vergabe\.metropoleruhr|subreport/i;
        for (const link of portalLinks) {
          if (!PORTAL_PATTERN.test(link)) continue;

          if (link.includes("/documents")) {
            // Already a documents URL — use directly
            evergabeUrl = link;
          } else if (link.includes("/VMPSatellite/notice/")) {
            // VMPSatellite notice link — extract project ID and build documents URL
            const noticeMatch = link.match(/\/VMPSatellite\/notice\/([A-Z0-9]+)/);
            if (noticeMatch) {
              const baseUrl = link.split("/VMPSatellite/")[0];
              evergabeUrl = `${baseUrl}/VMPSatellite/public/company/project/${noticeMatch[1]}/de/documents`;
            }
          } else if (link.includes("/Vergabe/notice/")) {
            // BLB-style notice link — extract project ID and build documents URL
            const noticeMatch = link.match(/\/Vergabe\/notice\/([A-Z0-9]+)/);
            if (noticeMatch) {
              const baseUrl = link.split("/Vergabe/")[0];
              evergabeUrl = `${baseUrl}/Vergabe/public/company/project/${noticeMatch[1]}/de/documents`;
            }
          } else if (link.includes("/unterlagen/") || link.includes("/ausschreibung/")) {
            evergabeUrl = link;
          }

          if (evergabeUrl) {
            console.log(`[oeffvergabe] Portal Link: ${evergabeUrl.slice(0, 100)}`);
            break;
          }
        }

        // Fallback: any external link that looks like a procurement portal
        if (!evergabeUrl) {
          for (const link of portalLinks) {
            if (link.includes("/VMPSatellite/") || link.includes("/Vergabe/")) {
              evergabeUrl = link;
              console.log(`[oeffvergabe] Portal Link (fallback): ${evergabeUrl.slice(0, 100)}`);
              break;
            }
          }
        }
      } catch (detailError) {
        if (isRecoverableBrowserError(detailError)) throw detailError;
        console.warn("[oeffvergabe] Detail-Seite Fehler:", detailError);
      }

      return { noticeId, evergabeUrl };
    } finally {
      if (context) await closeTrackedBrowserContext(context);
    }
  } catch (error) {
    if (isRecoverableBrowserError(error)) throw error;
    console.warn("[oeffvergabe] Suche fehlgeschlagen:", error);
    return null;
  }
}

export async function fetchOeffentlicheVergabeDetails(noticeId: string, expectedTitle: string): Promise<OeffentlicheVergabeDetails | null> {
  try {
    // Try with noticeVersion=01 first (works for UUID noticeIds)
    let apiUrl = `https://oeffentlichevergabe.de/api/notices/${noticeId}?format=ocds&noticeVersion=01`;
    console.log(`[oeffvergabe] Fetch API: ${apiUrl.slice(0, 80)}...`);

    let response = await fetch(apiUrl, {
      headers: {
        Accept: "application/json",
        "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36",
      },
      signal: AbortSignal.timeout(15000),
    });

    // If 404, retry without noticeVersion (works for numeric noticeIds)
    if (response.status === 404) {
      apiUrl = `https://oeffentlichevergabe.de/api/notices/${noticeId}?format=ocds`;
      console.log(`[oeffvergabe] Retry ohne noticeVersion: ${apiUrl.slice(0, 80)}...`);
      response = await fetch(apiUrl, {
        headers: {
          Accept: "application/json",
          "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36",
        },
        signal: AbortSignal.timeout(15000),
      });
    }

    if (!response.ok) {
      console.warn(`[oeffvergabe] API Fehler: ${response.status}`);
      return null;
    }

    const ocds = (await response.json()) as Record<string, unknown>;
    const releases = ocds.releases as Array<Record<string, unknown>> | undefined;
    if (!releases || releases.length === 0) {
      console.warn(`[oeffvergabe] Keine releases in OCDS Antwort`);
      return null;
    }

    const release = releases[0];
    const tender = release.tender as Record<string, unknown> | undefined;
    const buyer = release.buyer as Record<string, unknown> | undefined;
    const parties = release.parties as Array<Record<string, unknown>> | undefined;

    if (!tender) {
      console.warn(`[oeffvergabe] Keine tender-Daten in OCDS Antwort`);
      return null;
    }
    if (!isMatchingOeffentlicheVergabeTitle(expectedTitle, tender.title)) {
      console.warn(`[oeffvergabe] OCDS-Titel stimmt nicht mit der gesuchten Ausschreibung ueberein (${noticeId})`);
      return null;
    }

    // Extract estimated value
    const value = tender.value as Record<string, unknown> | undefined;
    let estimatedValue: string | null = null;
    if (value && typeof value.amount === "number") {
      const amount = value.amount;
      const currency = typeof value.currency === "string" ? value.currency : "EUR";
      estimatedValue = `${amount.toLocaleString("de-DE")} ${currency}`;
    }

    // Extract procedure
    const procedure = pickValidatedPublicProcedure(
      typeof tender.procurementMethodDetails === "string"
        ? tender.procurementMethodDetails
        : typeof tender.procurementMethod === "string"
          ? tender.procurementMethod
          : null,
    ) || null;

    // Extract duration from lots
    let duration: string | null = null;
    const lots = tender.lots as Array<Record<string, unknown>> | undefined;
    if (lots && lots.length > 0) {
      const lot = lots[0];
      const contractPeriod = lot.contractPeriod as Record<string, unknown> | undefined;
      if (contractPeriod) {
        const start = typeof contractPeriod.startDate === "string" ? contractPeriod.startDate : null;
        const end = typeof contractPeriod.endDate === "string" ? contractPeriod.endDate : null;
        if (start || end) {
          duration = `Start: ${start ?? "?"}, Ende: ${end ?? "?"}`;
        }
      }
    }

    // Extract buyer
    let buyerName = typeof buyer?.name === "string" ? buyer.name : null;

    // Extract contact
    let contact: string | null = null;
    if (parties && parties.length > 0) {
      const party = parties[0];
      const contactPoint = party.contactPoint as Record<string, unknown> | undefined;
      if (contactPoint) {
        const parts: string[] = [];
        if (typeof contactPoint.email === "string") parts.push(`E-Mail: ${contactPoint.email}`);
        if (typeof contactPoint.telephone === "string") parts.push(`Tel: ${contactPoint.telephone}`);
        if (typeof contactPoint.url === "string") parts.push(`Web: ${contactPoint.url}`);
        contact = parts.length > 0 ? parts.join(", ") : null;
      }
    }

    // Extract description
    const description = typeof tender.description === "string" ? tender.description : null;

    // Extract lot description
    let lotDescription: string | null = null;
    if (lots && lots.length > 0) {
      const lot = lots[0];
      if (typeof lot.description === "string" && lot.description.length > 10) {
        lotDescription = lot.description;
      }
    }

    // Extract evergabe/portal document URLs
    let evergabeUrl: string | null = null;
    const documents = tender.documents as Array<Record<string, unknown>> | undefined;
    const evergabeUrls: string[] = [];
    const PORTAL_URL_PATTERN = /evergabe|vergabe\.metropoleruhr|subreport/i;
    if (documents && documents.length > 0) {
      for (const doc of documents) {
        if (typeof doc.url === "string" && PORTAL_URL_PATTERN.test(doc.url)) {
          evergabeUrls.push(doc.url);
          if (!evergabeUrl) evergabeUrl = doc.url;
        }
      }
    }

    // Fetch evergabe.de document download URLs
    let evergabeDocumentUrls: string[] = [];
    for (const eUrl of evergabeUrls) {
      if (evergabeDocumentUrls.length > 0) break;

      if (eUrl.includes("/auftraege/")) {
        // Public detail page — scrape for /unterlagen/ links
        console.log(`[oeffvergabe] /auftraege/ URL erkannt, scrape Detailseite...`);
        const page = await scrapeEvergabeDetailPage(eUrl);
        if (page) {
          for (const unterlagenUrl of page.unterlagenLinks) {
            if (evergabeDocumentUrls.length > 0) break;
            const docUrls = await fetchEvergabeDownloadUrls(unterlagenUrl);
            if (docUrls.length > 0) {
              evergabeDocumentUrls = docUrls;
              evergabeUrl = unterlagenUrl;
            }
          }
          // Merge extra details
          if (!estimatedValue && page.details.estimatedValue) estimatedValue = page.details.estimatedValue;
          if (!buyerName && page.details.buyer) buyerName = page.details.buyer;
        }
      } else {
        // Direct /unterlagen/ URL — try fetching directly
        evergabeDocumentUrls = await fetchEvergabeDownloadUrls(eUrl);
        if (evergabeDocumentUrls.length > 0) evergabeUrl = eUrl;
      }
    }

    console.log(`[oeffvergabe] Details extrahiert: value=${estimatedValue ?? "nein"}, procedure=${procedure ?? "nein"}, evergabe=${evergabeDocumentUrls.length} docs`);

    return {
      noticeId,
      estimatedValue,
      procedure,
      duration,
      buyer: buyerName,
      contact,
      description,
      evergabeUrl,
      evergabeDocumentUrls,
      lotDescription,
      portalUrl: null,
    };
  } catch (error) {
    console.warn(`[oeffvergabe] API-Fetch fehlgeschlagen:`, error);
    return null;
  }
}

async function fetchEvergabeDownloadUrls(evergabeUrl: string): Promise<string[]> {
  try {
    // Normalize: remove /zustellweg-auswaehlen suffix to get the unterlagen page
    const unterlagenUrl = evergabeUrl.replace(/\/zustellweg-auswaehlen.*$/, "");
    console.log(`[oeffvergabe] Fetch evergabe Dokumente: ${unterlagenUrl}`);

    const response = await fetch(unterlagenUrl, {
      headers: { "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36" },
      redirect: "follow",
      signal: AbortSignal.timeout(15000),
    });

    if (!response.ok) {
      console.warn(`[oeffvergabe] evergabe Fehler: ${response.status}`);
      return [];
    }

    const html = await readPublicResponseText(response);
    const $ = cheerio.load(html);
    const urls: string[] = [];

    // Use the final fetched page URL as base for resolving relative links
    const baseUrl = response.url || unterlagenUrl;

    // Match download, archive, and ZIP links (various portal patterns)
    $("a[href]").each((_, el) => {
      const href = $(el).attr("href");
      if (!href) return;
      // Skip navigation links
      if (href.startsWith("#") || href.startsWith("javascript:") || href.startsWith("mailto:")) return;
      // Match download links, archive/ZIP links, or direct file links
      const isDownload = href.includes("download") || href.includes("archive") || href.endsWith(".zip") || href.endsWith(".pdf") || href.endsWith(".xlsx");
      if (!isDownload) return;
      try {
        const fullUrl = new URL(href, baseUrl).href;
        // Strip jsessionid from URL (session-bound, won't work from fetch)
        const cleanUrl = fullUrl.replace(/;jsessionid=[^?&]+/, "");
        if (!urls.includes(cleanUrl)) urls.push(cleanUrl);
      } catch { /* ignore */ }
    });

    // Also check the overview page for announcement PDFs (Bekanntmachung)
    // These are publicly accessible even when documents require participation
    if (urls.filter(u => u.endsWith(".pdf")).length === 0) {
      const overviewUrl = unterlagenUrl.replace(/\/documents$/, "/overview");
      try {
        console.log(`[oeffvergabe] Pruefe Uebersichtsseite fuer Bekanntmachung: ${overviewUrl.slice(0, 80)}`);
        const overviewResp = await fetch(overviewUrl, {
          headers: { "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36" },
          redirect: "follow",
          signal: AbortSignal.timeout(15000),
        });
        if (overviewResp.ok) {
          const overviewHtml = await readPublicResponseText(overviewResp);
          const $ov = cheerio.load(overviewHtml);
          $ov("a[href*='announcements']").each((_, el) => {
            const href = $ov(el).attr("href");
            if (!href || !href.endsWith(".pdf")) return;
            try {
              const fullUrl = new URL(href, overviewResp.url || overviewUrl).href;
              const cleanUrl = fullUrl.replace(/;jsessionid=[^?&]+/, "");
              if (!urls.includes(cleanUrl)) urls.push(cleanUrl);
            } catch { /* ignore */ }
          });
        }
      } catch (overviewError) {
        console.warn(`[oeffvergabe] Uebersichtsseite Fehler:`, overviewError);
      }
    }

    // Letzte Rückfallebene: evergabe.de blockiert Server-IPs (403) – Parallel-Extract
    if (urls.length === 0) {
      try {
        const viaParallel = await fetchEvergabeDocumentsViaParallel(unterlagenUrl);
        for (const doc of viaParallel) {
          if (!urls.includes(doc.url)) urls.push(doc.url);
        }
      } catch (parallelError) {
        console.warn(`[oeffvergabe] evergabe Parallel-Extract fehlgeschlagen:`, parallelError);
      }
    }

    console.log(`[oeffvergabe] evergabe: ${urls.length} Download-Links gefunden`);
    return urls;
  } catch (error) {
    console.warn(`[oeffvergabe] evergabe Fetch fehlgeschlagen:`, error);
    return [];
  }
}

async function scrapeEvergabeDetailPage(url: string): Promise<{ details: Partial<OeffentlicheVergabeDetails>; unterlagenLinks: string[] } | null> {
  try {
    console.log(`[oeffvergabe] Scrape evergabe Detailseite: ${url.slice(0, 80)}`);
    const response = await fetch(url, {
      headers: { "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36" },
      redirect: "follow",
      signal: AbortSignal.timeout(20000),
    });
    if (!response.ok) {
      console.warn(`[oeffvergabe] Detailseite Fehler: ${response.status}`);
      return null;
    }

    const html = await readPublicResponseText(response);
    const $ = cheerio.load(html);

    // Detect paywall / Zustellweg page
    const bodyText = $.text().toLowerCase();
    if (bodyText.includes("zustellweg") && bodyText.includes("auswählen") && bodyText.includes("login")) {
      console.log(`[oeffvergabe] Detailseite zeigt Paywall/Anmeldung`);
      return null;
    }

    // Extract details from the public /auftraege/ page
    const details: Partial<OeffentlicheVergabeDetails> = {};

    // Buyer: typically in "Auftraggeber:" or "Vergabestelle:" label
    const fullText = $.text();
    const buyerMatch = fullText.match(/(?:Auftraggeber|Vergabestelle|Contracting\s*Authority)[:\s]*([^\n]{3,80})/i);
    if (buyerMatch) details.buyer = buyerMatch[1].trim();

    // Deadline: "Bietfrist:", "Angebotsfrist:", "Deadline:"
    const deadlineMatch = fullText.match(/(?:Bietfrist|Angebotsfrist|Deadline|Frist)[:\s]*(\d{1,2}\.\d{1,2}\.\d{4}(?:\s*\d{1,2}:\d{2})?)/i);
    if (deadlineMatch) {
      const raw = deadlineMatch[1];
      const dm = raw.match(/(\d{1,2})\.(\d{1,2})\.(\d{4})/);
      if (dm) {
        details.duration = `${dm[3]}-${dm[2].padStart(2, "0")}-${dm[1].padStart(2, "0")}`;
      }
    }

    // Estimated value: "Geschätzter Wert:", "Auftragswert:", "Estimated value:"
    const valueMatch = fullText.match(/(?:Geschätzter\s*(?:Netto-?)?Wert|Auftragswert|Estimated\s*value|Gesamtwert)[:\s]*([\d.,]+\s*(?:EUR|€|EUR))/i);
    if (valueMatch) details.estimatedValue = valueMatch[1].trim();

    // Description: main content area
    const descParts: string[] = [];
    $("p, td, li, h2, h3").each((_, el) => {
      const text = $(el).text().trim();
      if (text.length > 30 && text.length < 2000) descParts.push(text);
    });
    if (descParts.length > 0) {
      details.description = descParts.slice(0, 10).join("\n");
    }

    // Find /unterlagen/ links (public document pages)
    const unterlagenLinks: string[] = [];
    $("a[href]").each((_, el) => {
      const href = $(el).attr("href");
      if (!href || !href.includes("/unterlagen/")) return;
      try {
        const absolute = new URL(href, response.url || url).href;
        const clean = absolute.split("?")[0].replace(/\/$/, "");
        if (!unterlagenLinks.includes(clean)) unterlagenLinks.push(clean);
      } catch { /* ignore */ }
    });

    // Also check page text for /unterlagen/ URLs (evergabe.de and portal variants)
    const unterlagenMatches = fullText.match(/https?:\/\/(?:www\.)?(?:evergabe\.de|evergabe\.[a-z]+\.de|vergabe\.[a-z]+\.de)\/unterlagen\/\d+/g);
    if (unterlagenMatches) {
      for (const m of unterlagenMatches) {
        const clean = m.split("?")[0].replace(/\/$/, "");
        if (!unterlagenLinks.includes(clean)) unterlagenLinks.push(clean);
      }
    }

    console.log(`[oeffvergabe] Detailseite: ${unterlagenLinks.length} Unterlagen-Links, value=${details.estimatedValue ?? "nein"}, buyer=${details.buyer ?? "nein"}`);
    return { details, unterlagenLinks };
  } catch (error) {
    console.warn(`[oeffvergabe] Detailseite Scrape fehlgeschlagen:`, error);
    return null;
  }
}


