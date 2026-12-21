import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { notFound } from "next/navigation";
import { NextRequest } from "next/server";
import { ALL_ARTICLE_SLUGS } from "../lib/articles";
import { getIndexableAgency, resolveAgencySlugGroup } from "../lib/agencies";
import { matchesCpvCode } from "../lib/cpv-codes";
import { getListingRobots, getPaginationHref, NOINDEX_FOLLOW } from "../lib/seo-indexability";
import { dependencyUnavailableResponse, optionalPublicRows, rethrowPublicDataError } from "../lib/public-route-resilience";
import { isCanonicalTenderId } from "../lib/tender-canonical";
import { getSiteUrl } from "../lib/site-config";
import { decodeRouteParam } from "../lib/route-params";
import { isKnownPublicAusschreibungenPath, isKnownPublicStaticPath, proxy } from "../proxy";

assert.equal(getListingRobots({}, 1, true), undefined);
assert.deepEqual(getListingRobots({ q: "bau" }, 1, true), { index: false, follow: true });
assert.deepEqual(getListingRobots({ page: "2" }, 1, true), { index: false, follow: true });
assert.deepEqual(getListingRobots({ filter: "bau" }, 1, true), { index: false, follow: true });
assert.deepEqual(NOINDEX_FOLLOW, { index: false, follow: true });
assert.equal(getPaginationHref("/ausschreibungen/bauarbeiten", 1), "/ausschreibungen/bauarbeiten");
assert.equal(getPaginationHref("/ausschreibungen/bauarbeiten", 2), "/ausschreibungen/bauarbeiten?page=2");
assert.equal(isCanonicalTenderId("3859", 3859), true);
assert.equal(isCanonicalTenderId("0003859", 3859), false);
assert.equal(isKnownPublicAusschreibungenPath(["ausschreibungen", "stadt", "berlin"]), true);
assert.equal(isKnownPublicAusschreibungenPath(["ausschreibungen", "stadt", "not-a-city"]), false);
assert.equal(isKnownPublicAusschreibungenPath(["ausschreibungen", "stadt", "berlin", "not-a-category"]), false);
assert.equal(isKnownPublicAusschreibungenPath(["ausschreibungen", "dtvp", "region", "bayern"]), true);
assert.equal(isKnownPublicAusschreibungenPath(["ausschreibungen", "dtvp", "region", "not-a-region"]), false);
assert.equal(isKnownPublicAusschreibungenPath(["ausschreibungen", "cpv", "99999999"]), false);
assert.equal(isKnownPublicStaticPath(["lexikon", "freihändige-vergabe"]), true);
assert.equal(isKnownPublicStaticPath(["lexikon", "freih%C3%A4ndige-vergabe"]), true);
assert.equal(isKnownPublicStaticPath(["lexikon", "not-a-real-term"]), false);
assert.equal(isKnownPublicStaticPath(["wissen", "schwellenwerte-vergabe-2025"]), true);
assert.equal(isKnownPublicStaticPath(["wissen", "not-a-real-article"]), false);
assert.equal(matchesCpvCode("34144510", "34000000"), true);
assert.equal(matchesCpvCode("90911200-4", "90911000"), true);
assert.equal(matchesCpvCode("72000000", "71000000"), false);
const cpvRootRoute = readFileSync("app/ausschreibungen/cpv/[code]/page.tsx", "utf8");
assert.match(cpvRootRoute, /getCpvCodePrefix\(code\)/, "CPV root pages must query matching CPV subdivisions");
assert.match(cpvRootRoute, /left\(regexp_replace\(cpv\.value, '\[\^0-9\]', '', 'g'\), 8\) LIKE/, "CPV root pages must use the same prefix matching as sitemap taxonomy generation");
assert.match(cpvRootRoute, /'cpv_codes',[\s\S]*'cpvCodes'/, "CPV root pages must support both structured-data CPV key variants");
assert.doesNotMatch(cpvRootRoute, /\?\| array\[/, "CPV root pages must not use exact-only JSON array matching");
assert.equal(decodeRouteParam("freih%C3%A4ndige-vergabe"), "freihändige-vergabe");
assert.equal(decodeRouteParam("malformed%"), "malformed%");
assert.match(
  readFileSync("app/lexikon/[slug]/page.tsx", "utf8"),
  /decodeRouteParam/,
  "Unicode glossary route params must be decoded before lookup",
);

// Sitemap, proxy and the Auftraggeber page must reject the same scraped placeholders.
assert.equal(getIndexableAgency("vergessen"), null);
assert.equal(getIndexableAgency("vergessen?"), null);
assert.equal(
  getIndexableAgency("n und beruflichen Qualifikationen des zur Auftragsausführung eingesetzten Personals sind anzugeben: Erforderlich für das"),
  null,
);
assert.equal(getIndexableAgency("Anmelden erforderlich, um Zugriff zu erhalten"), null);
assert.deepEqual(getIndexableAgency("Auftraggeber: Stadt München"), {
  name: "Stadt München",
  slug: "stadt-muenchen",
});

// Same buyer spelled differently must resolve to ONE deterministic canonical
// name under the SAME slug (page content otherwise flips with the unordered
// DB groupBy). Variants never merge across different slugs.
{
  const group = resolveAgencySlugGroup(
    ["Bundesagentur für Arbeit Regionales Einkaufszentrum Nord", "Bundesagentur für Arbeit, Regionales Einkaufszentrum Nord"],
    "bundesagentur-fuer-arbeit-regionales-einkaufszentrum-nord",
  );
  assert.ok(group, "same-slug variants must resolve");
  assert.equal(group.canonicalAgency.slug, "bundesagentur-fuer-arbeit-regionales-einkaufszentrum-nord");
  assert.equal(group.canonicalAgency.name, "Bundesagentur für Arbeit Regionales Einkaufszentrum Nord");
  assert.equal(group.variants.length, 2);
  assert.equal(
    resolveAgencySlugGroup(["Bundesagentur für Arbeit Regionales Einkaufszentrum Nord"], "andere-agentur"),
    null,
    "unknown slug must not resolve",
  );
  const disjoint = resolveAgencySlugGroup(["Stadt München"], "bundesagentur-fuer-arbeit-regionales-einkaufszentrum-nord");
  assert.equal(disjoint, null, "different slugs must not merge");
}

for (const value of [
  "Nicht ermittelbar",
  "Nicht ermittelbar – Seite erfordert Cookies",
  "Auftraggeber: Nicht ermittelbar",
  "eVergabe",
  "eVergabe-Dokument",
  "Nicht verfügbar",
  "Nicht einsehbar – Zugriff erforderlich",
  "Auftraggeber: Jetzt freischalten und Zugriff erhalten – nicht einsehbar",
  "Nicht explizit genannt – Auftraggeber hinter Paywall",
  "Postanschrift: Europaplatz 1",
]) {
  assert.equal(getIndexableAgency(value), null, `${value} must not become an agency page`);
}

for (const route of [
  "app/wissen/[slug]/page.tsx",
  "app/lexikon/[slug]/page.tsx",
  "app/branchen/[slug]/page.tsx",
  "app/vorlagen/[slug]/page.tsx",
]) {
  assert.match(readFileSync(route, "utf8"), /export const dynamicParams = false;/, `${route} must return real 404s for unknown slugs`);
  assert.match(readFileSync(route, "utf8"), /decodeRouteParam/, `${route} must decode percent-encoded route params before map lookup`);
}

const paginatedListingRoutes = [
  "app/ausschreibungen/[kategorie]/page.tsx",
  "app/ausschreibungen/stadt/[slug]/page.tsx",
  "app/ausschreibungen/stadt/[slug]/[kategorie]/page.tsx",
  "app/ausschreibungen/region/[slug]/page.tsx",
  "app/ausschreibungen/region/[slug]/[kategorie]/page.tsx",
  "app/ausschreibungen/cpv/[code]/page.tsx",
  "app/ausschreibungen/cpv/[code]/[kategorie]/page.tsx",
  "app/ausschreibungen/verfahren/[type]/page.tsx",
  "app/ausschreibungen/verfahren/[type]/[kategorie]/page.tsx",
  "app/ausschreibungen/dtvp/stadt/[slug]/page.tsx",
  "app/ausschreibungen/dtvp/region/[slug]/page.tsx",
  "app/ausschreibungen/ted/stadt/[slug]/page.tsx",
  "app/ausschreibungen/ted/region/[slug]/page.tsx",
  "app/ausschreibungen/evergabe/stadt/[slug]/page.tsx",
  "app/ausschreibungen/evergabe/region/[slug]/page.tsx",
  "app/ausschreibungen/bauportal-deutschland/stadt/[slug]/page.tsx",
  "app/ausschreibungen/bauportal-deutschland/region/[slug]/page.tsx",
  "app/auftraggeber/[slug]/page.tsx",
];
const otherDataBackedListingRoutes = [
  "app/ausschreibungen/bauportal-deutschland/page.tsx",
  "app/ausschreibungen/bauportal-deutschland/[kategorie]/page.tsx",
  "app/ausschreibungen/dtvp/page.tsx",
  "app/ausschreibungen/dtvp/[kategorie]/page.tsx",
  "app/ausschreibungen/evergabe/page.tsx",
  "app/ausschreibungen/evergabe/[kategorie]/page.tsx",
  "app/ausschreibungen/ted/page.tsx",
  "app/ausschreibungen/ted/[kategorie]/page.tsx",
];
const requestRenderedListingRoutes = [
  "app/ausschreibungen/[kategorie]/page.tsx",
  "app/ausschreibungen/cpv/[code]/page.tsx",
  "app/ausschreibungen/verfahren/[type]/page.tsx",
  "app/ausschreibungen/bauportal-deutschland/page.tsx",
  "app/ausschreibungen/dtvp/page.tsx",
  "app/ausschreibungen/evergabe/page.tsx",
  "app/ausschreibungen/ted/page.tsx",
];
for (const route of paginatedListingRoutes) {
  const source = readFileSync(route, "utf8");
  assert.match(source, /currentPage > totalPages\) notFound\(\)/, `${route} must 404 every out-of-range page, including when no results exist`);
}

