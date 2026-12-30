import type { Bundesland } from "@/lib/bundesland";

export type PublicSourceDefinition = {
  sourceKey: string;
  label: string;
  emptyAllowed: boolean;
  supportsContinuation: boolean;
  /** Sources whose portal is permanently dead or blocks the server: runs and continuations skip them. */
  disabled?: boolean;
  disabledReason?: string;
  /** Minimum pause before the next continuation of this source (default 30 s). */
  continuationDelayMs?: number;
};

/**
 * Sources that are switched off permanently. Scheduler ticks and full runs
 * must not spend browser/fetch budget (and retry backoff loops) on portals
 * that cannot return tenders anymore.
 */
const DISABLED_SOURCES: Record<string, string> = {
  // evergabe.de: CloudWAF (T-Systems OTC) blocks the server since 2026-08 —
  // plain fetch answers HTTP 418, the browser gets nginx 403; the portal
  // delivered 2 tenders in total.
  evergabe: "Portal blockiert Server-IP mit CloudWAF (HTTP 418 via fetch, 403 via Browser) seit 2026-08.",
  // Cosinex rebuilt vergabe.stadt-koeln.de without a CPV overview (2026-09):
  // categoryOverview answers 200 with zero cpvCode links, search.do answers 400.
  "nrw-stadt-koeln": "Cosinex-Portal umgebaut: keine CPV-Listung mehr, Search-Endpoint liefert 400 (seit 2026-09).",
  // dtvp.de projectForwarding.do detail URLs redirect to the Keycloak login
  // ("Anmeldung fuer Unternehmen") since 2026-12: every detail is blocked, the
  // cursor stalled at page 2492 with ~1500 pending details. dtvp content is
  // covered by the service.bund.de RSS (bund-rss) instead.
  dtvp: "Detail-URLs leiten auf die Keycloak-Anmeldung weiter (seit 2026-12), 0 verwertbare Details; Inhalte laufen ueber service.bund.de RSS (bund-rss).",
  // vergabe.niedersachsen.de project rooms answer the access gate "Um Zugriff
  // auf dieses Modul zu erhalten" (participation_required) in the browser since
  // the Satellite frontend change (~2026-07); the welcome table only lists
  // Ex-ante/Ex-post announcements without deadlines. 71 tenders (06-07/2026),
  // zero qualified, nothing since.
  niedersachsen: "Projektraeume antworten mit Zugriffs-Gate seit Frontend-Umbau (~2026-07); Liste enthaelt nur Ex-ante/Ex-post-Meldungen ohne Fristen, 0 qualifizierte Ausschreibungen seit 2026-07.",
  // NetServer-Familie (seit 2026-11 aktiv, nie eine qualifizierte Ausschreibung
  // geliefert): Die GetPublication- und DataProvider-Detail-Endpunkte rendern
  // anonym nur die Login-/Portalschale — fetch findet 0 Dokumente, die Tenders
  // stranden contentless in manual_review (~200/Woche). Ausnahme net-berlin:
  // dort wird die "Firmenhilfe"-Bedienungsanleitung als einziges Dokument
  // heruntergeladen und landete als Junk-Rohtext (durch Validator-Lücke,
  // 2026-12-23 geschlossen). Details sind login-gesperrt; Inhalte dieser
  // Bundesländer laufen nicht über Alternativquellen.
  "net-sachsen": "NetServer-Detailseiten rendern anonym nur die Portalschale (Login), 0 qualifizierte Ausschreibungen seit Aktivierung.",
  "net-sachsen-sib": "NetServer-Detailseiten rendern anonym nur die Portalschale (Login), 0 qualifizierte Ausschreibungen seit Aktivierung.",
  "net-muenchen": "NetServer-Detailseiten rendern anonym nur die Portalschale (Login), 0 qualifizierte Ausschreibungen seit Aktivierung.",
  "net-landbw": "NetServer-Detailseiten rendern anonym nur die Portalschale (Login), 0 qualifizierte Ausschreibungen seit Aktivierung.",
  "net-hessen": "NetServer-Detailseiten rendern anonym nur die Portalschale (Login), 0 qualifizierte Ausschreibungen seit Aktivierung.",
  "net-berlin": "NetServer-Detailseite liefert nur die Firmenhilfe-Bedienungsanleitung als Dokument, keine Ausschreibungsinhalte (Login-Gate).",
  "net-mecklenburg-vorpommern": "NetServer-Detailseiten rendern anonym nur die Portalschale (Login), 0 qualifizierte Ausschreibungen seit Aktivierung.",
  "net-rhein-neckar": "NetServer-Detailseiten rendern anonym nur die Portalschale (Login), 0 qualifizierte Ausschreibungen seit Aktivierung.",
  "net-bremen": "NetServer-Detailseiten rendern anonym nur die Portalschale (Login), 0 qualifizierte Ausschreibungen seit Aktivierung.",
  "net-saarland": "NetServer-Detailseiten rendern anonym nur die Portalschale (Login), 0 qualifizierte Ausschreibungen seit Aktivierung.",
};

