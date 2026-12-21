import type { MetadataRoute } from "next";
import { db } from "@/lib/db";
import { tenders, companyProfiles, scores, structuredData } from "@/lib/schema";
import { eq, and, or, gt, isNull, isNotNull, sql } from "drizzle-orm";
import { CATEGORY_SLUGS } from "@/lib/categories";
import { BUNDESLAND_SLUGS, deriveBundesland, deriveCity } from "@/lib/bundesland";
import { CITY_SLUG_MAP, ALL_CITY_SLUGS } from "@/lib/cities";
import { getIndexableAgency } from "@/lib/agencies";
import { ALL_PORTAL_SLUGS, PORTALS } from "@/lib/portal-content";
import { ALL_ARTICLE_SLUGS, ARTICLES } from "@/lib/articles";
import { ALL_GLOSSARY_SLUGS, GLOSSARY_MAP } from "@/lib/glossary";
import { ALL_TEMPLATE_SLUGS } from "@/lib/templates";
import { ALL_BRANCHE_SLUGS } from "@/lib/branchen";
import { ALL_CPV_CODES, matchesCpvCode } from "@/lib/cpv-codes";
import { ALL_PROCEDURE_TYPE_SLUGS, getProcedureDatabaseValues } from "@/lib/procedure-types";
import { getCanonicalTenderSlug } from "@/lib/tender-canonical";
import { readPublicTenderIndexMeta } from "@/lib/tender-meta";
import { pickValidatedPublicLocationForTender } from "@/lib/public-content-quality";
import { getPublicSourceBundesland } from "@/lib/public-source-registry";
import { getMeiliClient } from "@/lib/meilisearch";
import { getSiteUrl } from "@/lib/site-config";

const siteUrl = getSiteUrl();

function normalizeDate(value: unknown, fallback: Date): Date {
  const date =
    value instanceof Date
      ? value
      : typeof value === "string" || typeof value === "number"
        ? new Date(value)
        : fallback;

  return Number.isNaN(date.getTime()) ? fallback : date;
}

function toIsoDate(value: unknown, fallback: Date): string {
  return normalizeDate(value, fallback).toISOString();
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? value as Record<string, unknown> : {};
}

export type TenderSitemapRow = {
  id: number;
  title: string | null;
  rawText: string | null;
  updatedAt: Date | null;
  metadataJson: unknown;
  structuredJson: unknown;
  url: string | null;
  slug: string | null;
  source: string;
  sourceKey: string | null;
  category: string | null;
  procedureType: string | null;
};

type TenderContext = TenderSitemapRow & {
  location: string;
  bundesland: string | null;
  city: string | null;
  cpvCodes: string[];
};

export function getTenderContext(row: TenderSitemapRow): TenderContext {
  const metadata = readPublicTenderIndexMeta(row.metadataJson, {
    title: row.title,
    source: row.source,
    sourceUrl: row.url ?? undefined,
  });
  const structured = asRecord(row.structuredJson);
  const hardFacts = asRecord(structured.hard_facts);
  const procurement = asRecord(structured.procurement);
  const metadataLocation = metadata.location;
  const structuredLocation = typeof hardFacts.location === "string" ? hardFacts.location.trim() : "";
  const location = pickValidatedPublicLocationForTender(row.title, metadata.client, metadataLocation, structuredLocation);
  const rawCpvCodes = procurement.cpv_codes ?? procurement.cpvCodes;
  const cpvCodes = Array.isArray(rawCpvCodes)
    ? rawCpvCodes.filter((value): value is string => typeof value === "string")
    : [];

  return {
    ...row,
    location,
    bundesland: deriveBundesland(location)
      ?? getPublicSourceBundesland(row.sourceKey ?? row.source, row.url ?? ""),
    city: deriveCity(location),
    cpvCodes,
  };
}

export function hasCpvCode(row: TenderContext, code: string): boolean {
  return row.cpvCodes.some((candidate) => matchesCpvCode(candidate, code));
}

/**
 * CPV category pages use the same public-content guard as their target route.
 * Rows without source text otherwise make the sitemap advertise a URL whose
 * metadata query returns zero results and therefore noindex.
 */
export function hasIndexableCpvContent(row: TenderContext): boolean {
  return Boolean(row.rawText?.trim());
}

