import { Meilisearch, type SearchResponse } from "meilisearch";
import { db } from "@/lib/db";
import { catalogState, structuredData, tenders, type CatalogState } from "@/lib/schema";
import { and, eq, gt, inArray, isNull, or, type SQL } from "drizzle-orm";
import { getPublicAccessLimitedFallback } from "@/lib/public-tender-scraper";
import { resolvePublicTenderDeadline, resolvePublicTenderDisplayFacts } from "@/lib/public-tender-display-facts";
import { deriveBundesland, deriveCity } from "@/lib/bundesland";
import { sanitizeStructuredValue } from "@/lib/text-normalization";
import { getPublicSourceBundesland } from "@/lib/public-source-registry";
import {
  pickValidatedPublicProcedure,
  projectPublicTenderRecord,
} from "@/lib/public-content-quality";
import {
  acquireCatalogSync,
  clearCatalogDirty,
  finishCatalogSync,
  getCatalogState,
  getDirtyTenderIds,
  releaseCatalogSync,
  touchCatalogSync,
} from "@/lib/catalog";
import { analyzeTenderForSmallVendor, toCompact } from "@/lib/small-vendor";
import { getCanonicalTenderSlug } from "@/lib/tender-canonical";
import { normalizeStructured } from "@/lib/structurer";
import { readPublicTenderMeta } from "@/lib/tender-meta";

const MEILI_HOST = process.env.MEILI_HOST ?? "http://localhost:7700";
const MEILI_KEY = process.env.MEILI_MASTER_KEY ?? "";
// OpenRouter deaktiviert (kein LLM mehr): const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY ?? "";
const OPENROUTER_API_KEY = "";
const MEILI_EMBEDDINGS_ENABLED = process.env.MEILI_EMBEDDINGS_ENABLED === "true";
const INDEX_NAME = "tenders";

let clientInstance: Meilisearch | null = null;
let configurePromise: Promise<void> | null = null;

export function getMeiliClient(): Meilisearch {
  if (clientInstance) return clientInstance;
  clientInstance = new Meilisearch({
    host: MEILI_HOST,
    apiKey: MEILI_KEY,
  });
  return clientInstance;
}

export interface TenderDocument {
  id: number;
  title: string;
  description: string;
  client: string;
  procedureType: string | null;
  category: string;
  bundesland: string | null;
  city: string | null;
  location: string;
  source: string;
  sourceUrl: string;
  deadlineAt: number | null;
  firstSeenAt: number | null;
  hasDeadline: boolean;
  pdfCount: number;
  readinessStatus: string;
  contractValueMax: number | null;
  slug: string | null;
  smallVendorFit: number | null;
  priceWeightPct: number | null;
  qualityWeightPct?: number | null;
  isProjectBusiness?: boolean;
  isPriceDrivenCommodity?: boolean;
  lowEntryBarrier: boolean;
  remoteFriendly: boolean;
  isItDomain: boolean;
  isLot: boolean;
}

export interface TenderIndexInput {
  id: number;
  title: string | null;
  source: string;
  sourceKey: string | null;
  url: string;
  deadlineAt: Date | null;
  firstSeenAt: Date | null;
  category: string | null;
  metadataJson: unknown;
  structuredJson: unknown;
  procedureType?: string | null;
  rawText: string | null;
  contractValueMax: number | null;
  slug: string | null;
  readinessStatus: string;
}

const parseRecord = (value: unknown): Record<string, unknown> => {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  if (typeof value !== "string") return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
};

export const getStaleIds = (existingIds: Iterable<number>, desiredIds: ReadonlySet<number>): number[] =>
  [...existingIds].filter((id) => !desiredIds.has(id));

const FULL_SYNC_INTERVAL_MS = 24 * 60 * 60 * 1_000;
const DIRTY_BATCH_SIZE = 500;

export type CatalogSyncMode = "full" | "reconcile" | "incremental";

/**
 * Incremental mode only replays rows flagged by markCatalogDirty(ids).
 * The periodic 24 h pass only reconciles ids (missing/dirty rows upserted,
 * stale rows deleted) instead of re-normalizing the whole catalog. A full
 * re-index is reserved for explicit global changes (markCatalogDirty() without
 * ids) and an empty or missing index.
 */
export const selectCatalogSyncMode = (
  state: Pick<CatalogState, "fullSyncRequired" | "lastFullSyncAt"> | null,
  now: Date,
  indexedDocuments: number,
): CatalogSyncMode => {
  if (!state || state.fullSyncRequired || indexedDocuments === 0) return "full";
  if (!state.lastFullSyncAt || now.getTime() - state.lastFullSyncAt.getTime() > FULL_SYNC_INTERVAL_MS) return "reconcile";
  return "incremental";
};