export const getPublicSourceDisabledReason = (sourceKey: string): string | null =>
  DISABLED_SOURCES[sourceKey] ?? null;

const FIXED_SOURCES: Record<string, PublicSourceDefinition> = {
  "berlin-html": { sourceKey: "berlin-html", label: "Berlin", emptyAllowed: false, supportsContinuation: true },
  "bayern-api": { sourceKey: "bayern-api", label: "Bayern", emptyAllowed: false, supportsContinuation: true },
  "hamburg-de": { sourceKey: "hamburg-de", label: "Hamburg", emptyAllowed: false, supportsContinuation: true },
  "bund-rss": { sourceKey: "bund-rss", label: "Bund RSS", emptyAllowed: true, supportsContinuation: false },
  // One HTTP sweep covers 60 listing pages (~600 tenders) in under a minute;
  // an hourly continuation keeps the window fresh without hammering the portal.
  "evergabe-online": {
    sourceKey: "evergabe-online",
    label: "eVergabe Bund",
    emptyAllowed: false,
    supportsContinuation: true,
    continuationDelayMs: 60 * 60 * 1000,
  },
  dtvp: { sourceKey: "dtvp", label: "DTVP", emptyAllowed: false, supportsContinuation: true },
  ted: { sourceKey: "ted", label: "TED", emptyAllowed: false, supportsContinuation: true },
  bauportal: { sourceKey: "bauportal", label: "Bauportal", emptyAllowed: false, supportsContinuation: true },
  evergabe: { sourceKey: "evergabe", label: "eVergabe", emptyAllowed: false, supportsContinuation: true },
  bundesimmobilien: { sourceKey: "bundesimmobilien", label: "Bundesimmobilien", emptyAllowed: true, supportsContinuation: false },
  niedersachsen: { sourceKey: "niedersachsen", label: "Niedersachsen", emptyAllowed: false, supportsContinuation: true },
  "e-vergabe-sh": { sourceKey: "e-vergabe-sh", label: "Schleswig-Holstein", emptyAllowed: false, supportsContinuation: true },
  thueringen: { sourceKey: "thueringen", label: "Thüringen", emptyAllowed: false, supportsContinuation: true },
  "evergabe-nrw": { sourceKey: "evergabe-nrw", label: "eVergabe NRW", emptyAllowed: false, supportsContinuation: true },
  "net-bremen": { sourceKey: "net-bremen", label: "Bremen", emptyAllowed: false, supportsContinuation: true },
  "net-saarland": { sourceKey: "net-saarland", label: "Saarland", emptyAllowed: false, supportsContinuation: true },
  "sachsen-anhalt": { sourceKey: "sachsen-anhalt", label: "Sachsen-Anhalt", emptyAllowed: false, supportsContinuation: true },
  "evergabe-de": { sourceKey: "evergabe-de", label: "deutsche-eVergabe (bundesweit)", emptyAllowed: false, supportsContinuation: true },
  "it-ausschreibung": { sourceKey: "it-ausschreibung", label: "IT-Ausschreibung.de (Aggregator)", emptyAllowed: true, supportsContinuation: true },
  bemz: { sourceKey: "bemz", label: "oeffentlichevergabe.de (BEMZ)", emptyAllowed: true, supportsContinuation: false },
};