/**
 * SEO: Detail URLs below this amount of scraped main text are thin content and
 * stay out of the sitemap. They remain reachable through listings and internal
 * links, but Google should not be mass-pointed at them (GSC
 * "Discovered – currently not indexed": the sitemap previously advertised
 * ~9,700 URLs of which ~2,800 detail rows carried under 500 characters).
 */
export const TENDER_DETAIL_MIN_RAW_TEXT_CHARS = 500;

export function hasIndexableTenderDetail(row: Pick<TenderSitemapRow, "rawText">): boolean {
  return Boolean(row.rawText && row.rawText.trim().length >= TENDER_DETAIL_MIN_RAW_TEXT_CHARS);
}

/** Pre-index CPV/category pairs once instead of scanning every tender for each pair. */
export function getIndexableCpvCategoryKeys(rows: TenderContext[]): Set<string> {
  const keys = new Set<string>();
  for (const row of rows) {
    if (!row.category || !hasIndexableCpvContent(row)) continue;
    for (const cpvCode of ALL_CPV_CODES) {
      if (hasCpvCode(row, cpvCode)) keys.add(`${cpvCode}\0${row.category}`);
    }
  }
  return keys;
}

export const revalidate = 3600;
// The DB-backed tender URLs must be generated at request time. A static build
// can run before PostgreSQL is available and would otherwise cache only the
// editorial fallback entries.
export const dynamic = "force-dynamic";

// SEO: One sitemap request rebuilds every catalog URL (~60 s CPU). Googlebot,
// monitoring and humans fetch the sitemap repeatedly; without an in-process
// cache every fetch paid the full rebuild again and stacked up until the event
// loop saturated the whole app (prod incident 2026-12-21: nine hours of
// unresponsive serving). force-dynamic keeps the build request-time, the
// memoized promise keeps repeated fetches cheap.
const SITEMAP_CACHE_TTL_MS = 60 * 60 * 1_000;
let sitemapCache: { entries: MetadataRoute.Sitemap; builtAt: number; promise: Promise<MetadataRoute.Sitemap> | null } = {
  entries: [],
  builtAt: 0,
  promise: null,
};

function getSitemapCached(): Promise<MetadataRoute.Sitemap> {
  if (sitemapCache.entries.length > 0 && Date.now() - sitemapCache.builtAt < SITEMAP_CACHE_TTL_MS) {
    return Promise.resolve(sitemapCache.entries);
  }
  if (!sitemapCache.promise) {
    sitemapCache.promise = sitemap()
      .then((entries) => {
        sitemapCache = { entries, builtAt: Date.now(), promise: null };
        return entries;
      })
      .catch((error) => {
        sitemapCache.promise = null;
        throw error;
      });
  }
  return sitemapCache.promise;
}

export default async function cachedSitemap(): Promise<MetadataRoute.Sitemap> {
  return getSitemapCached();
}

/**
 * Emit only clean canonical URLs. Editorial hubs are always present; result
 * landing pages are added only when the same qualified/open catalog contains
 * at least one matching tender.
 */