/** Reconcile plan: upsert missing or dirty eligible ids, delete ids no longer eligible. */
export const planReconcileSync = (
  desiredIds: Iterable<number>,
  existingIds: ReadonlySet<number>,
  dirtyIds: readonly number[],
): { upsertIds: number[]; staleIds: number[] } => {
  const desired = new Set(desiredIds);
  const dirty = new Set(dirtyIds);
  return {
    upsertIds: [...desired]
      .filter((id) => !existingIds.has(id) || dirty.has(id))
      .sort((left, right) => left - right),
    staleIds: getStaleIds(existingIds, desired),
  };
};

export interface DirtyBatchPlan {
  /** Flagged rows that are eligible: they are upserted. */
  upsertIds: number[];
  /** Flagged ids that no longer exist or lost eligibility: they must leave the index. */
  deleteIds: number[];
  /** Exactly this batch loses its dirty flag once the Meili tasks succeeded. */
  clearIds: number[];
}

/** Decide one incremental batch of flagged tender ids. */
export const planDirtyBatch = (dirtyIds: readonly number[], eligibleIds: Iterable<number>): DirtyBatchPlan => {
  const eligible = new Set(eligibleIds);
  return {
    upsertIds: dirtyIds.filter((id) => eligible.has(id)),
    deleteIds: dirtyIds.filter((id) => !eligible.has(id)),
    clearIds: [...dirtyIds],
  };
};

/**
 * Dirty flags a finished full walk clears: only those it saw when it started.
 * Rows flagged while it walked keep their flag; the revision check schedules
 * the follow-up sync that replays them.
 */
export const getFullWalkClearIds = (dirtyIdsAtStart: readonly number[], dirtyIdsNow: Iterable<number>): number[] => {
  const dirty = new Set(dirtyIdsNow);
  return dirtyIdsAtStart.filter((id) => dirty.has(id));
};

/** Build the public document used by both indexing and search result cleanup. */
export const buildTenderIndexDocument = (item: TenderIndexInput): TenderDocument => {
  const meta = parseRecord(item.metadataJson);
  const structured = parseRecord(item.structuredJson);
  const publicMeta = readPublicTenderMeta(meta, {
    title: item.title,
    source: item.source,
    sourceUrl: item.url,
  });
  const publicFacts = resolvePublicTenderDisplayFacts({
    title: item.title,
    metadata: publicMeta,
    deadlineAt: item.deadlineAt,
    procedureType: item.procedureType,
    hasUsableRawText: Boolean(item.rawText?.trim()),
  });
  const accessFallback = getPublicAccessLimitedFallback({
    title: item.title ?? "",
    factsText: publicMeta.description,
    evidenceText: item.rawText,
    explicitlyAccessLimited: publicMeta.accessLimited,
  });
  const fallbackFacts = publicFacts.fallbackFacts;
  const normalizedStructured = normalizeStructured(
    sanitizeStructuredValue(structured),
    item.title ?? "",
    fallbackFacts,
  );
  const deadlineAt = resolvePublicTenderDeadline(publicFacts.deadlineAt, normalizedStructured.hard_facts.deadline);
  const baseDisplay = projectPublicTenderRecord({
    title: item.title,
    metadata: meta,
    structured: normalizedStructured,
    clientFallbacks: [fallbackFacts.buyer],
    locationFallbacks: [fallbackFacts.location],
    summaryFallbacks: [accessFallback?.description, fallbackFacts.summary, fallbackFacts.scope],
  });
  const title = baseDisplay.title || `Ausschreibung #${item.id}`;
  const client = baseDisplay.client || "Unbekannt";
  const display = baseDisplay;
  const location = display.location || "";
  const canonicalSlug = getCanonicalTenderSlug(
    item.slug,
    item.title,
    item.metadataJson,
    item.rawText?.trim() ? item.structuredJson : null,
  );
  const bundesland = deriveBundesland(location)
    ?? (location.trim() ? null : getPublicSourceBundesland(item.sourceKey ?? item.source, item.url));
  const pdfUrls = [
    ...(Array.isArray(meta.pdf_urls) ? meta.pdf_urls : []),
    ...(Array.isArray(meta.pdfUrls) ? meta.pdfUrls : []),
  ].filter((value): value is string => typeof value === "string")
    .filter((value, index, values) => values.indexOf(value) === index);
  const smallVendor = toCompact(analyzeTenderForSmallVendor(title, structured));

  return {
    id: item.id,
    title,
    description: (display.description || "").slice(0, 5_000),
    client,
    procedureType: normalizedStructured.procurement.procedure_type
      || (item.rawText?.trim() ? pickValidatedPublicProcedure(item.procedureType) : null),
    category: item.category ?? "Sonstiges",
    bundesland,
    city: deriveCity(location),
    location,
    source: item.source,
    sourceUrl: item.url,
    deadlineAt: deadlineAt ? Math.floor(deadlineAt.getTime() / 1000) : null,
    firstSeenAt: item.firstSeenAt ? Math.floor(item.firstSeenAt.getTime() / 1000) : null,
    hasDeadline: deadlineAt !== null,
    pdfCount: pdfUrls.length,
    readinessStatus: item.readinessStatus,
    contractValueMax: item.contractValueMax,
    slug: canonicalSlug,
    smallVendorFit: smallVendor.fit,
    priceWeightPct: smallVendor.priceWeightPct,
    qualityWeightPct: smallVendor.qualityWeightPct ?? null,
    isProjectBusiness: smallVendor.isProjectBusiness ?? false,
    isPriceDrivenCommodity: smallVendor.isPriceDrivenCommodity ?? false,
    lowEntryBarrier: smallVendor.lowEntryBarrier,
    remoteFriendly: smallVendor.remoteFriendly,
    isItDomain: smallVendor.isItDomain,
    isLot: smallVendor.isLot,
  };
};