// GSC "Excluded by 'noindex' tag": editorial taxonomy hubs (city, region and
// portal×location/category variants) carry FAQ and intro copy. They must stay
// indexable when their live result list is transiently empty instead of
// flip-flopping between 200+index and 200+noindex between Google crawls.
const editorialHubRoutes = [
  "app/ausschreibungen/stadt/[slug]/page.tsx",
  "app/ausschreibungen/stadt/[slug]/[kategorie]/page.tsx",
  "app/ausschreibungen/region/[slug]/page.tsx",
  "app/ausschreibungen/region/[slug]/[kategorie]/page.tsx",
  "app/ausschreibungen/dtvp/stadt/[slug]/page.tsx",
  "app/ausschreibungen/dtvp/region/[slug]/page.tsx",
  "app/ausschreibungen/dtvp/[kategorie]/page.tsx",
  "app/ausschreibungen/ted/stadt/[slug]/page.tsx",
  "app/ausschreibungen/ted/region/[slug]/page.tsx",
  "app/ausschreibungen/ted/[kategorie]/page.tsx",
  "app/ausschreibungen/evergabe/stadt/[slug]/page.tsx",
  "app/ausschreibungen/evergabe/region/[slug]/page.tsx",
  "app/ausschreibungen/evergabe/[kategorie]/page.tsx",
  "app/ausschreibungen/bauportal-deutschland/stadt/[slug]/page.tsx",
  "app/ausschreibungen/bauportal-deutschland/region/[slug]/page.tsx",
  "app/ausschreibungen/bauportal-deutschland/[kategorie]/page.tsx",
];
for (const route of editorialHubRoutes) {
  const source = readFileSync(route, "utf8");
  assert.match(
    source,
    /getListingRobots\((?:await searchParams|resolvedSearchParams), count, true\)/,
    `${route} must stay indexable when its result list is transiently empty`,
  );
}
// Result-backed landing combinations whose emptiness is meaningful (verfahren
// and CPV category pairs are guarded by the sitemap content check) keep the
// strict noindex-when-empty rule.
for (const route of [
  "app/ausschreibungen/cpv/[code]/[kategorie]/page.tsx",
  "app/ausschreibungen/verfahren/[type]/[kategorie]/page.tsx",
]) {
  assert.doesNotMatch(
    readFileSync(route, "utf8"),
    /getListingRobots\((?:await searchParams|resolvedSearchParams), count, true\)/,
    `${route} must keep strict noindex-when-empty semantics`,
  );
}
for (const route of [...paginatedListingRoutes, ...otherDataBackedListingRoutes]) {
  assert.match(
    readFileSync(route, "utf8"),
    /catch \(error\) \{\s*rethrowPublicDataError\(error\);/,
    `${route} must not convert required public-data failures into an empty/noindex page`,
  );
}
for (const route of requestRenderedListingRoutes) {
  const source = readFileSync(route, "utf8");
  assert.match(source, /export const dynamic = "force-dynamic"/, `${route} must resolve required tender data at request time`);
  assert.doesNotMatch(source, /generateStaticParams/, `${route} must not require a live data backend during the production build`);
}

let notFoundSignal: unknown;
try {
  notFound();
} catch (error) {
  notFoundSignal = error;
}
assert.ok(notFoundSignal, "notFound() must produce a Next.js control-flow signal");
assert.throws(() => rethrowPublicDataError(notFoundSignal), /NEXT_HTTP_ERROR_FALLBACK;404/);
const dataFailure = new Error("ordinary data failure");
assert.throws(() => rethrowPublicDataError(dataFailure), (error) => error === dataFailure);

for (const route of [
  "app/ausschreibungen/stadt/[slug]/page.tsx",
  "app/ausschreibungen/region/[slug]/page.tsx",
  "app/ausschreibungen/stadt/[slug]/[kategorie]/page.tsx",
  "app/ausschreibungen/region/[slug]/[kategorie]/page.tsx",
  "app/ausschreibungen/cpv/[code]/[kategorie]/page.tsx",
  "app/ausschreibungen/verfahren/[type]/[kategorie]/page.tsx",
  "app/ausschreibungen/dtvp/[kategorie]/page.tsx",
  "app/ausschreibungen/dtvp/region/[slug]/page.tsx",
  "app/ausschreibungen/dtvp/stadt/[slug]/page.tsx",
  "app/ausschreibungen/ted/[kategorie]/page.tsx",
  "app/ausschreibungen/ted/region/[slug]/page.tsx",
  "app/ausschreibungen/ted/stadt/[slug]/page.tsx",
  "app/ausschreibungen/evergabe/[kategorie]/page.tsx",
  "app/ausschreibungen/evergabe/region/[slug]/page.tsx",
  "app/ausschreibungen/evergabe/stadt/[slug]/page.tsx",
  "app/ausschreibungen/bauportal-deutschland/[kategorie]/page.tsx",
  "app/ausschreibungen/bauportal-deutschland/region/[slug]/page.tsx",
  "app/ausschreibungen/bauportal-deutschland/stadt/[slug]/page.tsx",
]) {
  assert.doesNotMatch(readFileSync(route, "utf8"), /generateStaticParams/, `${route} must not pre-generate empty data-backed URL combinations`);
}

const layoutSource = readFileSync("app/layout.tsx", "utf8");
assert.doesNotMatch(layoutSource, /SearchAction|search_term_string|potentialAction/, "WebSite JSON-LD must not advertise the noindex homepage search URL");
assert.match(readFileSync("app/not-found.tsx", "utf8"), /alternates:\s*\{\s*canonical:\s*null\s*\}/, "404 pages must not inherit the homepage canonical");

const proxySource = readFileSync("proxy.ts", "utf8");
assert.match(proxySource, /pathname === "\/"[\s\S]*searchParams\.size === 1[\s\S]*searchParams\.get\("q"\) === "\{search_term_string\}"[\s\S]*NextResponse\.redirect\(destination, 301\)/, "the obsolete WebSite search placeholder must redirect directly to the clean homepage");
assert.match(proxySource, /searchParams\.has\("page"\)[\s\S]*keys\(\)\]\.every\(\(key\) => key === "page"\)[\s\S]*isFirstPageAlias\(request\.nextUrl\.searchParams\.get\("page"\)\)[\s\S]*NextResponse\.redirect\(destination, 301\)/, "page-one aliases must directly redirect to the clean listing URL");
assert.match(proxySource, /NextResponse\.redirect\(destination,\s*301\)/, "canonical tender redirects must use a direct permanent 301");
assert.match(proxySource, /pathname\.endsWith\("\/"\)/, "trailing-slash URLs must be normalized in the proxy");
assert.match(proxySource, /hasTrailingSlash\s*\|\|/, "canonical tender URLs with a trailing slash must redirect in one hop");
assert.match(proxySource, /pathname === "\/us\/"/, "the legacy US slash URL must redirect directly to its final anchor");
assert.match(proxySource, /resource === "us" && segments\[1\] === "tender"/, "US tender routes must be validated before rendering");
assert.match(proxySource, /eq\(usTenders\.qualityStatus, "qualified"\)/, "US tender routes must reject inactive tenders");
assert.match(proxySource, /isKnownPublicStaticPath/, "unknown static content slugs must not redirect to a later 404");
assert.match(proxySource, /destination\.pathname = `\/p\/\$\{segments\[1\]\}`/, "known profile slashes must normalize in one hop");
assert.match(proxySource, /destination\.pathname = `\/auftraggeber\/\$\{segments\[1\]\}`/, "known agency slashes must normalize in one hop");
assert.match(proxySource, /resource !== "p" && resource !== "auftraggeber"/, "profile and agency existence checks must run before slash normalization");