const DYNAMIC_SOURCES = new Set([
  "nrw-brandenburg",
  "nrw-rlp-land",
  "nrw-rlp-central",
  "nrw-rlp-lbb",
  "nrw-rlp-lbm",
  "nrw-metropoleruhr",
  "nrw-vmp-rheinland",
  "nrw-blb-nrw",
  "nrw-westfalen",
  "nrw-stadt-koeln",
  "nrw-wirtschaftsregion-aachen",
  "nrw-vergabeportal-bw",
  "net-sachsen",
  "net-sachsen-sib",
  "net-muenchen",
  "net-landbw",
  "net-hessen",
  "net-berlin",
  "net-mecklenburg-vorpommern",
  "net-rhein-neckar",
]);

const SOURCE_ALIASES: Record<string, string> = {
  dtvp: "dtvp",
  "d-t-v-p": "dtvp",
  "dtvp.de": "dtvp",
  ted: "ted",
  "ted.europa.eu": "ted",
  "e-vergabe": "evergabe",
  evergabe: "evergabe",
  "evergabe.de": "evergabe",
  hamburg: "hamburg-de",
  "hamburg-de": "hamburg-de",
  bayern: "bayern-api",
  "bayern-api": "bayern-api",
  "bund-rss": "bund-rss",
  bund: "bund-rss",
  "service.bund.de": "bund-rss",
  "evergabe-online": "evergabe-online",
  "e-vergabe-online": "evergabe-online",
  "e-vergabe-online.de": "evergabe-online",
  "evergabe-online.de": "evergabe-online",
  "evergabe online": "evergabe-online",
  "e-vergabe bund": "evergabe-online",
  "evergabe bund": "evergabe-online",
  "bund-evergabe": "evergabe-online",
  bauportal: "bauportal",
  "bauportal-deutschland": "bauportal",
  bundesimmobilien: "bundesimmobilien",
  niedersachsen: "niedersachsen",

  // The deutsche-eVergabe platform publishes every client on one API. Bayern
  // keeps its own scraper (BL=09); the nationwide source covers the rest.
  "evergabe-de": "evergabe-de",
  "deutsche-evergabe": "evergabe-de",
  "deutsche.evergabe": "evergabe-de",
  "deutsche evergabe": "evergabe-de",
  "deutsche-evergabe.de": "evergabe-de",

  // IT-Aggregator (republished IT tenders with public summaries; details are
  // login-walled there, so we keep the aggregator page as the source URL).
  "it-ausschreibung": "it-ausschreibung",
  "it ausschreibung": "it-ausschreibung",
  "it-ausschreibung.de": "it-ausschreibung",

  // Bekanntmachungsservice (BEMZ) open-data API on oeffentlichevergabe.de.
  bemz: "bemz",
  oeffentlichevergabe: "bemz",
  "oeffentliche vergabe": "bemz",
  "oeffentliche-vergabe": "bemz",
  "oeffentlichevergabe.de": "bemz",

  // Berlin's HTML listing links to RIB detail pages. Keep both labels on the
  // same scraper key so identity backfills do not split one source in two.
  berlin: "berlin-html",
  "berlin-html": "berlin-html",
  "berlin-rib": "berlin-html",
  "berlin/rib": "berlin-html",
  "berlin / rib": "berlin-html",
  "rib berlin": "berlin-html",
  rib: "berlin-html",
  "rib-berlin": "berlin-html",
  "meinauftrag.rib.de": "berlin-html",
  "vergabe-berlin": "berlin-html",

  // Schleswig-Holstein and Thüringen display names used by older rows and
  // manual reprocess requests.
  "schleswig-holstein": "e-vergabe-sh",
  "schleswig holstein": "e-vergabe-sh",
  "e-vergabe-sh": "e-vergabe-sh",
  "evergabe-sh": "e-vergabe-sh",
  "e-vergabe-sh.de": "e-vergabe-sh",
  sh: "e-vergabe-sh",
  thueringen: "thueringen",
  thüringen: "thueringen",
  thuringia: "thueringen",
  "verwaltung.thueringen.de": "thueringen",
  "vergabe-thueringen": "thueringen",

  // The NRW scraper has a few historically named VMP variants. These aliases
  // intentionally remain exact rather than matching every "vergabe" label.
  nrw: "evergabe-nrw",
  "nrw-portal": "evergabe-nrw",
  "vergabe-nrw": "evergabe-nrw",
  "e-vergabe-nrw": "evergabe-nrw",
  "evergabe-nrw": "evergabe-nrw",
  "evergabe nrw": "evergabe-nrw",
  "netserver berlin": "net-berlin",
  "evergabe.nrw.de": "evergabe-nrw",
  "evergabe-nrw.de": "evergabe-nrw",

  // NetServer labels and hostnames.
  "net-sachsen": "net-sachsen",
  sachsen: "net-sachsen",
  "netserver sachsen": "net-sachsen",
  "evergabe.sachsen.de": "net-sachsen",
  "net-sachsen-sib": "net-sachsen-sib",
  "sachsen-sib": "net-sachsen-sib",
  "netserver sachsen sib": "net-sachsen-sib",
  "sachsen-vergabe.de": "net-sachsen-sib",
  "net-muenchen": "net-muenchen",
  muenchen: "net-muenchen",
  münchen: "net-muenchen",
  "vergabe.muenchen.de": "net-muenchen",
  "net-landbw": "net-landbw",
  landbw: "net-landbw",
  "baden-wuerttemberg": "net-landbw",
  "vergabe.landbw.de": "net-landbw",
  "net-hessen": "net-hessen",
  hessen: "net-hessen",
  "vergabe.hessen.de": "net-hessen",
  "net-berlin": "net-berlin",
  "berlin-netserver": "net-berlin",
  "vergabekooperation.berlin": "net-berlin",
  "net-mecklenburg-vorpommern": "net-mecklenburg-vorpommern",
  "mecklenburg-vorpommern-netserver": "net-mecklenburg-vorpommern",
  "vergabe.mv-regierung.de": "net-mecklenburg-vorpommern",
  "net-rhein-neckar": "net-rhein-neckar",
  "rhein-neckar": "net-rhein-neckar",
  "vergabe.vmstart.de": "net-rhein-neckar",

  // Bremen and Saarland use the standard NetServer publication portal.
  bremen: "net-bremen",
  "net-bremen": "net-bremen",
  "bremen-netserver": "net-bremen",
  "netserver bremen": "net-bremen",
  "vergabe-bremen": "net-bremen",
  "vergabe.bremen.de": "net-bremen",
  saarland: "net-saarland",
  "net-saarland": "net-saarland",
  "saarland-netserver": "net-saarland",
  "netserver saarland": "net-saarland",
  "vergabe-saarland": "net-saarland",
  "vergabe.saarland": "net-saarland",

  // The state portal publishes a public wrapper around the underlying tender.
  "sachsen-anhalt": "sachsen-anhalt",
  "sachsen anhalt": "sachsen-anhalt",
  "evergabe-sachsen-anhalt": "sachsen-anhalt",
  "net-sachsen-anhalt": "sachsen-anhalt",
  "vergabe-sachsen-anhalt": "sachsen-anhalt",
  "evergabe.sachsen-anhalt.de": "sachsen-anhalt",
};