async function waitForMeiliTask(task: { taskUid: number }, operation: string): Promise<void> {
  const result = await getMeiliClient().tasks.waitForTask(task.taskUid, {
    timeout: 10 * 60 * 1_000,
    interval: 1_000,
  });
  if (result.status === "succeeded") return;

  const failed = result as { status: string; error?: { message?: string } };
  throw new Error(`${operation} fehlgeschlagen: ${failed.error?.message ?? failed.status}`);
}

const configureIndex = async (
  index: ReturnType<Meilisearch["index"]>,
): Promise<void> => {
  await index.updateSearchableAttributes([
    "title", "description", "client", "category",
  ]);

  await index.updateFilterableAttributes([
    "bundesland", "city", "category", "source", "hasDeadline", "deadlineAt", "firstSeenAt", "readinessStatus", "smallVendorFit",
  ]);

  await index.updateSortableAttributes([
    "deadlineAt", "firstSeenAt", "hasDeadline", "contractValueMax", "smallVendorFit",
  ]);

  await index.updateLocalizedAttributes([
    { locales: ["deu"], attributePatterns: ["*"] },
  ]);

  if (MEILI_EMBEDDINGS_ENABLED && OPENROUTER_API_KEY) {
    console.log("[meilisearch] Konfiguriere REST Embedder (OpenRouter gemini-embedding-2)...");
    await index.updateEmbedders({
        default: {
          source: "rest",
          url: "https://openrouter.ai/api/v1/embeddings",
          apiKey: OPENROUTER_API_KEY,
          dimensions: 3072,
          request: {
            model: "google/gemini-embedding-2",
            input: ["{{text}}"],
          },
          response: {
            data: [{ embedding: "{{embedding}}" }],
          },
        } as never,
      })
      .then((task) => waitForMeiliTask(task, "Embedder-Setup"));
  }

  await index.updateRankingRules([
    "words",
    "typo",
    "proximity",
    "attribute",
    "sort",
    "exactness",
  ]);

  // Meilisearch defaults maxTotalHits to 1000, which caps estimatedTotalHits and pagination.
  await index.updatePagination({ maxTotalHits: 1_000_000 }).catch((err) => {
    console.warn("[meilisearch] Pagination-Setting fehlgeschlagen:", err);
  });
};

export function configureMeiliIndex(): Promise<void> {
  if (configurePromise) return configurePromise;
  configurePromise = configureMeiliIndexOnce().catch((error) => {
    configurePromise = null;
    throw error;
  });
  return configurePromise;
}

async function configureMeiliIndexOnce(): Promise<void> {
  const client = getMeiliClient();

  await client.createIndex(INDEX_NAME, { primaryKey: "id" }).catch(() => {});

  const index = client.index(INDEX_NAME);
  await configureIndex(index);

  console.log("[meilisearch] Index konfiguriert");
}

/** Same eligibility as the search filters: qualified and not expired. */
const eligibleTenderCondition = (now: Date) =>
  and(
    eq(tenders.qualityStatus, "qualified"),
    or(isNull(tenders.deadlineAt), gt(tenders.deadlineAt, now)),
  );

/** Row shape both sync modes index; the caller supplies the eligibility. */
const loadTenderIndexRows = (where: SQL | undefined) =>
  db
    .select({
      id: tenders.id,
      title: tenders.title,
      source: tenders.source,
      sourceKey: tenders.sourceKey,
      url: tenders.url,
      deadlineAt: tenders.deadlineAt,
      firstSeenAt: tenders.firstSeenAt,
      category: tenders.category,
      procedureType: tenders.procedureType,
      metadataJson: tenders.metadataJson,
      structuredJson: structuredData.jsonBlob,
      rawText: tenders.rawText,
      contractValueMax: tenders.contractValueMax,
      slug: tenders.slug,
      readinessStatus: tenders.readinessStatus,
    })
    .from(tenders)
    .leftJoin(structuredData, eq(structuredData.tenderId, tenders.id))
    .where(where);

