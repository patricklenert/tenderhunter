import { projectPublicTenderRecord } from "@/lib/public-content-quality";
import { normalizeStructured, type StructuredFallbackFacts, type StructuredData } from "@/lib/structurer";
import { readPublicTenderMeta, type TenderMeta } from "@/lib/tender-meta";
import { sanitizeStructuredValue } from "@/lib/text-normalization";

interface PublicTenderDetailFallbackInput {
  title: string | null;
  metadataJson: unknown;
  staleStructuredJson?: unknown;
  source?: string;
  sourceUrl?: string | null;
  fallbackFacts: StructuredFallbackFacts;
  summaryFallbacks?: readonly unknown[];
  descriptionMarkdownFallbacks?: readonly unknown[];
  accessLimited?: boolean;
  accessLimitedDescriptionMarkdown?: unknown;
}

export const projectPublicTenderDetailFallback = (input: PublicTenderDetailFallbackInput): {
  structured: StructuredData;
  display: ReturnType<typeof projectPublicTenderRecord>;
} => {
  const title = input.title ?? "";
  const tenderMeta = readPublicTenderMeta(input.metadataJson, {
    title,
    source: input.source,
    sourceUrl: input.sourceUrl,
  });
  const metadataStructured = normalizeStructured(
    sanitizeStructuredValue(input.metadataJson),
    title,
    input.fallbackFacts,
  );
  const staleStructured = input.staleStructuredJson === undefined
    ? null
    : normalizeStructured(input.staleStructuredJson, title, input.fallbackFacts);
  const structured = staleStructured ?? metadataStructured;
  const display = projectPublicTenderRecord({
    title: input.title,
    metadata: input.metadataJson,
    structured,
    clientFallbacks: [tenderMeta.client, input.fallbackFacts.buyer],
    locationFallbacks: [input.fallbackFacts.location, tenderMeta.location],
    summaryFallbacks: [
      ...(input.summaryFallbacks ?? []),
      tenderMeta.description,
    ],
    preferredDescriptionMarkdownFallbacks: input.accessLimited
      ? [input.accessLimitedDescriptionMarkdown]
      : [],
    descriptionMarkdownFallbacks: [
      metadataStructured.descriptionMarkdown,
      tenderMeta.descriptionMarkdown,
      ...(input.descriptionMarkdownFallbacks ?? []),
    ],
  });

  return {
    structured,
    display,
  };
};

/**
 * Shared projection for the cached-detail API path (the modal's primary
 * source). Kept next to the SSR fallback so the modal, the detail page and
 * the Meilisearch index share the same validated summary fallback chain,
 * including `fallbackFacts.summary`.
 */
export const projectCachedPublicTenderDetail = (input: {
  title: string | null;
  cachedMeta: TenderMeta;
  tenderMeta: TenderMeta;
  structured: StructuredData;
  fallbackFacts: StructuredFallbackFacts;
  cachedAccessFallback: { description: string; descriptionMarkdown: string } | null;
}): ReturnType<typeof projectPublicTenderRecord> => {
  const descriptionMarkdownCandidate = input.cachedAccessFallback
    ? input.cachedAccessFallback.descriptionMarkdown
    : input.structured.descriptionMarkdown;
  return projectPublicTenderRecord({
    title: input.title,
    metadata: [input.cachedMeta, input.tenderMeta],
    structured: input.structured,
    clientFallbacks: [input.fallbackFacts.buyer],
    locationFallbacks: [input.fallbackFacts.location, input.cachedMeta.location, input.tenderMeta.location],
    summaryFallbacks: [
      input.cachedAccessFallback?.description,
      input.fallbackFacts.summary,
      input.fallbackFacts.scope,
    ],
    preferredDescriptionMarkdownFallbacks: [descriptionMarkdownCandidate],
    descriptionMarkdownFallbacks: [input.cachedMeta.descriptionMarkdown, input.tenderMeta.descriptionMarkdown],
  });
};

/**
 * Shared SEO metadata projection for the detail page. Uses the same
 * fallbackFacts as the rendered body so `<meta>` location/client never
 * diverge from the visible Standort/Auftraggeber.
 */
export const projectPublicTenderSeoFacts = (input: {
  title: string | null;
  metadataJson: unknown;
  structuredJson?: unknown;
  source?: string | null;
  fallbackFacts: StructuredFallbackFacts;
}): { title: string; client: string; location: string } => {
  const tenderMeta = readPublicTenderMeta(input.metadataJson, {
    title: input.title,
    source: input.source ?? undefined,
  });
  const structured = normalizeStructured(
    sanitizeStructuredValue(input.structuredJson ?? input.metadataJson),
    input.title ?? "",
    input.fallbackFacts,
  );
  const display = projectPublicTenderRecord({
    title: input.title,
    metadata: { client: tenderMeta.client, location: tenderMeta.location },
    structured,
    clientFallbacks: [tenderMeta.client, input.fallbackFacts.buyer],
    locationFallbacks: [structured.hard_facts.location, tenderMeta.location, input.fallbackFacts.location],
  });
  return {
    title: display.title ?? "",
    client: display.client ?? "",
    location: display.location ?? "",
  };
};