for (const sourceKey of DYNAMIC_SOURCES) {
  const shortKey = sourceKey.replace(/^nrw-/, "");
  if (!SOURCE_ALIASES[shortKey]) SOURCE_ALIASES[shortKey] = sourceKey;
  if (!SOURCE_ALIASES[sourceKey]) SOURCE_ALIASES[sourceKey] = sourceKey;
}

const normalizeSourceToken = (value: string): string => value
  .trim()
  .toLowerCase()
  .replace(/\/+$/, "")
  .replace(/^www\./, "")
  .replace(/[_.]+/g, ".")
  .replace(/\s+/g, " ");

const hostMatches = (hostname: string, domain: string): boolean =>
  hostname === domain || hostname.endsWith(`.${domain}`);

interface HostSourceRule {
  domains: string[];
  sourceKey: string;
  path?: RegExp;
}

const HOST_SOURCE_RULES: HostSourceRule[] = [
  { domains: ["dtvp.de"], sourceKey: "dtvp" },
  { domains: ["ted.europa.eu"], sourceKey: "ted" },
  { domains: ["bauportal-deutschland.de"], sourceKey: "bauportal" },
  { domains: ["evergabe.de"], sourceKey: "evergabe" },
  { domains: ["bundesimmobilien.de"], sourceKey: "bundesimmobilien" },
  { domains: ["vergabe.niedersachsen.de"], sourceKey: "niedersachsen" },
  { domains: ["auftraege.bayern.de"], sourceKey: "bayern-api" },
  { domains: ["portal.deutsche-evergabe.de"], sourceKey: "bayern-api", path: /BL=09/ },
  { domains: ["portal.deutsche-evergabe.de"], sourceKey: "bayern-api", path: /BL=09/ },
  { domains: ["deutsche-evergabe.de"], sourceKey: "evergabe-de" },
  { domains: ["it-ausschreibung.de"], sourceKey: "it-ausschreibung" },
  { domains: ["hamburg.de", "vergabe-hamburg.de"], sourceKey: "hamburg-de", path: /ausschreib|vergabe/i },
  { domains: ["service.bund.de"], sourceKey: "bund-rss", path: /ausschreib/i },
  { domains: ["evergabe-online.de"], sourceKey: "evergabe-online" },
  { domains: ["oeffentlichevergabe.de"], sourceKey: "bemz" },
  { domains: ["berlin.de"], sourceKey: "berlin-html", path: /vergabeplattform|ausschreib/i },
  { domains: ["meinauftrag.rib.de"], sourceKey: "berlin-html" },
  { domains: ["e-vergabe-sh.de"], sourceKey: "e-vergabe-sh" },
  { domains: ["verwaltung.thueringen.de", "thueringen.de"], sourceKey: "thueringen", path: /evergabe|vergabe|ausschreib/i },
  { domains: ["evergabe.nrw.de"], sourceKey: "evergabe-nrw" },
  { domains: ["vergabemarktplatz.brandenburg.de"], sourceKey: "nrw-brandenburg" },
  { domains: ["lbb.vergabe.rlp.de"], sourceKey: "nrw-rlp-lbb" },
  { domains: ["lbm.vergabe.rlp.de"], sourceKey: "nrw-rlp-lbm" },
  { domains: ["landesverwaltung.vergabe.rlp.de"], sourceKey: "nrw-rlp-land" },
  { domains: ["vergabe.rlp.de"], sourceKey: "nrw-rlp-central" },
  { domains: ["vergabe.metropoleruhr.de"], sourceKey: "nrw-metropoleruhr" },
  { domains: ["vmp-rheinland.de"], sourceKey: "nrw-vmp-rheinland" },
  { domains: ["evergabe.blb.nrw.de"], sourceKey: "nrw-blb-nrw" },
  { domains: ["vergabe-westfalen.de"], sourceKey: "nrw-westfalen" },
  { domains: ["vergabe.stadt-koeln.de"], sourceKey: "nrw-stadt-koeln" },
  { domains: ["vergaben-wirtschaftsregion-aachen.de"], sourceKey: "nrw-wirtschaftsregion-aachen" },
  { domains: ["vergabeportal-bw.de"], sourceKey: "nrw-vergabeportal-bw" },
  { domains: ["evergabe.sachsen.de"], sourceKey: "net-sachsen" },
  { domains: ["sachsen-vergabe.de"], sourceKey: "net-sachsen-sib" },
  { domains: ["vergabe.muenchen.de"], sourceKey: "net-muenchen" },
  { domains: ["vergabe.landbw.de"], sourceKey: "net-landbw" },
  { domains: ["vergabe.hessen.de"], sourceKey: "net-hessen" },
  { domains: ["vergabekooperation.berlin"], sourceKey: "net-berlin" },
  { domains: ["vergabe.mv-regierung.de"], sourceKey: "net-mecklenburg-vorpommern" },
  { domains: ["vergabe.vmstart.de"], sourceKey: "net-rhein-neckar" },
  { domains: ["vergabe.bremen.de"], sourceKey: "net-bremen" },
  { domains: ["vergabe.saarland"], sourceKey: "net-saarland" },
  { domains: ["evergabe.sachsen-anhalt.de"], sourceKey: "sachsen-anhalt" },
];