/** Replay the rows flagged by markCatalogDirty(ids); vanished or ineligible ids leave the index. */
async function syncDirtyTenders(
  index: ReturnType<Meilisearch["index"]>,
  now: Date,
): Promise<{ indexed: number; skipped: number }> {
  let lastId = 0;
  let indexed = 0;
  let removed = 0;
  while (true) {
    const batchIds = await getDirtyTenderIds(lastId, DIRTY_BATCH_SIZE);
    if (batchIds.length === 0) break;
    const items = await loadTenderIndexRows(and(inArray(tenders.id, batchIds), eligibleTenderCondition(now)));
    const plan = planDirtyBatch(batchIds, items.map((item) => item.id));
    if (plan.upsertIds.length > 0) {
      await waitForMeiliTask(
        await index.addDocuments(items.map(buildTenderIndexDocument)),
        `Indizieren von ${plan.upsertIds.length} geänderten Tendern ab Tender ${plan.upsertIds[0]}`,
      );
    }
    if (plan.deleteIds.length > 0) {
      await waitForMeiliTask(await index.deleteDocuments(plan.deleteIds), `Löschen nicht mehr berechtigter Tender ab ${plan.deleteIds[0]}`);
    }
    // Flags erst nach erfolgreichen Meili-Tasks zurücksetzen: schlägt ein Task
    // fehl, bleibt der Batch dirty und der Retry nimmt ihn wieder.
    await clearCatalogDirty(plan.clearIds);
    await touchCatalogSync();
    indexed += plan.upsertIds.length;
    removed += plan.deleteIds.length;
    lastId = batchIds[batchIds.length - 1];
  }
  return { indexed, skipped: removed };
}

export async function syncTendersToMeili(): Promise<{ indexed: number; skipped: number }> {
  const client = getMeiliClient();
  const syncRevision = await acquireCatalogSync();
  if (syncRevision === null) {
    throw new Error("Meilisearch-Sync läuft bereits; erneuter Versuch erforderlich.");
  }

  try {
    const index = client.index(INDEX_NAME);
    await touchCatalogSync();
    const currentState = await getCatalogState();
    const stats = await index.getStats();
    if (
      currentState
      && currentState.revision <= currentState.syncedRevision
      && stats.numberOfDocuments > 0
      // Mit deaktivierten Embeddings meldet Meili 0 eingebettete Dokumente —
      // die Anforderung würde den Revisions-Skip sonst nie greifen.
      && (!MEILI_EMBEDDINGS_ENABLED || stats.numberOfEmbeddedDocuments === stats.numberOfDocuments)
    ) {
      await finishCatalogSync(currentState.revision);
      console.log(`[meilisearch] Kein Sync erforderlich: ${stats.numberOfDocuments} Dokumente und Embeddings bereits aktuell (Revision ${currentState.revision})`);
      return { indexed: 0, skipped: stats.numberOfDocuments };
    }

    const now = new Date();
    const mode = selectCatalogSyncMode(currentState, now, stats.numberOfDocuments);
    if (mode === "incremental") {
      const result = await syncDirtyTenders(index, now);
      await finishCatalogSync(syncRevision);
      console.log(`[meilisearch] Inkrementeller Sync abgeschlossen: ${result.indexed} Dokumente aktualisiert, ${result.skipped} entfernt (Revision ${syncRevision})`);
      return result;
    }

    // Nur die beim Walk-Start vorhandenen Flags werden am Ende zurückgesetzt.
    const dirtyIdsAtStart = await getDirtyTenderIds();

    const existingIds = new Set<number>();
    let offset = 0;
    while (true) {
      const page = await index.getDocuments<{ id: number }>({
        limit: 1_000,
        offset,
        fields: ["id"],
      });
      for (const document of page.results) {
        const id = Number(document.id);
        if (Number.isInteger(id)) existingIds.add(id);
      }
      if (page.results.length < 1_000) break;
      offset += page.results.length;
    }

    const batchSize = 50;
    let indexed = 0;
    let staleIds: number[] = [];

    if (mode === "full") {
      const desiredIds = new Set<number>();
      // Kein Wiederholungs-Loop mehr: Ein Walk re-addet (Upsert) alle qualifizier-
      // ten Dokumente inklusive während des Laufs geänderter/neuer Zeilen; die
      // Abgleich-Phase entfernt Veraltetes. Inhaltliche Änderungen an bereits
      // indizierten Dokumenten holt der nächste Sync nach (back-to-back), denn
      // finishCatalogSync() schreibt die acquire-Revision — die Post-Done-Prüfung
      // reiht nach, wenn der Katalog während des Walks weiterläuft. Der frühere
      // 4-fach-Repeat hat jeden Sync auf 20–45 min aufgebläht und den 45-Min-
      // Watchdog mit process.exit() samt aller laufenden Jobs ausgelöst.
      let lastId = 0;
      while (true) {
        const items = await loadTenderIndexRows(and(eligibleTenderCondition(now), gt(tenders.id, lastId)))
          .orderBy(tenders.id)
          .limit(batchSize);

        if (items.length === 0) break;
        for (const item of items) desiredIds.add(item.id);
        const docs: TenderDocument[] = items.map(buildTenderIndexDocument);
        await waitForMeiliTask(await index.addDocuments(docs), `Indizieren von Batch ab Tender ${docs[0].id}`);
        await touchCatalogSync();
        indexed += docs.length;
        lastId = items[items.length - 1].id;
      }
      staleIds = getStaleIds(existingIds, desiredIds);
    } else {
      // 24-h-Abgleich: nur fehlende oder als geändert markierte Zeilen werden
      // normalisiert und upserted; der Rest der 12k Dokumente bleibt unberührt.
      const desiredRows = await db
        .select({ id: tenders.id })
        .from(tenders)
        .where(eligibleTenderCondition(now));
      const plan = planReconcileSync(desiredRows.map((row) => row.id), existingIds, dirtyIdsAtStart);
      for (let offset = 0; offset < plan.upsertIds.length; offset += batchSize) {
        const batchIds = plan.upsertIds.slice(offset, offset + batchSize);
        const docs = (await loadTenderIndexRows(and(inArray(tenders.id, batchIds), eligibleTenderCondition(now))))
          .sort((left, right) => left.id - right.id)
          .map(buildTenderIndexDocument);
        if (docs.length === 0) continue;
        await waitForMeiliTask(await index.addDocuments(docs), `Indizieren von Batch ab Tender ${docs[0].id}`);
        await touchCatalogSync();
        indexed += docs.length;
      }
      staleIds = plan.staleIds;
    }

    for (let offset = 0; offset < staleIds.length; offset += 1_000) {
      const batch = staleIds.slice(offset, offset + 1_000);
      await waitForMeiliTask(await index.deleteDocuments(batch), `Löschen veralteter Tender ab ${batch[0]}`);
    }
    await db.update(catalogState).set({
      lastFullSyncAt: now,
      // Ein während des Walks angeforderter Voll-Sync bleibt für den Folge-Sync stehen.
      fullSyncRequired: currentState?.fullSyncRequired ? false : undefined,
      updatedAt: new Date(),
    }).where(eq(catalogState.id, 1));
    await clearCatalogDirty(getFullWalkClearIds(dirtyIdsAtStart, await getDirtyTenderIds()));
    await finishCatalogSync(syncRevision);
    console.log(mode === "full"
      ? `[meilisearch] Voll-Sync abgeschlossen: ${indexed} Dokumente abgeglichen, ${staleIds.length} veraltete entfernt (Revision ${syncRevision})`
      : `[meilisearch] Abgleich-Sync abgeschlossen: ${indexed} fehlende/geänderte Dokumente indiziert, ${staleIds.length} veraltete entfernt (Revision ${syncRevision})`);
    return { indexed, skipped: staleIds.length };
  } catch (error) {
    await releaseCatalogSync().catch(() => undefined);
    throw error;
  }
}

