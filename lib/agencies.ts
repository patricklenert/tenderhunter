import { normalizePublicClient } from "@/lib/public-content-quality";

// SEO: Agency/Auftraggeber slug normalization for /auftraggeber/[slug] landing pages.
// Normalizes free-text client names into URL-safe slugs for consistent matching.

const UMLAUT_MAP: Record<string, string> = {
  ä: "ae",
  ö: "oe",
  ü: "ue",
  Ä: "Ae",
  Ö: "Oe",
  Ü: "Ue",
  ß: "ss",
};

function replaceUmlauts(str: string): string {
  return str.replace(/[äöüÄÖÜß]/g, (ch) => UMLAUT_MAP[ch] ?? ch);
}

/**
 * Normalize a client/agency name into a URL-safe slug.
 * Examples:
 *   "Stadt München" → "stadt-muenchen"
 *   "Bundesministerium für Verkehr" → "bundesministerium-fuer-verkehr"
 *   "Landeshauptstadt München" → "landeshauptstadt-muenchen"
 */
export function normalizeAgencySlug(client: string): string {
  return replaceUmlauts(client)
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9\s-]/g, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 120);
}

/**
 * Check if a client string normalizes to a given slug.
 * Used for matching tenders to agency pages without a DB column.
 */
export function clientMatchesSlug(client: string, slug: string): boolean {
  return normalizeAgencySlug(client) === slug;
}

const AGENCY_ARTIFACT_MARKERS = [
  "nicht ermittelbar",
  "nicht verfuegbar",
  "nicht verfügbar",
  "nicht einsehbar",
  "nicht erkennbar",
  "cookie",
  "zugriff",
  "freischalten",
  "paywall",
  "e vergabe",
  "evergabe",
  "vergabeportal",
  "vergabeplattform",
  "postanschrift",
  "bekanntmachung",
  "bezeichnung",
  "angaben zum auftraggeber",
  "name und adresse",
];

/** Exclude scraped field labels and placeholders from public agency pages. */
export function isIndexableAgencyName(value: string | null | undefined): value is string {
  const name = value?.trim() ?? "";
  if (name.length < 5 || !/[\p{L}]/u.test(name)) return false;
  const normalized = name.toLocaleLowerCase("de-DE").replace(/[-–—]/g, " ");
  return !/^(?:client|auftraggeber|vergabestelle|ausschreibungsstelle|n\/a|na|unknown|unbekannt|none|null|-)\s*:?[\s-]*$/iu.test(name)
    && !AGENCY_ARTIFACT_MARKERS.some((marker) => normalized.includes(marker));
}

/** Apply the same public-content filtering before emitting or resolving an agency URL. */
export function getIndexableAgency(value: unknown): { name: string; slug: string } | null {
  const name = normalizePublicClient(value);
  if (!isIndexableAgencyName(name)) return null;

  const slug = normalizeAgencySlug(name);
  return slug.length >= 3 ? { name, slug } : null;
}

/**
 * SEO: different scraped spellings of the same buyer (em dash vs "?", commas,
 * parentheses) normalize to the SAME slug and therefore one /auftraggeber/
 * URL. Resolve such a slug to all matching raw client strings plus one
 * deterministic canonical name — otherwise the unordered DB groupBy decides
 * which variant's tenders the profile shows, and page content flips between
 * runs (GSC "Duplicate, Google chose different canonical" neighbourhood).
 * Only same-slug variants are merged; never across different slugs.
 */
export function resolveAgencySlugGroup(
  clients: Iterable<string>,
  slug: string,
): { canonicalAgency: { name: string; slug: string }; variants: string[] } | null {
  const variants: string[] = [];
  for (const client of clients) {
    if (getIndexableAgency(client)?.slug === slug) variants.push(client);
  }
  if (variants.length === 0) return null;
  // Codepoint order: locale collation ignores punctuation, which makes the
  // pick unstable for comma/dash variants of the same name.
  const canonicalRaw = [...variants].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))[0];
  const canonicalAgency = getIndexableAgency(canonicalRaw);
  return canonicalAgency ? { canonicalAgency, variants } : null;
}