// Some regional portals omit the execution location. Their source still gives
// us a reliable fallback for the public location filter.
const PUBLIC_SOURCE_BUNDESLAENDER: Readonly<Record<string, Bundesland>> = {
  "berlin-html": "Berlin",
  "bayern-api": "Bayern",
  "hamburg-de": "Hamburg",
  niedersachsen: "Niedersachsen",
  "e-vergabe-sh": "Schleswig-Holstein",
  thueringen: "Thüringen",
  "evergabe-nrw": "Nordrhein-Westfalen",
  "net-bremen": "Bremen",
  "net-saarland": "Saarland",
  "sachsen-anhalt": "Sachsen-Anhalt",
  "nrw-brandenburg": "Brandenburg",
  "nrw-rlp-central": "Rheinland-Pfalz",
  "nrw-rlp-land": "Rheinland-Pfalz",
  "nrw-rlp-lbb": "Rheinland-Pfalz",
  "nrw-rlp-lbm": "Rheinland-Pfalz",
  "nrw-metropoleruhr": "Nordrhein-Westfalen",
  "nrw-vmp-rheinland": "Nordrhein-Westfalen",
  "nrw-blb-nrw": "Nordrhein-Westfalen",
  "nrw-westfalen": "Nordrhein-Westfalen",
  "nrw-stadt-koeln": "Nordrhein-Westfalen",
  "nrw-wirtschaftsregion-aachen": "Nordrhein-Westfalen",
  "nrw-vergabeportal-bw": "Baden-Württemberg",
  "net-sachsen": "Sachsen",
  "net-sachsen-sib": "Sachsen",
  "net-muenchen": "Bayern",
  "net-landbw": "Baden-Württemberg",
  "net-hessen": "Hessen",
  "net-berlin": "Berlin",
  "net-mecklenburg-vorpommern": "Mecklenburg-Vorpommern",
};