export interface MeilisearchParams {
  query: string;
  bundesland?: string | null;
  city?: string | null;
  category?: string | null;
  firstSeenAtFrom?: number;
  firstSeenAtTo?: number;
  hasDeadline?: boolean;
  deadlineAtFrom?: number;
  deadlineAtTo?: number;
  sort?: "deadline" | "newest" | "smallVendorFit";
  smallVendorFitMin?: number;
  // SEO: source filter for portal landing pages (supports OR via array)
  source?: string | string[] | null;
  limit?: number;
  page?: number;
}

export const projectTenderSearchHit = (
  hit: TenderDocument,
  current: {
    title: string | null;
    source: string;
    url: string;
    metadataJson: unknown;
    structuredJson: unknown;
    deadlineAt?: Date | null;
    procedureType?: string | null;
    rawText?: string | null;
  },
): TenderDocument => {
  const publicMeta = readPublicTenderMeta(current.metadataJson, {
    title: current.title,
    source: current.source,
    sourceUrl: current.url,
  });
  const publicFacts = resolvePublicTenderDisplayFacts({
    title: current.title,
    metadata: publicMeta,
    deadlineAt: current.deadlineAt,
    procedureType: current.procedureType,
    hasUsableRawText: Boolean(current.rawText?.trim()),
  });
  const accessFallback = getPublicAccessLimitedFallback({
    title: current.title ?? "",
    factsText: publicMeta.description,
    evidenceText: current.rawText,
    explicitlyAccessLimited: publicMeta.accessLimited,
  });
  const normalizedStructured = normalizeStructured(current.structuredJson, current.title ?? "", publicFacts.fallbackFacts);
  const deadlineAt = resolvePublicTenderDeadline(publicFacts.deadlineAt, normalizedStructured.hard_facts.deadline);
  const currentDisplay = projectPublicTenderRecord({
    title: current.title,
    metadata: current.metadataJson,
    structured: normalizedStructured,
    summaryFallbacks: [accessFallback?.description, publicFacts.fallbackFacts.summary, publicFacts.fallbackFacts.scope],
    clientFallbacks: [publicFacts.fallbackFacts.buyer],
    locationFallbacks: [publicFacts.fallbackFacts.location],
  });
  const display = currentDisplay;
  const location = display.location || "";

  return {
    ...hit,
    title: display.title || `Ausschreibung #${hit.id}`,
    client: display.client || "Unbekannt",
    bundesland: deriveBundesland(location)
      ?? (location.trim() ? null : getPublicSourceBundesland(current.source, current.url)),
    location,
    city: location ? deriveCity(location) : null,
    description: display.description || "",
    deadlineAt: deadlineAt ? Math.floor(deadlineAt.getTime() / 1000) : null,
    hasDeadline: deadlineAt !== null,
    procedureType: normalizedStructured.procurement.procedure_type || null,
  };
};