const nextConfigSource = readFileSync("next.config.ts", "utf8");
assert.match(nextConfigSource, /statusCode:\s*301/, "static legacy redirects must use a direct permanent 301");
assert.match(nextConfigSource, /skipTrailingSlashRedirect:\s*true/, "the proxy must own trailing-slash normalization to avoid redirect chains");
assert.ok(ALL_ARTICLE_SLUGS.includes("schwellenwerte-vergabe"), "the evergreen threshold article must remain statically generated");
assert.match(
  nextConfigSource,
  /\{ source: "\/wissen\/schwellenwerte-vergabe-2025", destination: "\/wissen\/schwellenwerte-vergabe", statusCode: 301 \}/,
  "the legacy 2025 threshold article URL must permanently redirect to the evergreen article",
);
assert.match(
  proxySource,
  /pathname === "\/wissen\/schwellenwerte-vergabe-2025\/"[\s\S]*destination\.pathname = "\/wissen\/schwellenwerte-vergabe"[\s\S]*NextResponse\.redirect\(destination,\s*301\)/,
  "the trailing-slash legacy threshold URL must redirect directly to the evergreen article",
);

const loadingSource = readFileSync("app/loading.tsx", "utf8");
assert.doesNotMatch(loadingSource, /Hidden text for crawlers|Tenderhunter – Öffentliche Ausschreibungen in Deutschland/, "loading UI must not inject hidden generic SEO content instead of route SSR content");