const sourceKeyFromHost = (value: string): string | null => {
  try {
    const parsed = new URL(/^https?:\/\//i.test(value) ? value : `https://${value}`);
    const hostname = parsed.hostname.toLowerCase();
    return HOST_SOURCE_RULES.find((rule) =>
      rule.domains.some((domain) => hostMatches(hostname, domain))
      && (!rule.path || rule.path.test(parsed.pathname)),
    )?.sourceKey ?? null;
  } catch {
    return null;
  }
};

export const getPublicSourceDefinition = (sourceKey: string): PublicSourceDefinition | null => {
  const key = normalizeSourceToken(sourceKey);
  const canonicalKey = SOURCE_ALIASES[key] ?? key;
  const disabledReason = getPublicSourceDisabledReason(canonicalKey);
  if (FIXED_SOURCES[canonicalKey]) {
    return disabledReason
      ? { ...FIXED_SOURCES[canonicalKey], disabled: true, disabledReason }
      : FIXED_SOURCES[canonicalKey];
  }
  if (DYNAMIC_SOURCES.has(canonicalKey)) {
    return {
      sourceKey: canonicalKey,
      label: canonicalKey,
      emptyAllowed: false,
      supportsContinuation: true,
      ...(disabledReason ? { disabled: true, disabledReason } : {}),
    };
  }
  return null;
};

/** Delay before the next continuation of a source (default 30 s; slow portals pace themselves). */
export const getPublicContinuationDelayMs = (sourceKey: string): number =>
  getPublicSourceDefinition(sourceKey)?.continuationDelayMs ?? 30_000;

export const resolvePublicSourceKey = (value: string): string | null => {
  const key = normalizeSourceToken(value);
  const alias = SOURCE_ALIASES[key] ?? SOURCE_ALIASES[value.trim().toLowerCase()] ?? value.trim();
  if (getPublicSourceDefinition(alias)) return alias;
  const inferred = sourceKeyFromHost(value.trim());
  return inferred && getPublicSourceDefinition(inferred) ? inferred : null;
};

export const inferPublicSourceKey = (source: string | null | undefined, url: string): string | null => {
  const fromSource = source ? resolvePublicSourceKey(source) : null;
  if (fromSource) return fromSource;

  try {
    const inferred = sourceKeyFromHost(url);
    if (inferred) return inferred;
  } catch {
    return null;
  }
  return null;
};

export const getPublicSourceBundesland = (
  source: string | null | undefined,
  url = "",
): Bundesland | null => {
  const sourceKey = inferPublicSourceKey(source, url);
  return sourceKey ? PUBLIC_SOURCE_BUNDESLAENDER[sourceKey] ?? null : null;
};

export const isPublicSourceKey = (value: string): boolean => getPublicSourceDefinition(value) !== null;

export const canonicalPublicTenderUrl = (value: string): string => {
  try {
    const url = new URL(value);
    url.hash = "";
    url.pathname = url.pathname.replace(/;jsessionid=[^/;?]*/gi, "");
    for (const key of Array.from(url.searchParams.keys())) {
      if (/^(?:utm_|fbclid$|gclid$|session|jsessionid|cookieCheck$)/i.test(key)) url.searchParams.delete(key);
    }
    return url.toString();
  } catch {
    return value.replace(/;jsessionid=[^/;?]*/gi, "");
  }
};

type PublicTenderIdentityInput = {
  sourceKey: string;
  sourceUrl: string;
  externalId?: string | null;
};

export const derivePublicExternalId = ({ sourceKey, sourceUrl, externalId }: PublicTenderIdentityInput): string | null => {
  if (externalId?.trim()) return externalId.trim();

  const patterns = [
    /projectForwarding\.do\?pid=(\d+)/i,
    /\/tenderdetails\.html\?[^#]*\bid=(\d+)/i,
    /\/recherche-aktueller-vergaben\?[^#]*\bidp=([^&#]+)/i,
    /(?:[?&#](?:oid|TWOID)=)([A-Za-z0-9_-]{6,})/i,
    /(?:[?&#](?:T_ID|TIDGUID|guid|noticeId)=|\/notice\/)([A-Za-z0-9_-]{6,})/i,
    /(?:\/ausschreibung\/|\/project\/)([A-Za-z0-9_-]{6,})/i,
  ];
  for (const pattern of patterns) {
    const match = sourceUrl.match(pattern);
    if (match?.[1]) return match[1];
  }

  const canonicalUrl = canonicalPublicTenderUrl(sourceUrl);
  return canonicalUrl ? `url:${sourceKey}:${canonicalUrl}` : null;
};

export const publicSourceDefinitions = (): PublicSourceDefinition[] => [
  ...Object.values(FIXED_SOURCES),
];