const matchesTenderSearchQuery = (document: TenderDocument, query: string): boolean => {
  const terms = query.toLocaleLowerCase("de-DE").match(/[\p{L}\p{N}]+/gu) ?? [];
  if (terms.length === 0) return true;

  const searchableText = [document.title, document.description, document.client, document.category]
    .join(" ")
    .toLocaleLowerCase("de-DE");
  return terms.every((term) => searchableText.includes(term));
};

const compareNullableNumbers = (left: number | null, right: number | null, direction: "asc" | "desc"): number => {
  if (left === null) return right === null ? 0 : 1;
  if (right === null) return -1;
  return direction === "asc" ? left - right : right - left;
};

/** Apply the same public-index filters, sort and page to DB-built index documents. */
export const selectTenderSearchFallbackResults = (
  params: MeilisearchParams,
  documents: readonly TenderDocument[],
  nowUnix = Math.floor(Date.now() / 1000),
): { hits: TenderDocument[]; estimatedTotalHits: number } => {
  const query = params.query?.trim() ?? "";
  const sources = params.source == null ? null : Array.isArray(params.source) ? params.source : [params.source];
  const filtered = documents.filter((document) => {
    if (document.deadlineAt !== null && document.deadlineAt <= nowUnix) return false;
    if (params.bundesland && document.bundesland !== params.bundesland) return false;
    if (params.city && document.city !== params.city) return false;
    if (params.category && document.category !== params.category) return false;
    if (params.source && (!sources?.length || !sources.includes(document.source))) return false;
    if (params.firstSeenAtFrom !== undefined
      && (document.firstSeenAt === null || document.firstSeenAt < params.firstSeenAtFrom)) return false;
    if (params.firstSeenAtTo !== undefined
      && (document.firstSeenAt === null || document.firstSeenAt >= params.firstSeenAtTo)) return false;
    if (params.hasDeadline !== undefined && document.hasDeadline !== params.hasDeadline) return false;
    if (params.deadlineAtFrom !== undefined
      && (document.deadlineAt === null || document.deadlineAt < params.deadlineAtFrom)) return false;
    if (params.deadlineAtTo !== undefined
      && (document.deadlineAt === null || document.deadlineAt >= params.deadlineAtTo)) return false;
    if (params.smallVendorFitMin !== undefined
      && (document.smallVendorFit === null || document.smallVendorFit < params.smallVendorFitMin)) return false;
    return matchesTenderSearchQuery(document, query);
  });

  filtered.sort((left, right) => {
    if (params.sort === "newest") {
      return compareNullableNumbers(left.firstSeenAt, right.firstSeenAt, "desc") || left.id - right.id;
    }
    if (params.sort === "smallVendorFit") {
      return compareNullableNumbers(left.smallVendorFit, right.smallVendorFit, "desc")
        || Number(right.hasDeadline) - Number(left.hasDeadline)
        || compareNullableNumbers(left.deadlineAt, right.deadlineAt, "asc")
        || left.id - right.id;
    }
    return Number(right.hasDeadline) - Number(left.hasDeadline)
      || compareNullableNumbers(left.deadlineAt, right.deadlineAt, "asc")
      || left.id - right.id;
  });

  const limit = Math.min(Math.max(params.limit ?? 24, 1), 30);
  const page = Math.max(params.page ?? 1, 1);
  const offset = (page - 1) * limit;
  return {
    hits: filtered.slice(offset, offset + limit),
    estimatedTotalHits: filtered.length,
  };
};

/**
 * Building the fallback catalog is expensive: a full qualified-catalog load
 * plus per-row public normalization measured at ~2.5 minutes for ~4k rows.
 * Meilisearch outages are transient (the worker's indexing bursts make search
 * intermittently time out), so one request must never pay that cost alone and
 * concurrent requests must share one rebuild. Keep a short-lived process-wide
 * snapshot and rebuild in single flight.
 */
const FALLBACK_SNAPSHOT_TTL_MS = 60 * 60_000;
let fallbackSnapshot: { documents: TenderDocument[]; builtAt: number } | null = null;
let fallbackSnapshotPromise: Promise<TenderDocument[]> | null = null;