const configuredSiteUrl = process.env.NEXT_PUBLIC_SITE_URL;
try {
  delete process.env.NEXT_PUBLIC_SITE_URL;
  assert.equal(getSiteUrl(), "https://palemaz.com", "SEO URL fallback must use the preferred HTTPS host");
  process.env.NEXT_PUBLIC_SITE_URL = "http://palemaz.com///?tracking=1";
  assert.equal(getSiteUrl(), "https://palemaz.com", "SEO URL configuration must normalize scheme, path and query parameters");
} finally {
  if (configuredSiteUrl === undefined) delete process.env.NEXT_PUBLIC_SITE_URL;
  else process.env.NEXT_PUBLIC_SITE_URL = configuredSiteUrl;
}

for (const route of [
  "app/api/us/alerts/confirm/route.ts",
  "components/profile/PageFooter.tsx",
  "lib/auth.ts",
  "lib/billing.ts",
  "lib/pipeline.ts",
  "lib/us/alerts.ts",
]) {
  assert.doesNotMatch(
    readFileSync(route, "utf8"),
    /https:\/\/palemaz\.com/,
    `${route} must use the centralized preferred site URL`,
  );
}

const unavailable = dependencyUnavailableResponse();
assert.equal(unavailable.status, 503);
assert.equal(unavailable.headers.get("retry-after"), "60");
assert.equal(unavailable.headers.get("x-robots-tag"), "noindex, follow");

void (async () => {
  for (const value of ["1", "01", "0", "-1", "junk", "1.5"]) {
    for (const path of ["/ausschreibungen/bauarbeiten", "/auftraggeber/stadt-muenchen"]) {
      const response = await proxy(new NextRequest(`https://palemaz.com${path}?page=${value}`));
      assert.equal(response.status, 301, `${path}?page=${value} must redirect to the clean page-one URL`);
      assert.equal(response.headers.get("location"), `https://palemaz.com${path}`);
    }
  }
  const duplicatePage = await proxy(new NextRequest("https://palemaz.com/ausschreibungen/bauarbeiten?page=0&page=2"));
  assert.equal(duplicatePage.status, 301, "duplicate page-one parameters must redirect directly to the clean URL");

  assert.deepEqual(await optionalPublicRows(() => Promise.resolve([{ id: 1 }])), [{ id: 1 }]);
  assert.deepEqual(await optionalPublicRows(() => Promise.reject(new Error("optional query failed"))), []);
  console.log("SEO indexability tests passed.");
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