export async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const now = new Date();
  const entries: MetadataRoute.Sitemap = [];
  const urls = new Set<string>();

  const addEntry = (entry: MetadataRoute.Sitemap[number]): void => {
    if (urls.has(entry.url)) return;
    urls.add(entry.url);
    entries.push(entry);
  };

  // These editorial pages are independent of the live catalog and remain
  // available in the fallback sitemap when the catalog dependency is down.
  addEntry({ url: siteUrl, lastModified: now, changeFrequency: "hourly", priority: 1 });
  addEntry({ url: `${siteUrl}/funktionen`, lastModified: now, changeFrequency: "monthly", priority: 0.9 });
  addEntry({ url: `${siteUrl}/ausschreibungen`, lastModified: now, changeFrequency: "weekly", priority: 0.9 });

  addEntry({ url: `${siteUrl}/wissen`, lastModified: now, changeFrequency: "monthly", priority: 0.7 });
  for (const articleSlug of ALL_ARTICLE_SLUGS) {
    const article = ARTICLES[articleSlug];
    addEntry({
      url: `${siteUrl}/wissen/${articleSlug}`,
      lastModified: new Date(article.dateModified),
      changeFrequency: "monthly",
      priority: 0.6,
    });
  }

  addEntry({ url: `${siteUrl}/lexikon`, lastModified: now, changeFrequency: "monthly", priority: 0.7 });
  for (const glossarySlug of ALL_GLOSSARY_SLUGS) {
    const glossaryEntry = GLOSSARY_MAP[glossarySlug];
    addEntry({
      url: `${siteUrl}/lexikon/${glossarySlug}`,
      ...(glossaryEntry.lastReviewed ? { lastModified: new Date(glossaryEntry.lastReviewed) } : {}),
      changeFrequency: "monthly",
      priority: 0.6,
    });
  }

  addEntry({ url: `${siteUrl}/vorlagen`, lastModified: now, changeFrequency: "monthly", priority: 0.7 });
  for (const templateSlug of ALL_TEMPLATE_SLUGS) {
    addEntry({
      url: `${siteUrl}/vorlagen/${templateSlug}`,
      lastModified: now,
      changeFrequency: "monthly",
      priority: 0.6,
    });
  }

  const toolSlugs = ["schwellenwert-rechner", "fristenrechner", "ruegefrist-rechner"];
  addEntry({ url: `${siteUrl}/tools`, lastModified: now, changeFrequency: "monthly", priority: 0.8 });
  for (const toolSlug of toolSlugs) {
    addEntry({ url: `${siteUrl}/tools/${toolSlug}`, lastModified: now, changeFrequency: "monthly", priority: 0.8 });
  }

  addEntry({ url: `${siteUrl}/branchen`, lastModified: now, changeFrequency: "monthly", priority: 0.7 });
  for (const brancheSlug of ALL_BRANCHE_SLUGS) {
    addEntry({ url: `${siteUrl}/branchen/${brancheSlug}`, lastModified: now, changeFrequency: "monthly", priority: 0.7 });
  }

  let tenderRows: TenderSitemapRow[] = [];
  let companyRows: { slug: string | null; updatedAt: Date | null; logoUrl: string | null }[] = [];

  try {
    [tenderRows, companyRows] = await Promise.all([
      db
        .select({
           id: tenders.id,
           slug: tenders.slug,
           title: tenders.title,
           rawText: tenders.rawText,
           updatedAt: tenders.updatedAt,
          metadataJson: tenders.metadataJson,
          structuredJson: structuredData.jsonBlob,
           url: tenders.url,
           source: tenders.source,
           sourceKey: tenders.sourceKey,
           category: tenders.category,
          procedureType: tenders.procedureType,
        })
        .from(tenders)
        .leftJoin(structuredData, eq(structuredData.tenderId, tenders.id))
        .where(
          and(
            eq(tenders.qualityStatus, "qualified"),
            or(isNull(tenders.deadlineAt), gt(tenders.deadlineAt, now)),
          ),
        ),
      db
        .select({ slug: companyProfiles.slug, updatedAt: companyProfiles.updatedAt, logoUrl: companyProfiles.logoUrl })
        .from(companyProfiles)
        .innerJoin(scores, eq(scores.companyId, companyProfiles.id))
        .innerJoin(tenders, and(
          eq(scores.tenderId, tenders.id),
          eq(tenders.qualityStatus, "qualified"),
        ))
        .where(isNotNull(companyProfiles.slug))
        .groupBy(companyProfiles.id, companyProfiles.slug, companyProfiles.updatedAt, companyProfiles.logoUrl),
    ]) as [TenderSitemapRow[], typeof companyRows];
  } catch {
    // DB unavailable: keep only editorial URLs whose response is independent of the catalog.
    console.error("[sitemap] DB query failed, returning editorial URLs only");
    return entries.map((entry) => ({
      ...entry,
      lastModified: toIsoDate(entry.lastModified, now),
    }));
  }

  try {
    // Region, city, portal and tender pages depend on the live search index.
    // Do not advertise them while that dependency would render those pages
    // as a 200/noindex fallback.
    const tenderIndex = getMeiliClient().index("tenders");
    const meiliStats = await tenderIndex.getStats();
    if (tenderRows.length > 0 && meiliStats.numberOfDocuments > 0) {
      const nowUnix = Math.floor(now.getTime() / 1000);
      const liveSearch = await tenderIndex.search("", {
        limit: 1,
        filter: `(deadlineAt IS NULL OR deadlineAt > ${nowUnix})`,
      });
      if (liveSearch.hits.length === 0) {
        throw new Error("Meilisearch index has no live tender documents");
      }
    } else if (tenderRows.length > 0) {
      throw new Error("Meilisearch index has no documents");
    }
  } catch {
    console.error("[sitemap] Meilisearch unavailable, returning editorial URLs only");
    return entries.map((entry) => ({
      ...entry,
      lastModified: toIsoDate(entry.lastModified, now),
    }));
  }

  const contexts = tenderRows.map(getTenderContext);
  const maxTenderUpdated = contexts.reduce<Date>((max, row) => {
    const updatedAt = normalizeDate(row.updatedAt, now);
    return updatedAt > max ? updatedAt : max;
  }, new Date(0));
  const lastModified = maxTenderUpdated.getTime() > 0 ? maxTenderUpdated : now;

  entries[0].lastModified = toIsoDate(lastModified, now);
  entries[2].lastModified = toIsoDate(lastModified, now);

  const regionUpdated = new Map<string, Date>();
  const cityUpdated = new Map<string, Date>();
  const categoryRows = new Set<string>();

  for (const row of contexts) {
    const updatedAt = normalizeDate(row.updatedAt, now);
    if (row.category) categoryRows.add(row.category);
    if (row.bundesland) {
      const previous = regionUpdated.get(row.bundesland);
      if (!previous || updatedAt > previous) regionUpdated.set(row.bundesland, updatedAt);
    }
    if (row.city) {
      const previous = cityUpdated.get(row.city);
      if (!previous || updatedAt > previous) cityUpdated.set(row.city, updatedAt);
    }
  }

  // Category and portal roots use live catalog results in their main content.
  // Do not advertise empty roots: their templates intentionally mark them noindex.
  for (const [category, catSlug] of Object.entries(CATEGORY_SLUGS)) {
    if (!catSlug || !categoryRows.has(category)) continue;
    addEntry({
      url: `${siteUrl}/ausschreibungen/${catSlug}`,
      lastModified: now,
      changeFrequency: "daily",
      priority: 0.8,
    });
  }
  for (const portalSlug of ALL_PORTAL_SLUGS) {
    const portal = PORTALS[portalSlug];
    if (!contexts.some((row) => portal.sourceValues.includes(row.source))) continue;
    addEntry({
      url: `${siteUrl}/ausschreibungen/${portalSlug}`,
      lastModified: now,
      changeFrequency: "daily",
      priority: 0.8,
    });
  }

  // Region/city pages are current-result landings, so only publish combinations
  // that can render at least one qualified/open tender.
  for (const [bundesland, blSlug] of Object.entries(BUNDESLAND_SLUGS)) {
    const updatedAt = regionUpdated.get(bundesland);
    if (!updatedAt) continue;
    addEntry({
      url: `${siteUrl}/ausschreibungen/region/${blSlug}`,
      lastModified: updatedAt,
      changeFrequency: "daily",
      priority: 0.7,
    });
  }
  for (const citySlug of ALL_CITY_SLUGS) {
    const city = CITY_SLUG_MAP[citySlug];
    const updatedAt = city ? cityUpdated.get(city.label) : undefined;
    if (!updatedAt) continue;
    addEntry({
      url: `${siteUrl}/ausschreibungen/stadt/${citySlug}`,
      lastModified: updatedAt,
      changeFrequency: "daily",
      priority: 0.7,
    });
  }
  // Procedure roots and CPV roots are editorial landing pages. Their category
  // variants are only useful when the catalog contains a matching result.
  for (const procedureSlug of ALL_PROCEDURE_TYPE_SLUGS) {
    addEntry({
      url: `${siteUrl}/ausschreibungen/verfahren/${procedureSlug}`,
      lastModified: now,
      changeFrequency: "weekly",
      priority: 0.6,
    });
  }
  for (const cpvCode of ALL_CPV_CODES) {
    addEntry({
      url: `${siteUrl}/ausschreibungen/cpv/${cpvCode}`,
      lastModified: now,
      changeFrequency: "weekly",
      priority: 0.6,
    });
  }

  for (const portalSlug of ALL_PORTAL_SLUGS) {
    const portal = PORTALS[portalSlug];
    const portalRows = contexts.filter((row) => portal.sourceValues.includes(row.source));
    const portalCategories = new Set(portalRows.map((row) => row.category).filter((category): category is string => Boolean(category)));
    const portalRegions = new Set(portalRows.map((row) => row.bundesland).filter((region): region is string => Boolean(region)));
    const portalCities = new Set(portalRows.map((row) => row.city).filter((city): city is string => Boolean(city)));

    for (const category of portalCategories) {
      const catSlug = CATEGORY_SLUGS[category];
      if (!catSlug) continue;
      addEntry({
        url: `${siteUrl}/ausschreibungen/${portalSlug}/${catSlug}`,
        lastModified: lastModified,
        changeFrequency: "weekly",
        priority: 0.6,
      });
    }
    for (const bundesland of portalRegions) {
      const blSlug = BUNDESLAND_SLUGS[bundesland];
      if (!blSlug) continue;
      addEntry({
        url: `${siteUrl}/ausschreibungen/${portalSlug}/region/${blSlug}`,
        lastModified: lastModified,
        changeFrequency: "weekly",
        priority: 0.5,
      });
    }
    for (const cityName of portalCities) {
      const citySlug = ALL_CITY_SLUGS.find((slug) => CITY_SLUG_MAP[slug]?.label === cityName);
      if (!citySlug) continue;
      addEntry({
        url: `${siteUrl}/ausschreibungen/${portalSlug}/stadt/${citySlug}`,
        lastModified: lastModified,
        changeFrequency: "weekly",
        priority: 0.5,
      });
    }
  }

  for (const procedureSlug of ALL_PROCEDURE_TYPE_SLUGS) {
    const databaseValues = getProcedureDatabaseValues(procedureSlug);
    for (const category of categoryRows) {
      if (!contexts.some((row) => databaseValues.includes(row.procedureType ?? "") && row.category === category)) continue;
      const catSlug = CATEGORY_SLUGS[category];
      if (!catSlug) continue;
      addEntry({
        url: `${siteUrl}/ausschreibungen/verfahren/${procedureSlug}/${catSlug}`,
        lastModified,
        changeFrequency: "weekly",
        priority: 0.5,
      });
    }
  }

  const indexableCpvCategoryKeys = getIndexableCpvCategoryKeys(contexts);
  for (const cpvCode of ALL_CPV_CODES) {
    for (const category of categoryRows) {
      if (!indexableCpvCategoryKeys.has(`${cpvCode}\0${category}`)) continue;
      const catSlug = CATEGORY_SLUGS[category];
      if (!catSlug) continue;
      addEntry({
        url: `${siteUrl}/ausschreibungen/cpv/${cpvCode}/${catSlug}`,
        lastModified,
        changeFrequency: "weekly",
        priority: 0.4,
      });
    }
  }

  for (const row of contexts) {
    // SEO: thin detail rows stay out of the sitemap (reachable via listings)
    if (!hasIndexableTenderDetail(row)) continue;
    const slug = getCanonicalTenderSlug(
      row.slug,
      row.title,
      row.metadataJson,
      row.rawText?.trim() ? row.structuredJson : null,
    );
    addEntry({
      url: `${siteUrl}/ausschreibung/${row.id}/${slug}`,
      lastModified: row.updatedAt ?? now,
      changeFrequency: "daily",
      priority: 0.6,
    });
  }

  for (const row of companyRows) {
    if (!row.slug) continue;
    addEntry({
      url: `${siteUrl}/p/${row.slug}`,
      lastModified: row.updatedAt ?? now,
      changeFrequency: "weekly",
      priority: 0.5,
      ...(row.logoUrl ? { images: [row.logoUrl] } : {}),
    });
  }

  try {
    const clientRows = await db
      .select({
        client: sql<string>`(${tenders.metadataJson}::jsonb->>'client')`.as("client"),
        count: sql<number>`count(*)::int`.as("count"),
        maxUpdated: sql<Date>`max(${tenders.updatedAt})`.as("max_updated"),
      })
      .from(tenders)
      .where(
        and(
          eq(tenders.qualityStatus, "qualified"),
          or(isNull(tenders.deadlineAt), gt(tenders.deadlineAt, now)),
          sql`(${tenders.metadataJson}::jsonb->>'client') IS NOT NULL`,
        ),
      )
      .groupBy(sql`(${tenders.metadataJson}::jsonb->>'client')`)
      .having(sql`count(*) >= 3`);

    for (const row of clientRows) {
      const agency = getIndexableAgency(row.client);
      if (!agency) continue;
      addEntry({
        url: `${siteUrl}/auftraggeber/${agency.slug}`,
        lastModified: row.maxUpdated ?? now,
        changeFrequency: "daily",
        priority: 0.6,
      });
    }
  } catch {
    console.error("[sitemap] Agency query failed, skipping agency entries");
  }

  return entries.map((entry) => ({
    ...entry,
    lastModified: toIsoDate(entry.lastModified, now),
  }));
}