async function buildFallbackDocuments(): Promise<TenderDocument[]> {
  // Load the whole qualified catalog: the snapshot is shared by requests with
  // different category/source filters, which selectTenderSearchFallbackResults
  // applies per request on the built documents (same semantics as before — the
  // previous SQL prefilter was redundant with that per-request JS filter).
  const buildStartedAt = Date.now();
  console.warn(`[meilisearch] Baue DB-Fallback-Snapshot (Qualifizierte: alle Zeilen) …`);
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
    .where(eq(tenders.qualityStatus, "qualified"));
  // buildTenderIndexDocument is CPU-heavy (~35ms/row measured). Mapping the
  // whole catalog in one synchronous pass starves the Node event loop for
  // minutes and stalls every concurrent request; yield between batches so the
  // app keeps serving while the shared snapshot rebuilds.
  const documents: TenderDocument[] = [];
  for (let i = 0; i < rows.length; i++) {
    documents.push(buildTenderIndexDocument(rows[i]));
    // Yield every row: with ~35ms per row even 10-row batches pause the event
    // loop for ~350ms per batch (plus GC pressure from the growing snapshot).
    await new Promise((resolve) => setImmediate(resolve));
  }
  // The 2026-12-21 incident showed a fallback build plus repeated sitemap
  // rebuilds can saturate the event loop for hours; the long TTL keeps a
  // sustained Meilisearch outage from re-paying this cost every 15 minutes.
  console.warn(`[meilisearch] DB-Fallback-Snapshot fertig: ${documents.length} Dokumente in ${Math.round((Date.now() - buildStartedAt) / 1000)}s`);
  return documents;
}

async function getFallbackDocuments(): Promise<TenderDocument[]> {
  if (fallbackSnapshot && Date.now() - fallbackSnapshot.builtAt < FALLBACK_SNAPSHOT_TTL_MS) {
    return fallbackSnapshot.documents;
  }
  if (!fallbackSnapshotPromise) {
    fallbackSnapshotPromise = buildFallbackDocuments()
      .then((documents) => {
        fallbackSnapshot = { documents, builtAt: Date.now() };
        return documents;
      })
      .finally(() => {
        fallbackSnapshotPromise = null;
      });
  }
  return fallbackSnapshotPromise;
}

export const searchTenderDatabaseFallback = async (
  params: MeilisearchParams,
): Promise<{ hits: TenderDocument[]; estimatedTotalHits: number; processingTimeMs: number }> => {
  const startedAt = Date.now();
  const documents = await getFallbackDocuments();
  const result = selectTenderSearchFallbackResults(params, documents, Math.floor(startedAt / 1000));
  return { ...result, processingTimeMs: Date.now() - startedAt };
};

/** Test-only: drop the memoized fallback snapshot so a test can observe a rebuild. */
export function resetFallbackSnapshotForTests(): void {
  fallbackSnapshot = null;
  fallbackSnapshotPromise = null;
}

/**
 * projectTenderSearchHit costs ~100ms per hit (full public re-normalization of
 * the current DB row). Under crawler concurrency the same 20 hits are
 * re-projected by every parallel listing request, which serializes the Node
 * event loop into multi-second TTFBs. Serve projections from a short-TTL
 * process-wide cache: display staleness of one minute is acceptable, the
 * qualification visibility check still runs per request.
 */
const PROJECTION_CACHE_TTL_MS = 60_000;
const PROJECTION_CACHE_MAX = 50_000;
const projectionCache = new Map<number, { doc: TenderDocument; at: number }>();

function getCachedProjection(
  hit: TenderDocument,
  current: Parameters<typeof projectTenderSearchHit>[1],
): TenderDocument {
  const cached = projectionCache.get(hit.id);
  const now = Date.now();
  if (cached && now - cached.at < PROJECTION_CACHE_TTL_MS) return cached.doc;
  const doc = projectTenderSearchHit(hit, current);
  if (projectionCache.size >= PROJECTION_CACHE_MAX) projectionCache.clear();
  projectionCache.set(hit.id, { doc, at: now });
  return doc;
}

export async function searchTenders(
  params: MeilisearchParams,
): Promise<{ hits: TenderDocument[]; estimatedTotalHits: number; processingTimeMs: number }> {
  const client = getMeiliClient();
  const index = client.index(INDEX_NAME);

  const filters: string[] = [];

  if (params.bundesland) {
    filters.push(`bundesland = "${params.bundesland}"`);
  }
  if (params.city) {
    filters.push(`city = "${params.city}"`);
  }
  if (params.category) {
    filters.push(`category = "${params.category}"`);
  }
  if (params.firstSeenAtFrom !== undefined) {
    filters.push(`firstSeenAt >= ${params.firstSeenAtFrom}`);
  }
  if (params.firstSeenAtTo !== undefined) {
    filters.push(`firstSeenAt < ${params.firstSeenAtTo}`);
  }
  if (params.hasDeadline !== undefined) {
    filters.push(`hasDeadline = ${params.hasDeadline}`);
  }
  if (params.deadlineAtFrom !== undefined) {
    filters.push(`deadlineAt >= ${params.deadlineAtFrom}`);
  }
  if (params.deadlineAtTo !== undefined) {
    filters.push(`deadlineAt < ${params.deadlineAtTo}`);
  }
  // SEO: source filter supports single string or OR-array for portal pages
  if (params.source) {
    const sources = Array.isArray(params.source) ? params.source : [params.source];
    if (sources.length === 1) {
      filters.push(`source = "${sources[0]}"`);
    } else {
      const orParts = sources.map((s) => `source = "${s}"`).join(" OR ");
      filters.push(`(${orParts})`);
    }
  }

  if (params.smallVendorFitMin !== undefined) {
    filters.push(`smallVendorFit >= ${params.smallVendorFitMin}`);
  }

  // Keep stale index entries from reaching the UI between full syncs.
  const nowUnix = Math.floor(Date.now() / 1000);
  filters.push(`(deadlineAt IS NULL OR deadlineAt > ${nowUnix})`);

  const filterStr = filters.length > 0 ? filters.join(" AND ") : undefined;

  const hasQuery = params.query.trim().length > 0;

  const limit = Math.min(Math.max(params.limit ?? 24, 1), 30);
  const page = Math.max(params.page ?? 1, 1);
  const searchParams: Record<string, unknown> = {
    limit,
    offset: (page - 1) * limit,
    showRankingScore: true,
  };

  if (filterStr) {
    searchParams.filter = filterStr;
  }

  if (hasQuery && MEILI_EMBEDDINGS_ENABLED && OPENROUTER_API_KEY) {
    searchParams.hybrid = { embedder: "default", semanticRatio: 0.5 };
  }

  searchParams.sort = params.sort === "smallVendorFit"
    ? ["smallVendorFit:desc", "hasDeadline:desc", "deadlineAt:asc"]
    : params.sort === "newest"
      ? ["firstSeenAt:desc"]
      : ["hasDeadline:desc", "deadlineAt:asc"];

  let response: SearchResponse<TenderDocument>;
  try {
    response = await index.search(params.query ?? "", searchParams);
  } catch {
    // SEO: The worker's indexing bursts make Meilisearch intermittently answer
    // with transient timeouts. Retry once before paying the (memoized, but
    // still expensive) DB fallback so a one-off hiccup never degrades a listing
    // page for crawlers.
    await new Promise((resolve) => setTimeout(resolve, 500));
    try {
      response = await index.search(params.query ?? "", searchParams);
    } catch (retryError) {
      const message = retryError instanceof Error ? retryError.message : String(retryError);
      console.warn(`[meilisearch] Suche fehlgeschlagen; verwende DB-Fallback: ${message}`);
      return searchTenderDatabaseFallback(params);
    }
  }

  const hits = response.hits ?? [];
  const currentTenders = hits.length > 0
    ? await db
      .select({
        id: tenders.id,
        title: tenders.title,
        source: tenders.source,
        url: tenders.url,
        metadataJson: tenders.metadataJson,
        structuredJson: structuredData.jsonBlob,
        deadlineAt: tenders.deadlineAt,
        procedureType: tenders.procedureType,
        rawText: tenders.rawText,
      })
      .from(tenders)
      .leftJoin(structuredData, eq(structuredData.tenderId, tenders.id))
      .where(and(inArray(tenders.id, hits.map((hit) => hit.id)), eq(tenders.qualityStatus, "qualified")))
    : [];
  const currentTendersById = new Map(currentTenders.map((row) => [row.id, row]));
  const visibleHits = hits
    .filter((hit) => currentTendersById.has(hit.id))
    .map((hit) => getCachedProjection(hit, currentTendersById.get(hit.id)!))
    .filter((hit) => !params.bundesland || hit.bundesland === params.bundesland);

  // DB-built documents recover a sparse page when stale or unqualified index
  // records were removed. The fallback preserves filters and sort, but its
  // text matching is necessarily lexical and cannot reproduce Meili typo or
  // hybrid-vector ranking.
  // SEO: fall back only when stale/unqualified Meili hits hid the whole page.
  // A legitimate zero-hit answer (empty category page, offset past the last
  // page) must not trigger the ~10-minute full-catalog snapshot rebuild.
  if (visibleHits.length === 0 && hits.length > 0) {
    return searchTenderDatabaseFallback(params);
  }

  return {
    hits: visibleHits,
    // `visibleHits` contains only the requested page and is capped at 30.
    // Preserve Meilisearch's filtered total for pagination and result counts.
    estimatedTotalHits: response.estimatedTotalHits ?? visibleHits.length,
    processingTimeMs: response.processingTimeMs ?? 0,
  };
}

/** Remove explicitly deleted tenders from the index without forcing a catalog walk. */
export async function deleteTendersFromMeili(tenderIds: number[]): Promise<void> {
  if (tenderIds.length === 0) return;
  const index = getMeiliClient().index(INDEX_NAME);
  for (let offset = 0; offset < tenderIds.length; offset += 1_000) {
    const batch = tenderIds.slice(offset, offset + 1_000);
    await waitForMeiliTask(await index.deleteDocuments(batch), `Löschen entfernter Tender ab ${batch[0]}`);
  }
}

export async function deleteTenderFromMeili(tenderId: number): Promise<void> {
  const client = getMeiliClient();
  try {
    await client.index(INDEX_NAME).deleteDocument(tenderId);
    console.log(`[meilisearch] Tender ${tenderId} aus Meilisearch gelöscht.`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[meilisearch] Fehler beim Löschen von Tender ${tenderId}: ${message}`);
  }
}
