import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  normalizePublicDisplayCandidate,
  normalizePublicProcedureCandidate,
  isCanonicalPublicDescriptionMarkdown,
  hasCanonicalPublicDescriptionSection,
  normalizePublicClient,
  normalizePublicTextList,
  pickCanonicalPublicDescriptionMarkdown,
  pickCanonicalPublicDescriptionMarkdownForTender,
  pickValidatedPublicCandidate,
  pickValidatedPublicProcedure,
  pickValidatedPublicLocationForTender,
  projectPublicDisplayFields,
  projectPublicTenderRecord,
  groundPublicTenderFields,
} from "@/lib/public-content-quality";
import { detectAccessPage } from "@/lib/access-page-detector";
import {
  buildPublicAccessLimitedDescription,
  buildPublicAccessLimitedDescriptionMarkdown,
  extractPublicPortalFacts,
  getPublicAccessLimitedFallback,
  pickPublicDescription,
  withDescriptionMarkdown,
} from "@/lib/public-tender-scraper";
import {
  buildTenderIndexDocument,
  projectTenderSearchHit,
  selectTenderSearchFallbackResults,
} from "@/lib/meilisearch";
import { normalizeStructured } from "@/lib/structurer";
import { buildTenderDescriptionMarkdown } from "@/lib/tender-description";
import { readPublicTenderMeta } from "@/lib/tender-meta";
import { projectCachedPublicTenderDetail, projectPublicTenderDetailFallback, projectPublicTenderSeoFacts } from "@/lib/public-tender-detail-fallback";
import { sanitizeStructuredValue } from "@/lib/text-normalization";
import { resolvePublicTenderDisplayFacts } from "@/lib/public-tender-display-facts";
import { resolvePublicDeadlineRepair } from "@/lib/public-deadline-backfill";
import { syncPublicTenderDisplay } from "@/lib/public-tender-display-sync";
import { formatDeadlineDE, parseDeadlineDate } from "@/lib/date-utils";

// Document-summary cache and generation use this shared normalization before display.
assert.equal(normalizePublicDisplayCandidate("## Bekanntmachung"), null);
assert.equal(normalizePublicDisplayCandidate(""), null);
const summarySeparatorArtifact = "— — —";
assert.equal(normalizePublicDisplayCandidate(summarySeparatorArtifact), null);
const rejectedDescriptionArtifacts = [
  "## Kurzinfo",
  "SERVICE.BUND.DE - Aktuelle Ausschreibungen Haupt-Navigations-Menü Meta-Navigation Andere Ausschreibungen im Bereich",
  "Bekanntmachung:",
  "Beschreibung:",
  "Anmelden erforderlich, um Zugriff zu erhalten",
  "Bitte melden Sie sich an, um die vollständigen Vergabeunterlagen einzusehen.",
  "Zugelassene Angebotsabgabe elektronisch in Textform mit fortgeschrittener/m Signatur/Siegel. mit qualifizierter/m Signatur/Siegel.",
  "�ffentliche Ausschreibung",
  "�ffentliche Ausschreibung Ã–ffentliche Straße",
  "Die Kl&#xZZ;ranlage wird saniert.",
  "HüpstedtVergabeartBeschränkte AusschreibungAngebotsfrist03.08.2026",
];
for (const artifact of rejectedDescriptionArtifacts) {
  assert.equal(normalizePublicDisplayCandidate(artifact), null, `must reject public-description artifact: ${artifact}`);
}
assert.equal(
  normalizePublicDisplayCandidate("Ã–ffentliche Ausschreibung"),
  "Öffentliche Ausschreibung",
  "reversible cp1252/UTF-8 mojibake is repaired instead of discarded",
);
assert.equal(normalizePublicDisplayCandidate("SERVICE.BUND.DE - Aktuelle Ausschreibungen"), null);
assert.equal(normalizePublicDisplayCandidate("Anmelden erforderlich, um Zugriff zu erhalten"), null);
assert.equal(normalizePublicDisplayCandidate("Dokumentierte Bauleistungen in Mainz"), "Dokumentierte Bauleistungen in Mainz");
assert.equal(
  normalizePublicDisplayCandidate("Die Stadt saniert die Kl&#228;ranlage in Mainz."),
  "Die Stadt saniert die Kläranlage in Mainz.",
  "legitimate German tender prose with an HTML entity is decoded before display",
);
assert.equal(
  normalizePublicDisplayCandidate("Die Unterlagen beschreiben die auszuführenden Bauarbeiten."),
  "Die Unterlagen beschreiben die auszuführenden Bauarbeiten.",
);
const serviceBundOfferSubmissionTemplateFragment = "Zugelassene Angebotsabgabe elektronisch in Textform mit fortgeschrittener/m Signatur/Siegel. mit qualifizierter/m Signatur/Siegel. schriftlich; Maßnahmen zum Schutz vertraulicher Informationen: Abgabe Verschwiegenheitserklärung";
const liveTemplateMarkdown = `- **Anforderungen:** ${serviceBundOfferSubmissionTemplateFragment}`;
const cleanTenderMarkdown = "- **Leistungsumfang:** Lieferung von Schulungsmaterial an Schulen.\n- **Anforderungen:** Mindestens drei vergleichbare Referenzen sind mit dem Angebot vorzulegen.";
assert.equal(
  isCanonicalPublicDescriptionMarkdown("- **Zusammenfassung:** Bekanntmachung:"),
  false,
  "a raw canonical-looking Markdown bullet must not turn a scraped field heading into public content",
);
assert.equal(
  pickCanonicalPublicDescriptionMarkdown(
    "- **Zusammenfassung:** Bekanntmachung:",
    cleanTenderMarkdown,
  ),
  cleanTenderMarkdown,
  "an invalid raw Markdown candidate must fall through to the next canonical fallback",
);
const liveDetailMarkdownProjection = projectPublicDisplayFields({
  descriptionMarkdown: [liveTemplateMarkdown, cleanTenderMarkdown],
});
assert.equal(normalizePublicDisplayCandidate(serviceBundOfferSubmissionTemplateFragment), null);
assert.equal(liveDetailMarkdownProjection.descriptionMarkdown, cleanTenderMarkdown);
assert.doesNotMatch(liveDetailMarkdownProjection.descriptionMarkdown ?? "", /fortgeschrittener\/m|qualifizierter\/m|Verschwiegenheitserklärung/);
assert.equal(normalizePublicProcedureCandidate("Offenes Verfahren (sangaben)"), "Offenes Verfahren");
assert.equal(normalizePublicProcedureCandidate("Verhandlungsvergabe mit öffentlichem"), "Verhandlungsvergabe");
assert.equal(
  normalizePublicProcedureCandidate("Verhandlungsvergabe mit öffentlichem Teilnahmewettbewerb"),
  "Verhandlungsvergabe mit öffentlichem Teilnahmewettbewerb",
);
assert.equal(normalizePublicProcedureCandidate("(Losangaben)"), null);
assert.equal(pickValidatedPublicProcedure("(Losangaben)", "Nichtoffenes Verfahren"), "Nichtoffenes Verfahren");

// Similar cards must fall back from artifacts and reject title/client-derived locations.
assert.equal(pickValidatedPublicCandidate("## Bekanntmachung") || "Ausschreibung #42", "Ausschreibung #42");
const cardTitle = pickValidatedPublicCandidate("## Bekanntmachung") || "Ausschreibung #42";
const cardClient = normalizePublicClient("Anmelden erforderlich, um Zugriff zu erhalten");
assert.equal(
  pickValidatedPublicLocationForTender(cardTitle, cardClient, "## Bekanntmachung", "Erneuerung Energiezentrale in Bautzen"),
  "Erneuerung Energiezentrale in Bautzen",
);
assert.equal(
  pickValidatedPublicLocationForTender("Erneuerung Energiezentrale in Bautzen", "Stadt Bautzen", "Erneuerung Energiezentrale in Bautzen"),
  "",
);
assert.equal(
  pickValidatedPublicLocationForTender("Erneuerung der Heizungsanlage", "Stadt Mainz", "##"),
  "",
  "a separator-only location must be rejected",
);
assert.equal(
  pickValidatedPublicLocationForTender("Erneuerung der Heizungsanlage", "Stadt Mainz", "##", "55116 Mainz"),
  "55116 Mainz",
  "an invalid location must fall through to the next valid candidate",
);
assert.equal(pickValidatedPublicLocationForTender("Sanierung in Mainz", "Stadt Mainz", "00023 Anzahl Lose"), "");

const accessMetadata = readPublicTenderMeta(JSON.stringify({
  access_limited: true,
  description: "Für „Sanierung der Turnhalle in Mainz“ sind aktuell nur die öffentlich sichtbaren Verfahrensdaten verfügbar. Öffentlich sichtbar sind: Auftraggeber: Stadt Mainz; Verfahren: Offenes Verfahren (sangaben); Angebotsfrist: 03.08.2026 08:00. Die vollständige Leistungsbeschreibung und die Vergabeunterlagen sind auf dem Quellportal erst nach Teilnahme am Verfahren zugänglich.",
  procedure: "Offenes Verfahren (sangaben)",
}), { title: "Sanierung der Turnhalle in Mainz", source: "dtvp" });
assert.equal(accessMetadata.accessLimited, true);
assert.equal(accessMetadata.procedure, "Offenes Verfahren");
assert.doesNotMatch(accessMetadata.description, /sangaben|Losangaben/i);
assert.equal(detectAccessPage("Anmelden erforderlich, um Zugriff zu erhalten").blocked, true);

const generatedAccessProcedure = readPublicTenderMeta({
  access_limited: true,
  description: "Für „Auswahlverfahren Ausbildung / Studium ab EJ 2027“ sind aktuell nur die öffentlich sichtbaren Verfahrensdaten verfügbar. Öffentlich sichtbar sind: Verfahren: Verhandlungsvergabe mit öffentlichem; Angebotsfrist: 03.08.2026 10:00. Die vollständige Leistungsbeschreibung und die Vergabeunterlagen sind auf dem Quellportal erst nach Teilnahme am Verfahren zugänglich.",
  procedure: "Verhandlungsvergabe mit öffentlichem",
}, { title: "Auswahlverfahren Ausbildung / Studium ab EJ 2027", source: "dtvp" });
assert.equal(generatedAccessProcedure.procedure, "Verhandlungsvergabe");
assert.doesNotMatch(generatedAccessProcedure.description, /Verhandlungsvergabe mit öffentlichem/);

const accessFacts = extractPublicPortalFacts(accessMetadata.description);
const accessMarkdown = buildPublicAccessLimitedDescriptionMarkdown("Sanierung der Turnhalle in Mainz", accessFacts);
const projectedAccessDisplay = projectPublicTenderRecord({
  title: "Sanierung der Turnhalle in Mainz",
  metadata: JSON.stringify({ access_limited: true, description: accessMetadata.description }),
  structured: { summary: "Dokumentierte Bauleistungen in Mainz", hard_facts: { buyer: "Stadt Mainz" } },
  summaryFallbacks: ["Für den Zugriff ist eine Teilnahme erforderlich."],
});
assert.equal(projectedAccessDisplay.summary, "Dokumentierte Bauleistungen in Mainz");
assert.equal(pickCanonicalPublicDescriptionMarkdown("## ungeprüft", accessMarkdown), accessMarkdown);
assert.equal(projectPublicTenderRecord({
  structured: { descriptionMarkdown: "## ungeprüft" },
  preferredDescriptionMarkdownFallbacks: ["## auch ungeprüft", accessMarkdown],
  descriptionMarkdownFallbacks: [cleanTenderMarkdown],
}).descriptionMarkdown, accessMarkdown, "each preferred Markdown fallback is validated before selection");

// One access-limited fixture must project the same safe text through list,
// Meilisearch, modal and server-rendered detail consumers.
const accessFixtureText = [
  "Um Zugriff auf dieses Modul zu erhalten müssen Sie am Vergabeverfahren teilnehmen.",
  "Auftraggeber: Stadt Mainz",
  "Vergabeart: Offenes Verfahren",
  "Angebotsfrist: 03.08.2026 08:00",
  "Erfüllungsort: 55116 Mainz",
].join("\n");
const accessFixtureTitle = "Sanierung der Turnhalle in Mainz";
const accessFixtureMetadata = {
  access_limited: true,
  description: accessFixtureText,
  client: "Stadt Mainz",
  procedure: "Offenes Verfahren",
  location: "55116 Mainz",
};
const accessFixtureStructured = { summary: "## Bekanntmachung" };
const accessFixtureFallback = getPublicAccessLimitedFallback({
  title: accessFixtureTitle,
  factsText: accessFixtureText,
  evidenceText: accessFixtureText,
  explicitlyAccessLimited: true,
});
assert.ok(accessFixtureFallback);
assert.doesNotMatch(accessFixtureFallback.description, /müssen Sie am Vergabeverfahren teilnehmen/i);
assert.match(accessFixtureFallback.description, /Auftraggeber: Stadt Mainz/);
assert.match(accessFixtureFallback.description, /Verfahren: Offenes Verfahren/);
const normalizedAccessFixture = normalizeStructured(accessFixtureStructured, accessFixtureTitle, {
  buyer: "Stadt Mainz",
  procedure: "Offenes Verfahren",
  location: "55116 Mainz",
});
const listAccessProjection = projectPublicTenderRecord({
  title: accessFixtureTitle,
  metadata: accessFixtureMetadata,
  structured: normalizedAccessFixture,
  summaryFallbacks: [accessFixtureFallback.description],
  descriptionMarkdownFallbacks: [accessFixtureFallback.descriptionMarkdown],
});
const modalAccessProjection = projectPublicDisplayFields({
  title: accessFixtureTitle,
  client: [accessFixtureMetadata.client],
  location: [accessFixtureMetadata.location],
  summary: [accessFixtureFallback.description],
  descriptionMarkdown: [accessFixtureFallback.descriptionMarkdown],
});
const ssrAccessProjection = projectPublicTenderRecord({
  title: accessFixtureTitle,
  metadata: accessFixtureMetadata,
  structured: normalizedAccessFixture,
  summaryFallbacks: [accessFixtureFallback.description],
  descriptionMarkdownFallbacks: [accessFixtureFallback.descriptionMarkdown],
});
const meiliAccessHit = buildTenderIndexDocument({
  id: 902,
  title: accessFixtureTitle,
  source: "dtvp",
  sourceKey: "dtvp",
  url: "https://example.test/tender/902",
  deadlineAt: null,
  firstSeenAt: null,
  category: "Bauarbeiten",
  metadataJson: accessFixtureMetadata,
  structuredJson: accessFixtureStructured,
  rawText: accessFixtureText,
  contractValueMax: null,
  slug: null,
  readinessStatus: "pending",
});
const projectedMeiliAccessHit = projectTenderSearchHit(meiliAccessHit, {
  title: accessFixtureTitle,
  source: "dtvp",
  url: "https://example.test/tender/902",
  metadataJson: accessFixtureMetadata,
  structuredJson: accessFixtureStructured,
  rawText: accessFixtureText,
});
const crossSurfaceFields = (projection: typeof listAccessProjection) => ({
  title: projection.title,
  client: projection.client,
  location: projection.location,
  description: projection.description,
});
const crossSurfaceExpected = crossSurfaceFields(listAccessProjection);
assert.deepEqual(crossSurfaceFields(modalAccessProjection), crossSurfaceExpected);
assert.deepEqual(crossSurfaceFields(ssrAccessProjection), crossSurfaceExpected);
assert.deepEqual({
  title: projectedMeiliAccessHit.title,
  client: projectedMeiliAccessHit.client,
  location: projectedMeiliAccessHit.location,
  description: projectedMeiliAccessHit.description,
}, crossSurfaceExpected);
assert.ok(isCanonicalPublicDescriptionMarkdown(accessFixtureFallback.descriptionMarkdown));
assert.equal(projectedMeiliAccessHit.description, accessFixtureFallback.description);

// A non-null but invalid metadata description must not shadow valid structured
// prose in the index, list/detail projection, or modal's shared projection.
const qualityFixtureTitle = "##Bekanntmachung";
const qualityFixtureDisplayTitle = "Energetische Sanierung der Grundschule Mainz";
const qualityFixtureSummary = "Die Grundschule erhält eine neue Heizungsanlage und eine verbesserte Wärmedämmung.";
const accessOnlyDescriptionCandidates = [
  "Bitte melden Sie sich an, um an diesem Verfahren teilzunehmen.",
  "Teilnahme nur nach vorheriger Anmeldung im Vergabeportal.",
  "Teilnahme am Vergabeverfahren erforderlich.",
  "Teilnahme am Vergabeverfahren erforderlich. Bitte melden Sie sich an, um die Vergabeunterlagen einzusehen.",
  "Bitte reichen Sie Ihr Angebot über das Portal ein. Registrieren Sie sich hierzu und melden Sie sich an.",
];
for (const invalid of accessOnlyDescriptionCandidates) {
  assert.equal(normalizePublicDisplayCandidate(invalid), null, `access-only text must not be public description: ${invalid}`);
  assert.equal(
    pickValidatedPublicCandidate(invalid, qualityFixtureSummary),
    qualityFixtureSummary,
    "an access-only first candidate must not block valid German tender prose",
  );
}
const invalidPortalSummary = accessOnlyDescriptionCandidates[0];
const qualityFixtureNavigationSummary = "SERVICE.BUND.DE - Haupt-Navigations-Menü Meta-Navigation Andere Ausschreibungen im Bereich";
const qualityFixtureRawHeadingMarkdown = "- **Zusammenfassung:** Bekanntmachung:";
const qualityFixtureMetadata = {
  description: qualityFixtureNavigationSummary,
  descriptionMarkdown: qualityFixtureRawHeadingMarkdown,
  location: "##Leistungsort",
  client: "Stadt Mainz",
};
const qualityFixtureStructured = {
  title: qualityFixtureDisplayTitle,
  summary: `## Bekanntmachung\n${qualityFixtureSummary}`,
  description: "Eine neue Heizungsanlage und verbesserte Wärmedämmung werden eingebaut.",
  descriptionMarkdown: qualityFixtureRawHeadingMarkdown,
  hard_facts: { buyer: "Stadt Mainz", location: "##Leistungsort", city: "55116 Mainz" },
  decision_relevant: { scope: ["Energetische Sanierung der Grundschule"] },
};
const qualityFixtureNormalized = normalizeStructured(qualityFixtureStructured, qualityFixtureTitle);
const metadataTitleStructured = normalizeStructured({
  title: qualityFixtureDisplayTitle,
}, "##");
const metadataTitleProjection = projectPublicTenderRecord({
  title: "##",
  metadata: { client: "Stadt Mainz", location: "55116 Mainz" },
  structured: metadataTitleStructured,
  clientFallbacks: ["Stadt Mainz"],
  locationFallbacks: ["55116 Mainz"],
});
assert.equal(metadataTitleProjection.title || "Ausschreibung #907", qualityFixtureDisplayTitle);
assert.equal(metadataTitleProjection.client, "Stadt Mainz");
assert.equal(metadataTitleProjection.location, "55116 Mainz");
const qualityFixtureList = projectPublicTenderRecord({
  title: qualityFixtureTitle,
  metadata: qualityFixtureMetadata,
  structured: qualityFixtureNormalized,
});
const qualityFixtureDetail = projectPublicTenderDetailFallback({
  title: qualityFixtureTitle,
  metadataJson: qualityFixtureMetadata,
  staleStructuredJson: qualityFixtureStructured,
  fallbackFacts: {},
}).display;
const qualityFixtureModal = projectPublicTenderRecord({
  title: qualityFixtureTitle,
  structured: {
    title: qualityFixtureDisplayTitle,
    client: "##Auftraggeber",
    location: "##Leistungsort",
    summary: ["##Kurzinfo", "##Bekanntmachung", qualityFixtureSummary],
    descriptionMarkdown: [
      qualityFixtureRawHeadingMarkdown,
      qualityFixtureNormalized.descriptionMarkdown,
    ],
  },
  metadata: {
    title: qualityFixtureTitle,
    client: "Stadt Mainz",
    location: "55116 Mainz",
    description: invalidPortalSummary,
  },
});
const qualityFixtureIndex = buildTenderIndexDocument({
  id: 907,
  title: qualityFixtureTitle,
  source: "dtvp",
  sourceKey: "dtvp",
  url: "https://example.test/tender/907",
  deadlineAt: null,
  firstSeenAt: null,
  category: "Bauarbeiten",
  metadataJson: qualityFixtureMetadata,
  structuredJson: qualityFixtureStructured,
  rawText: qualityFixtureSummary,
  contractValueMax: null,
  slug: null,
  readinessStatus: "pending",
});
const qualityFixtureSearchHit = projectTenderSearchHit(qualityFixtureIndex, {
  title: qualityFixtureTitle,
  source: "dtvp",
  url: "https://example.test/tender/907",
  metadataJson: qualityFixtureMetadata,
  structuredJson: qualityFixtureStructured,
  rawText: qualityFixtureSummary,
});
const publicFields = (projection: {
  title: string | null;
  client: string | null;
  location: string | null;
  description: string | null;
}) => ({
  title: projection.title,
  client: projection.client,
  location: projection.location,
  description: projection.description,
});
const qualityFixtureExpected = publicFields(qualityFixtureList);
assert.equal(qualityFixtureExpected.title, qualityFixtureDisplayTitle);
assert.equal(qualityFixtureExpected.location, "55116 Mainz");
assert.equal(qualityFixtureExpected.description, qualityFixtureSummary);
assert.deepEqual(publicFields(qualityFixtureDetail), qualityFixtureExpected);
assert.deepEqual(publicFields(qualityFixtureModal), qualityFixtureExpected);
assert.deepEqual(publicFields(qualityFixtureIndex), qualityFixtureExpected);
assert.deepEqual(publicFields(qualityFixtureSearchHit), qualityFixtureExpected);
const qualityFixtureSynced = syncPublicTenderDisplay([{
  id: 907,
  title: qualityFixtureList.title ?? "",
  client: qualityFixtureList.client ?? "",
  location: qualityFixtureList.location ?? "",
  description: qualityFixtureList.description ?? "",
}], 907, {
  title: "## Bekanntmachung",
  client: "Anmelden erforderlich, um Zugriff zu erhalten",
  location: "##",
  summary: "- Verfahren - - - Lose - Ergebnisse - Verträge - - - -",
  description: "Teilnahme am Vergabeverfahren erforderlich.",
  descriptionMarkdown: qualityFixtureRawHeadingMarkdown,
})[0];
assert.ok(qualityFixtureSynced);
assert.deepEqual(publicFields(qualityFixtureSynced), qualityFixtureExpected);
assert.equal(qualityFixtureModal.title, qualityFixtureDetail.title, "modal title prefers the validated detail title");
assert.equal(qualityFixtureList.descriptionMarkdown, qualityFixtureNormalized.descriptionMarkdown);
assert.equal(qualityFixtureDetail.descriptionMarkdown, qualityFixtureList.descriptionMarkdown);
assert.equal(qualityFixtureModal.descriptionMarkdown, qualityFixtureList.descriptionMarkdown);
assert.doesNotMatch(qualityFixtureList.descriptionMarkdown ?? "", /Bekanntmachung:|SERVICE\.BUND\.DE|Haupt-Navigations-Menü/);

// Cached LLM access flags are not authoritative: use the same source-backed
// evidence as the list and SSR, or the modal can gain a generic access note.
const staleAccessFlagTitle = "Erneuerung der Schulbeleuchtung";
const staleAccessFlagSummary = "Die Stadt Mainz erneuert die Beleuchtung einer Schule.";
const staleAccessFlagMetadata = {
  client: "Stadt Mainz",
  location: "55116 Mainz",
  description: staleAccessFlagSummary,
};
const staleAccessFlagStructured = {
  access_limited: true,
  summary: staleAccessFlagSummary,
  descriptionMarkdown: `- **Zusammenfassung:** ${staleAccessFlagSummary}`,
  hard_facts: { buyer: "Stadt Mainz", location: "55116 Mainz" },
};
const staleAccessFlagMeta = readPublicTenderMeta(staleAccessFlagMetadata, { title: staleAccessFlagTitle });
const staleAccessFlagFallback = getPublicAccessLimitedFallback({
  title: staleAccessFlagTitle,
  factsText: staleAccessFlagMeta.description,
  evidenceText: staleAccessFlagSummary,
  explicitlyAccessLimited: staleAccessFlagMeta.accessLimited,
});
const staleAccessFlagCachedMeta = readPublicTenderMeta(staleAccessFlagStructured, { title: staleAccessFlagTitle });
const staleAccessFlagNormalized = normalizeStructured(staleAccessFlagStructured, staleAccessFlagTitle);
const staleAccessFlagCachedAccess = staleAccessFlagFallback !== null;
const staleAccessFlagCachedFallback = staleAccessFlagCachedAccess ? staleAccessFlagFallback : null;
const staleAccessFlagList = projectPublicTenderRecord({
  title: staleAccessFlagTitle,
  metadata: staleAccessFlagMetadata,
  structured: staleAccessFlagNormalized,
  summaryFallbacks: [staleAccessFlagFallback?.description],
});
const staleAccessFlagModal = projectPublicTenderRecord({
  title: staleAccessFlagTitle,
  metadata: [staleAccessFlagCachedMeta, staleAccessFlagMeta],
  structured: staleAccessFlagNormalized,
  summaryFallbacks: [staleAccessFlagCachedFallback?.description],
  preferredDescriptionMarkdownFallbacks: [
    staleAccessFlagCachedAccess
      ? staleAccessFlagCachedFallback?.descriptionMarkdown
      : staleAccessFlagNormalized.descriptionMarkdown,
  ],
  descriptionMarkdownFallbacks: [staleAccessFlagCachedMeta.descriptionMarkdown, staleAccessFlagMeta.descriptionMarkdown],
});
const staleAccessFlagSsr = projectPublicTenderRecord({
  title: staleAccessFlagTitle,
  metadata: staleAccessFlagMetadata,
  structured: staleAccessFlagNormalized,
  summaryFallbacks: [staleAccessFlagFallback?.description],
  descriptionMarkdownFallbacks: [staleAccessFlagNormalized.descriptionMarkdown, staleAccessFlagMeta.descriptionMarkdown],
});
assert.equal(staleAccessFlagMeta.accessLimited, false);
assert.equal(staleAccessFlagCachedMeta.accessLimited, true, "the stale structured flag is present in the modal cache");
assert.equal(staleAccessFlagFallback, null, "plain source prose is not access-limited evidence");
assert.deepEqual(publicFields(staleAccessFlagModal), publicFields(staleAccessFlagList));
assert.deepEqual(publicFields(staleAccessFlagSsr), publicFields(staleAccessFlagList));
assert.equal(staleAccessFlagModal.descriptionMarkdown, staleAccessFlagStructured.descriptionMarkdown);
assert.equal(staleAccessFlagSsr.descriptionMarkdown, staleAccessFlagStructured.descriptionMarkdown);

const staleIndexedTitleSearchHit = projectTenderSearchHit({
  ...qualityFixtureIndex,
  id: 908,
  title: "Veralteter indexierter Ausschreibungstitel",
}, {
  title: "##Bekanntmachung",
  source: "dtvp",
  url: "https://example.test/tender/908",
  metadataJson: {},
  structuredJson: {},
});
assert.equal(
  staleIndexedTitleSearchHit.title,
  "Ausschreibung #908",
  "invalid current titles must not fall back to stale indexed titles",
);

// A valid structured summary remains public when metadata carries an invalid,
// non-null description, across list, modal, detail, index, and search surfaces.
const structuredSummaryTitle = "Sanierung der Grundschule Mainz";
const structuredSummaryText = "Die Grundschule erhält eine neue Heizungsanlage und eine verbesserte Wärmedämmung.";
const invalidDescriptionMetadata = { description: accessOnlyDescriptionCandidates[2], client: "Stadt Mainz" };
const structuredSummary = { summary: structuredSummaryText, hard_facts: { buyer: "Stadt Mainz" } };
const structuredSummaryNormalized = normalizeStructured(structuredSummary, structuredSummaryTitle);
const structuredSummaryList = projectPublicTenderRecord({
  title: structuredSummaryTitle,
  metadata: invalidDescriptionMetadata,
  structured: structuredSummaryNormalized,
});
const structuredSummaryModal = projectPublicDisplayFields({
  title: structuredSummaryTitle,
  client: [structuredSummaryNormalized, invalidDescriptionMetadata],
  summary: [invalidDescriptionMetadata, structuredSummaryNormalized],
});
const structuredSummaryDetail = projectPublicTenderDetailFallback({
  title: structuredSummaryTitle,
  metadataJson: invalidDescriptionMetadata,
  staleStructuredJson: structuredSummary,
  fallbackFacts: {},
}).display;
const structuredSummaryIndex = buildTenderIndexDocument({
  id: 908,
  title: structuredSummaryTitle,
  source: "dtvp",
  sourceKey: "dtvp",
  url: "https://example.test/tender/908",
  deadlineAt: null,
  firstSeenAt: null,
  category: "Bauarbeiten",
  metadataJson: invalidDescriptionMetadata,
  structuredJson: structuredSummary,
  rawText: structuredSummaryText,
  contractValueMax: null,
  slug: null,
  readinessStatus: "pending",
});
const structuredSummarySearchHit = projectTenderSearchHit(structuredSummaryIndex, {
  title: structuredSummaryTitle,
  source: "dtvp",
  url: "https://example.test/tender/908",
  metadataJson: invalidDescriptionMetadata,
  structuredJson: structuredSummary,
  rawText: structuredSummaryText,
});
assert.equal(structuredSummaryList.description, structuredSummaryText);
assert.equal(structuredSummaryModal.description, structuredSummaryText);
assert.equal(structuredSummaryDetail.description, structuredSummaryText);
assert.equal(structuredSummaryIndex.description, structuredSummaryText);
assert.equal(structuredSummarySearchHit.description, structuredSummaryText);
assert.equal(
  readPublicTenderMeta(invalidDescriptionMetadata, { title: structuredSummaryTitle }).description,
  "",
  "access-only metadata description is rejected instead of blocking structured prose",
);

// A source-verbatim portal/PDF artifact must not win extraction simply because
// it occurs in the source. The valid scope fallback is what gets persisted,
// then list, detail, modal, index, and search all project that same text.
const groundedFallbackTitle = "Erneuerung der Kläranlage in Mainz";
const groundedFallbackArtifact = "Cookie-Einstellungen: Eigenerklärung zur Eignung; Formblatt 1.";
const groundedFallbackDescription = "Die Erneuerung der Kläranlage umfasst den Austausch der Pumpen (Los 2).";
const groundedFallbackSource = [
  groundedFallbackTitle,
  "Auftraggeber: Stadt Mainz",
  "Leistungsort: 55116 Mainz",
  groundedFallbackArtifact,
  `Leistungsumfang: ${groundedFallbackDescription}`,
].join("\n");
const groundedFallbackFields = groundPublicTenderFields({
  title: groundedFallbackTitle,
  client: "Stadt Mainz",
  location: "55116 Mainz",
  description: groundedFallbackArtifact,
  scope: groundedFallbackDescription,
}, groundedFallbackSource);
assert.equal(groundedFallbackFields.description, "");
assert.equal(groundedFallbackFields.scope, groundedFallbackDescription);
const groundedFallbackTender = withDescriptionMarkdown({
  title: groundedFallbackFields.title as string,
  client: groundedFallbackFields.client as string,
  deadline: null,
  description: pickPublicDescription(groundedFallbackFields.description, groundedFallbackFields.scope),
  scope: groundedFallbackFields.scope as string,
  referenceNumber: null,
  location: groundedFallbackFields.location as string,
  category: "Bauarbeiten",
  sourceUrl: "https://example.test/tender/grounded-fallback",
  source: "dtvp",
  pdfUrls: [],
});
assert.equal(groundedFallbackTender.description, groundedFallbackDescription);
assert.match(groundedFallbackTender.descriptionMarkdown, /Kläranlage/);
assert.match(groundedFallbackTender.descriptionMarkdown, /\\\(Los 2\\\)/);
const groundedFallbackMetadata = {
  client: groundedFallbackTender.client,
  location: groundedFallbackTender.location,
  description: groundedFallbackTender.description,
  descriptionMarkdown: groundedFallbackTender.descriptionMarkdown,
};
const groundedFallbackStructured = {
  title: groundedFallbackTitle,
  summary: groundedFallbackArtifact,
  description: groundedFallbackArtifact,
  hard_facts: { buyer: "Stadt Mainz", location: "55116 Mainz" },
  decision_relevant: { scope: [groundedFallbackDescription] },
};
const groundedFallbackNormalized = normalizeStructured(groundedFallbackStructured, groundedFallbackTitle);
const groundedFallbackList = projectPublicTenderRecord({
  title: groundedFallbackTitle,
  metadata: groundedFallbackMetadata,
  structured: groundedFallbackNormalized,
});
const groundedFallbackDetail = projectPublicTenderDetailFallback({
  title: groundedFallbackTitle,
  metadataJson: groundedFallbackMetadata,
  staleStructuredJson: groundedFallbackStructured,
  fallbackFacts: {},
}).display;
const groundedFallbackModal = projectPublicTenderRecord({
  title: groundedFallbackTitle,
  structured: {
    summary: [groundedFallbackArtifact, groundedFallbackDescription],
    descriptionMarkdown: groundedFallbackTender.descriptionMarkdown,
  },
  metadata: groundedFallbackMetadata,
});
const groundedFallbackIndex = buildTenderIndexDocument({
  id: 909,
  title: groundedFallbackTitle,
  source: "dtvp",
  sourceKey: "dtvp",
  url: "https://example.test/tender/grounded-fallback",
  deadlineAt: null,
  firstSeenAt: null,
  category: "Bauarbeiten",
  metadataJson: groundedFallbackMetadata,
  structuredJson: groundedFallbackStructured,
  rawText: groundedFallbackSource,
  contractValueMax: null,
  slug: null,
  readinessStatus: "pending",
});
const groundedFallbackSearchHit = projectTenderSearchHit(groundedFallbackIndex, {
  title: groundedFallbackTitle,
  source: "dtvp",
  url: "https://example.test/tender/grounded-fallback",
  metadataJson: groundedFallbackMetadata,
  structuredJson: groundedFallbackStructured,
  rawText: groundedFallbackSource,
});
const groundedFallbackExpected = publicFields(groundedFallbackList);
assert.equal(groundedFallbackExpected.description, groundedFallbackDescription);
assert.deepEqual(publicFields(groundedFallbackDetail), groundedFallbackExpected);
assert.deepEqual(publicFields(groundedFallbackModal), groundedFallbackExpected);
assert.deepEqual(publicFields(groundedFallbackIndex), groundedFallbackExpected);
assert.deepEqual(publicFields(groundedFallbackSearchHit), groundedFallbackExpected);
assert.doesNotMatch(
  `${groundedFallbackExpected.description} ${groundedFallbackDetail.descriptionMarkdown}`,
  /Cookie-Einstellungen|Eigenerklärung zur Eignung|Formblatt 1/,
);

// One corrupt public record must resolve to the same validated fields for the
// list, modal, detail API fallback, and server-rendered detail page.
const sharedQualityTitle = "Erneuerung der Energiezentrale in Bautzen";
const sharedQualityLocation = "02625 Bautzen";
const sharedQualityCheckboxFormFragment = "☐ Ich/wir beabsichtige(n), Teile des Auftrags an Nachunternehmer zu vergeben: Angabe der übernommenen Auftragsteile/des Leistungsbereiches";
const sharedQualitySubcontractorProse = "Die Vergabestelle gestattet die Vergabe von Teilleistungen an Nachunternehmer; die Verantwortung verbleibt beim Auftragnehmer.";
const sharedQualityAccessFallback = getPublicAccessLimitedFallback({
  title: sharedQualityTitle,
  factsText: [
    "Vergabestelle: Stadt Bautzen",
    `Erfüllungsort: ${sharedQualityLocation}`,
    `Leistungsumfang: ${sharedQualitySubcontractorProse}`,
  ].join("\n"),
  evidenceText: "Um Zugriff auf dieses Modul zu erhalten müssen Sie am Vergabeverfahren teilnehmen.",
});
assert.ok(sharedQualityAccessFallback, "shared fixture must have a neutral access-limited fallback");
const sharedQualitySummary = sharedQualityAccessFallback.description;
const sharedQualityMarkdown = sharedQualityAccessFallback.descriptionMarkdown;
const sharedQualityOfferBoilerplate = "Zugelassene Angebotsabgabe elektronisch in Textform mit fortgeschrittener/m Signatur/Siegel.";
const sharedQualityMetadata = {
  client: "Anmelden erforderlich, um Zugriff zu erhalten",
  location: "##",
  description: sharedQualitySummary,
  descriptionMarkdown: `- **Anforderungen:** ${sharedQualityOfferBoilerplate}`,
};
const sharedQualityStructured = {
  title: sharedQualityTitle,
  client: "Anmelden erforderlich, um Zugriff zu erhalten",
  summary: sharedQualityCheckboxFormFragment,
  description: sharedQualityCheckboxFormFragment,
  descriptionMarkdown: `- **Anforderungen:** ${sharedQualityOfferBoilerplate}`,
  hard_facts: { buyer: "Anmelden erforderlich, um Zugriff zu erhalten", location: "##" },
};
const sharedQualityFacts = {
  buyer: "Stadt Bautzen",
  location: sharedQualityLocation,
  summary: sharedQualitySummary,
  scope: sharedQualitySubcontractorProse,
};
const sharedQualityStructuredNormalized = normalizeStructured(
  sharedQualityStructured,
  sharedQualityTitle,
  sharedQualityFacts,
);
const sharedQualityList = projectPublicTenderRecord({
  title: sharedQualityTitle,
  metadata: sharedQualityMetadata,
  structured: sharedQualityStructuredNormalized,
  clientFallbacks: [sharedQualityFacts.buyer],
  locationFallbacks: [sharedQualityFacts.location],
  summaryFallbacks: [sharedQualityFacts.summary],
  descriptionMarkdownFallbacks: [sharedQualityMarkdown],
});
const sharedQualityModal = projectPublicDisplayFields({
  title: [sharedQualityStructured.title, sharedQualityTitle],
  client: [sharedQualityStructured.client, sharedQualityMetadata.client, sharedQualityFacts.buyer],
  location: [sharedQualityStructured.hard_facts.location, sharedQualityMetadata.location, sharedQualityFacts.location],
  summary: [
    sharedQualityStructured.summary,
    sharedQualityStructured.description,
    sharedQualityMetadata.description,
    sharedQualityFacts.summary,
  ],
  descriptionMarkdown: [
    sharedQualityStructured.descriptionMarkdown,
    sharedQualityMetadata.descriptionMarkdown,
    sharedQualityStructuredNormalized.descriptionMarkdown,
    sharedQualityMarkdown,
  ],
});
const sharedQualityDetailApi = projectPublicTenderDetailFallback({
  title: sharedQualityTitle,
  metadataJson: sharedQualityMetadata,
  staleStructuredJson: sharedQualityStructured,
  fallbackFacts: sharedQualityFacts,
  summaryFallbacks: [sharedQualityFacts.summary],
  descriptionMarkdownFallbacks: [sharedQualityMarkdown],
}).display;
const sharedQualitySsr = projectPublicTenderRecord({
  title: sharedQualityTitle,
  metadata: sharedQualityMetadata,
  structured: sharedQualityStructuredNormalized,
  clientFallbacks: [sharedQualityFacts.buyer],
  locationFallbacks: [sharedQualityFacts.location],
  summaryFallbacks: [sharedQualityFacts.summary],
  descriptionMarkdownFallbacks: [sharedQualityMarkdown],
});
const sharedQualityFields = (projection: typeof sharedQualityList) => ({
  title: projection.title,
  client: projection.client,
  location: projection.location,
  summary: projection.summary,
  description: projection.description,
  descriptionMarkdown: projection.descriptionMarkdown,
});
const sharedQualityExpected = sharedQualityFields(sharedQualityList);
for (const surface of [sharedQualityModal, sharedQualityDetailApi, sharedQualitySsr]) {
  assert.deepEqual(sharedQualityFields(surface), sharedQualityExpected);
}
assert.equal(sharedQualityExpected.client, "Stadt Bautzen");
assert.equal(sharedQualityExpected.location, sharedQualityLocation);
assert.equal(sharedQualityExpected.summary, sharedQualitySummary);
assert.equal(sharedQualityExpected.description, sharedQualitySummary);
assert.equal(normalizePublicDisplayCandidate(sharedQualityCheckboxFormFragment), null);
assert.equal(normalizePublicDisplayCandidate(sharedQualitySubcontractorProse), sharedQualitySubcontractorProse);
assert.ok(isCanonicalPublicDescriptionMarkdown(sharedQualityExpected.descriptionMarkdown));
assert.doesNotMatch(
  `${sharedQualityExpected.summary} ${sharedQualityExpected.descriptionMarkdown}`,
  /SERVICE\.BUND\.DE|Haupt-Navigations-Menü|Meta-Navigation|Andere Ausschreibungen im Bereich|fortgeschrittener\/m|☐ Ich\/wir beabsichtige/u,
);

// cache_detail persists a validated scope as a sentence/list item, and list,
// modal and server-rendered detail must project that stored shape identically.
const cacheDetailTitle = "Lieferung von Büromaterial für mehrere Standorte";
const cacheDetailScope = "Die Lieferung von Büromaterial umfasst den Versand an mehrere Standorte.";
const legacyCacheDetailScope = cacheDetailScope.split(/\s+/u).filter((word) => word.length > 3);
const legacyCacheDetailStructured = normalizeStructured({
  title: cacheDetailTitle,
  summary: "## Kurzinfo",
  decision_relevant: { scope: legacyCacheDetailScope },
}, cacheDetailTitle);
assert.deepEqual(legacyCacheDetailStructured.decision_relevant.scope, []);
assert.equal(projectPublicTenderRecord({
  title: cacheDetailTitle,
  metadata: { description: "## Kurzinfo" },
  structured: legacyCacheDetailStructured,
}).description, null);
const cacheDetailStructured = normalizeStructured({
  title: cacheDetailTitle,
  summary: "## Kurzinfo",
  decision_relevant: { scope: normalizePublicTextList(cacheDetailScope) },
}, cacheDetailTitle);
assert.deepEqual(cacheDetailStructured.decision_relevant.scope, [cacheDetailScope]);
const cacheDetailMetadata = { description: "## Kurzinfo" };
const cacheDetailList = projectPublicTenderRecord({
  title: cacheDetailTitle,
  metadata: cacheDetailMetadata,
  structured: cacheDetailStructured,
});
const cacheDetailDetail = projectPublicTenderDetailFallback({
  title: cacheDetailTitle,
  metadataJson: cacheDetailMetadata,
  staleStructuredJson: cacheDetailStructured,
  fallbackFacts: {},
}).display;
const cacheDetailModal = projectPublicDisplayFields({
  title: cacheDetailTitle,
  summary: cacheDetailList.description,
});
assert.equal(cacheDetailList.description, cacheDetailScope);
assert.deepEqual(publicFields(cacheDetailDetail), publicFields(cacheDetailList));
assert.deepEqual(publicFields(cacheDetailModal), publicFields(cacheDetailList));

const titleEchoTitle = "Sanierung der Turnhalle in Mainz";
const titleEchoMarkdown = [
  `- **Zusammenfassung:** ${titleEchoTitle}`,
  `- **Leistungsumfang:** ${titleEchoTitle}`,
  `- **Auftraggeber:** ${titleEchoTitle}`,
  "- **Leistungsort:** 55116 Mainz",
].join("\n");
const titleEchoMetadata = {
  description: "## Bekanntmachung",
  descriptionMarkdown: titleEchoMarkdown,
  client: "Stadt Mainz",
  location: "55116 Mainz",
};
const titleEchoStructured = {
  title: titleEchoTitle,
  summary: "## Bekanntmachung",
  decision_relevant: { scope: [titleEchoTitle] },
  hard_facts: { buyer: "Stadt Mainz", location: "55116 Mainz" },
};
const titleEchoNormalized = normalizeStructured(titleEchoStructured, titleEchoTitle);
assert.deepEqual(
  titleEchoNormalized.decision_relevant.scope,
  [],
  "a scope item that only repeats the tender title is not public scope",
);
const titleEchoList = projectPublicTenderRecord({
  title: titleEchoTitle,
  metadata: titleEchoMetadata,
  structured: titleEchoNormalized,
  preferredDescriptionMarkdownFallbacks: [titleEchoMarkdown],
});
const titleEchoModal = projectPublicDisplayFields({
  title: titleEchoTitle,
  client: titleEchoMetadata.client,
  location: titleEchoMetadata.location,
  summary: titleEchoStructured.summary,
  descriptionMarkdown: titleEchoMarkdown,
});
const titleEchoDetail = projectPublicTenderDetailFallback({
  title: titleEchoTitle,
  metadataJson: titleEchoMetadata,
  staleStructuredJson: titleEchoStructured,
  fallbackFacts: {},
}).display;
const titleEchoSsr = projectPublicTenderRecord({
  title: titleEchoTitle,
  metadata: titleEchoMetadata,
  structured: titleEchoNormalized,
  descriptionMarkdownFallbacks: [titleEchoMarkdown],
});
const titleEchoExpected = {
  title: titleEchoTitle,
  client: "Stadt Mainz",
  location: "55116 Mainz",
  summary: null,
  description: null,
};
for (const surface of [titleEchoList, titleEchoModal, titleEchoDetail, titleEchoSsr]) {
  assert.deepEqual({
    title: surface.title,
    client: surface.client,
    location: surface.location,
    summary: surface.summary,
    description: surface.description,
  }, titleEchoExpected);
  for (const contentLabel of ["Zusammenfassung", "Leistungsgegenstand", "Leistungsumfang"]) {
    assert.equal(
      surface.descriptionMarkdown?.includes(`- **${contentLabel}:** ${titleEchoTitle}`) ?? false,
      false,
    );
  }
}
assert.equal(
  titleEchoList.descriptionMarkdown,
  `- **Auftraggeber:** ${titleEchoTitle}\n- **Leistungsort:** 55116 Mainz`,
  "preferred Markdown preserves a title-equal non-content fact",
);
assert.equal(
  titleEchoModal.descriptionMarkdown,
  `- **Auftraggeber:** ${titleEchoTitle}\n- **Leistungsort:** 55116 Mainz`,
  "modal projection preserves title-equal non-content facts",
);
const titleEchoScopeFallback = "Die Turnhalle erhält eine neue barrierefreie Beleuchtung.";
const titleEchoWithFallback = normalizeStructured(titleEchoStructured, titleEchoTitle, {
  scope: titleEchoScopeFallback,
});
assert.deepEqual(
  titleEchoWithFallback.decision_relevant.scope,
  [titleEchoScopeFallback],
  "a title-echo scope falls through to the valid scope fallback",
);
const titleEchoFlat = normalizeStructured({
  title: titleEchoTitle,
  summary: "## Bekanntmachung",
  scope: titleEchoTitle,
}, titleEchoTitle);
assert.doesNotMatch(
  titleEchoFlat.descriptionMarkdown ?? "",
  /Sanierung der Turnhalle in Mainz/,
  "flat structured data must not generate a scope bullet that echoes the title",
);
const generatedTitleEchoMarkdown = buildTenderDescriptionMarkdown({
  client: titleEchoTitle,
  summary: titleEchoTitle,
  subject: titleEchoTitle,
  scope: titleEchoTitle,
});
assert.equal(
  pickCanonicalPublicDescriptionMarkdownForTender(titleEchoTitle, generatedTitleEchoMarkdown),
  `- **Auftraggeber:** ${titleEchoTitle}`,
  "generated canonical Markdown drops title echoes only from content bullets",
);

const truncatedScopeTitle = "2000-9 Besucherleitsystem, LRA Heidelberg VG, Bodenbelagsarbeiten RNK_EBBAU-2026-0029";
const truncatedScopeFallback = "Ausschreibung von Bodenbelagsarbeiten für das Landratsamt Rhein-Neckar-Kreis in Heidelberg.";
const truncatedScopeMarkdown = "- **Zusammenfassung:** Fliesenarbeiten\n- **Leistungsumfang:** Fliesenarbeiten Epoxidharzbeschichtung";
const truncatedScopeFallbackMarkdown = `- **Zusammenfassung:** ${truncatedScopeFallback}`;
const truncatedScopeMetadata = {
  description: truncatedScopeFallback,
  descriptionMarkdown: truncatedScopeMarkdown,
  client: "Landratsamt Rhein-Neckar-Kreis",
  location: "69115 Heidelberg",
};
const truncatedScopeStructured = {
  summary: "Fliesenarbeiten",
  descriptionMarkdown: truncatedScopeMarkdown,
  hard_facts: { buyer: "Landratsamt Rhein-Neckar-Kreis", location: "69115 Heidelberg" },
  decision_relevant: { scope: ["Fliesenarbeiten", "Epoxidharzbeschichtung", "(GTL"] },
};
const truncatedScopeMarkdownProjection = projectPublicTenderRecord({
  title: truncatedScopeTitle,
  metadata: { ...truncatedScopeMetadata, descriptionMarkdown: truncatedScopeFallbackMarkdown },
  structured: truncatedScopeStructured,
});
assert.equal(truncatedScopeMarkdownProjection.descriptionMarkdown, truncatedScopeFallbackMarkdown);
assert.doesNotMatch(truncatedScopeMarkdownProjection.descriptionMarkdown ?? "", /Fliesenarbeiten|Epoxidharzbeschichtung|GTL/);
const truncatedScopeList = projectPublicTenderRecord({
  title: truncatedScopeTitle,
  metadata: truncatedScopeMetadata,
  structured: normalizeStructured(truncatedScopeStructured, truncatedScopeTitle),
});
const truncatedScopeDetail = projectPublicTenderDetailFallback({
  title: truncatedScopeTitle,
  metadataJson: truncatedScopeMetadata,
  staleStructuredJson: truncatedScopeStructured,
  fallbackFacts: {},
}).display;
const truncatedScopeModal = projectPublicDisplayFields({
  title: truncatedScopeDetail.title,
  client: truncatedScopeDetail.client,
  location: truncatedScopeDetail.location,
  summary: truncatedScopeDetail.description,
});
const truncatedScopeIndex = buildTenderIndexDocument({
  id: 908,
  title: truncatedScopeTitle,
  source: "dtvp",
  sourceKey: "dtvp",
  url: "https://example.test/tender/908",
  deadlineAt: null,
  firstSeenAt: null,
  category: "Bauarbeiten",
  metadataJson: truncatedScopeMetadata,
  structuredJson: truncatedScopeStructured,
  rawText: truncatedScopeFallback,
  contractValueMax: null,
  slug: null,
  readinessStatus: "partial",
});
const truncatedScopeSearchHit = projectTenderSearchHit(truncatedScopeIndex, {
  title: truncatedScopeTitle,
  source: "dtvp",
  url: "https://example.test/tender/908",
  metadataJson: truncatedScopeMetadata,
  structuredJson: truncatedScopeStructured,
  rawText: truncatedScopeFallback,
});
const truncatedScopeExpected = publicFields(truncatedScopeList);
assert.equal(truncatedScopeExpected.description, truncatedScopeFallback);
assert.ok(truncatedScopeDetail.descriptionMarkdown);
assert.doesNotMatch(truncatedScopeDetail.descriptionMarkdown ?? "", /Fliesenarbeiten|Epoxidharzbeschichtung|GTL/);
assert.deepEqual(publicFields(truncatedScopeDetail), truncatedScopeExpected);
assert.deepEqual(publicFields(truncatedScopeModal), truncatedScopeExpected);
assert.deepEqual(publicFields(truncatedScopeIndex), truncatedScopeExpected);
assert.deepEqual(publicFields(truncatedScopeSearchHit), truncatedScopeExpected);
assert.equal(normalizePublicDisplayCandidate("- Verfahren - - - Lose - Ergebnisse - Verträge - - - -"), null);
assert.equal(normalizePublicDisplayCandidate("## Bekanntmachung"), null);

const enrichmentCards = [
  {
    id: 901,
    title: "Ausschreibung #901",
    client: "Unbekannt",
    location: "",
    description: "Alte Beschreibung",
    category: "Bauarbeiten",
    sourceUrl: "https://example.test/tender/901",
  },
  {
    id: 902,
    title: "Andere Ausschreibung",
    client: "Stadt Bonn",
    location: "53111 Bonn",
    description: "Unverändert",
    category: "Lieferung",
    sourceUrl: "https://example.test/tender/902",
  },
];
const enrichedCards = syncPublicTenderDisplay(enrichmentCards, 901, {
  title: "Energetische Sanierung der Grundschule Mainz",
  client: "Stadt Mainz",
  location: "55116 Mainz",
  summary: "##",
  description: "Die Grundschule erhält eine neue Heizungsanlage.",
});
assert.deepEqual(enrichedCards[0], {
  ...enrichmentCards[0],
  title: "Energetische Sanierung der Grundschule Mainz",
  client: "Stadt Mainz",
  location: "55116 Mainz",
  description: "Die Grundschule erhält eine neue Heizungsanlage.",
});
assert.deepEqual(enrichedCards[1], enrichmentCards[1], "enrichment must not update a card with another ID");
assert.deepEqual(
  syncPublicTenderDisplay(enrichmentCards, 999, {
    title: "Mismatched response",
    client: "Falscher Auftraggeber",
    location: "10115 Berlin",
    description: "Falsche Beschreibung",
  }),
  enrichmentCards,
  "an unknown target ID must not update any card",
);
assert.deepEqual(
  syncPublicTenderDisplay(enrichmentCards, 901, {
    id: 902,
    title: "Mismatched response",
    client: "Falscher Auftraggeber",
    location: "10115 Berlin",
    description: "Falsche Beschreibung",
  }),
  enrichmentCards,
  "a response with a different ID must not update the requested card",
);
const safePreviousCard = {
  id: 903,
  title: "Erneuerung der Heizungsanlage in Mainz",
  client: "Stadt Mainz",
  location: "55116 Mainz",
  description: "Die Stadt Mainz erneuert die Heizungsanlage eines Schulgebäudes.",
  category: "Bauarbeiten",
  sourceUrl: "https://example.test/tender/903",
};
const safePreviousCardAfterInvalidEnrichment = syncPublicTenderDisplay([safePreviousCard], 903, {
  title: "## Bekanntmachung",
  client: "Anmelden erforderlich, um Zugriff zu erhalten",
  location: "##",
  summary: "## Kurzinfo",
  description: "##",
});
assert.deepEqual(
  {
    title: safePreviousCardAfterInvalidEnrichment[0].title,
    client: safePreviousCardAfterInvalidEnrichment[0].client,
    location: safePreviousCardAfterInvalidEnrichment[0].location,
    description: safePreviousCardAfterInvalidEnrichment[0].description,
  },
  {
    title: safePreviousCard.title,
    client: safePreviousCard.client,
    location: safePreviousCard.location,
    description: safePreviousCard.description,
  },
  "invalid detail candidates must fall through to valid projected values already on the list card",
);
const invalidPreviousCard = {
  id: 904,
  title: "## Bekanntmachung",
  client: "Anmelden erforderlich, um Zugriff zu erhalten",
  location: "##",
  description: "SERVICE.BUND.DE - Aktuelle Ausschreibungen Haupt-Navigations-Menü Meta-Navigation Andere Ausschreibungen im Bereich",
  category: "Bauarbeiten",
  sourceUrl: "https://example.test/tender/904",
};
const invalidPreviousCardAfterSync = syncPublicTenderDisplay([invalidPreviousCard], 904, {
  title: "## Bekanntmachung",
  client: "Anmelden erforderlich, um Zugriff zu erhalten",
  location: "##",
  summary: "## Kurzinfo",
  description: "##",
});
assert.deepEqual(
  {
    title: invalidPreviousCardAfterSync[0].title,
    client: invalidPreviousCardAfterSync[0].client,
    location: invalidPreviousCardAfterSync[0].location,
    description: invalidPreviousCardAfterSync[0].description,
  },
  { title: "", client: "", location: "", description: "" },
  "invalid previous list values must not bypass the validated projection during detail sync",
);
const duplicateFactMarkdown = "- **Auftraggeber:** Stadt Mainz\n- **Leistungsort:** 55116 Mainz";
assert.equal(hasCanonicalPublicDescriptionSection(duplicateFactMarkdown, "Auftraggeber"), true);
assert.equal(hasCanonicalPublicDescriptionSection(duplicateFactMarkdown, "Leistungsort"), true);
assert.equal(hasCanonicalPublicDescriptionSection("## Ungeprüft", "Auftraggeber"), false);
assert.equal(
  projectPublicDisplayFields({
    location: ["##", "55116 Mainz"],
    summary: ["- Verfahren - - - Lose - Ergebnisse - Verträge - - - -", qualityFixtureSummary],
  }).description,
  qualityFixtureSummary,
  "invalid first candidates must not block a valid later fallback",
);

const fallbackSearchDocument = (
  overrides: Partial<typeof qualityFixtureIndex>,
) => ({
  ...qualityFixtureIndex,
  deadlineAt: 5_000,
  firstSeenAt: 200,
  hasDeadline: true,
  bundesland: "Rheinland-Pfalz",
  city: "Mainz",
  category: "Bauarbeiten",
  source: "dtvp",
  smallVendorFit: 60,
  ...overrides,
});
const fallbackSearchDocuments = [
  fallbackSearchDocument({ id: 920, firstSeenAt: 300, deadlineAt: 900, smallVendorFit: 80 }),
  fallbackSearchDocument({ id: 921, firstSeenAt: 250, deadlineAt: 950, smallVendorFit: 70, source: "service-bund" }),
  fallbackSearchDocument({ id: 922, firstSeenAt: 250, deadlineAt: 950, smallVendorFit: 95, city: "Koblenz" }),
  fallbackSearchDocument({ id: 923, firstSeenAt: 250, deadlineAt: 700, smallVendorFit: 95 }),
  fallbackSearchDocument({ id: 924, firstSeenAt: 250, deadlineAt: 950, smallVendorFit: 95, source: "other" }),
];
const fallbackSearchParams = {
  query: "Grundschule Mainz",
  bundesland: "Rheinland-Pfalz",
  city: "Mainz",
  category: "Bauarbeiten",
  source: ["dtvp", "service-bund"],
  firstSeenAtFrom: 200,
  firstSeenAtTo: 400,
  hasDeadline: true,
  deadlineAtFrom: 800,
  deadlineAtTo: 1_000,
  smallVendorFitMin: 65,
  sort: "smallVendorFit" as const,
  limit: 1,
  page: 1,
};
const fallbackSearchPage = selectTenderSearchFallbackResults(
  fallbackSearchParams,
  fallbackSearchDocuments,
  100,
);
assert.equal(fallbackSearchPage.estimatedTotalHits, 2);
assert.equal(fallbackSearchPage.hits[0]?.id, 920);
assert.equal(fallbackSearchPage.hits[0]?.description, qualityFixtureSummary);
assert.equal(fallbackSearchPage.hits[0]?.location, "55116 Mainz");
const fallbackSearchPageTwo = selectTenderSearchFallbackResults(
  { ...fallbackSearchParams, page: 2 },
  fallbackSearchDocuments,
  100,
);
assert.equal(fallbackSearchPageTwo.hits[0]?.id, 921, "DB fallback applies the same ordering and page offset");
assert.equal(
  selectTenderSearchFallbackResults({ ...fallbackSearchParams, source: [] }, fallbackSearchDocuments, 100).estimatedTotalHits,
  0,
  "an explicitly empty source filter returns no fallback matches",
);

// A source portal's Bundesland is not evidence of the tender's performance
// location and must not leak into the list/modal display as one.
const portalRegionOnlyTitle = "Rahmenzeitvertragsarbeiten 2027 - 2030";
const portalRegionOnlySummary = "Instandhaltungsarbeiten an Gebäuden und technischen Anlagen.";
const portalRegionOnlyMetadata = { description: portalRegionOnlySummary, location: "##" };
const portalRegionOnlyStructured = { summary: portalRegionOnlySummary, hard_facts: { location: "##" } };
const portalRegionOnlyIndex = buildTenderIndexDocument({
  id: 906,
  title: portalRegionOnlyTitle,
  source: "brandenburg",
  sourceKey: "brandenburg",
  url: "https://example.test/tender/906",
  deadlineAt: null,
  firstSeenAt: null,
  category: "Bauarbeiten",
  metadataJson: portalRegionOnlyMetadata,
  structuredJson: portalRegionOnlyStructured,
  rawText: portalRegionOnlySummary,
  contractValueMax: null,
  slug: null,
  readinessStatus: "partial",
});
const portalRegionOnlySearchHit = projectTenderSearchHit({
  ...portalRegionOnlyIndex,
  bundesland: "Mecklenburg-Vorpommern",
}, {
  title: portalRegionOnlyTitle,
  source: "brandenburg",
  url: "https://example.test/tender/906",
  metadataJson: portalRegionOnlyMetadata,
  structuredJson: portalRegionOnlyStructured,
  rawText: portalRegionOnlySummary,
});
const portalRegionOnlyDetail = projectPublicTenderDetailFallback({
  title: portalRegionOnlyTitle,
  metadataJson: portalRegionOnlyMetadata,
  staleStructuredJson: portalRegionOnlyStructured,
  source: "brandenburg",
  sourceUrl: "https://example.test/tender/906",
  fallbackFacts: {},
});
const portalRegionOnlyList = projectPublicDisplayFields({
  title: portalRegionOnlySearchHit.title,
  client: portalRegionOnlySearchHit.client,
  location: portalRegionOnlySearchHit.location,
  summary: portalRegionOnlySearchHit.description,
});
const portalRegionOnlyModal = projectPublicDisplayFields({
  title: portalRegionOnlyDetail.display.title,
  client: portalRegionOnlyDetail.display.client,
  location: [portalRegionOnlyDetail.display.location, portalRegionOnlySearchHit.location],
  summary: portalRegionOnlyDetail.display.description,
});
const portalRegionOnlySsr = projectPublicTenderRecord({
  title: portalRegionOnlyTitle,
  metadata: portalRegionOnlyMetadata,
  structured: normalizeStructured(portalRegionOnlyStructured, portalRegionOnlyTitle),
});
assert.equal(portalRegionOnlyIndex.bundesland, "Brandenburg");
assert.equal(portalRegionOnlySearchHit.bundesland, "Brandenburg", "current trusted source region replaces a stale indexed region");
assert.equal(portalRegionOnlySearchHit.location, "");
assert.equal(portalRegionOnlyList.location, null);
assert.equal(portalRegionOnlyModal.location, null);
assert.equal(portalRegionOnlySsr.location, null);

// Parsed public location facts must have the same fallback on list/index and
// detail surfaces, even when the explicit location field is an artifact.
const parsedLocationFallback = buildPublicAccessLimitedDescription(accessFixtureTitle, {
  client: "Stadt Mainz",
  procedure: null,
  deadline: null,
  location: "55116 Mainz",
  subject: null,
  summary: null,
});
assert.equal(extractPublicPortalFacts(parsedLocationFallback).location, "55116 Mainz");
const parsedLocationMetadata = {
  access_limited: true,
  description: parsedLocationFallback,
  client: "Stadt Mainz",
  location: "##",
};
const parsedLocationStructured = { summary: "## Bekanntmachung", hard_facts: { location: "##" } };
const parsedLocationIndex = buildTenderIndexDocument({
  id: 903,
  title: accessFixtureTitle,
  source: "dtvp",
  sourceKey: "dtvp",
  url: "https://example.test/tender/903",
  deadlineAt: null,
  firstSeenAt: null,
  category: "Bauarbeiten",
  metadataJson: parsedLocationMetadata,
  structuredJson: parsedLocationStructured,
  rawText: "Um Zugriff auf dieses Modul zu erhalten müssen Sie am Vergabeverfahren teilnehmen.",
  contractValueMax: null,
  slug: null,
  readinessStatus: "pending",
});
assert.equal(parsedLocationIndex.location, "55116 Mainz");
const parsedLocationFacts = extractPublicPortalFacts(parsedLocationFallback);
const normalizedParsedLocation = normalizeStructured(parsedLocationStructured, accessFixtureTitle, {
  buyer: parsedLocationMetadata.client,
  location: parsedLocationFacts.location,
});
const parsedLocationListProjection = projectPublicTenderRecord({
  title: accessFixtureTitle,
  metadata: parsedLocationMetadata,
  structured: normalizedParsedLocation,
  locationFallbacks: [parsedLocationFacts.location],
});
const parsedLocationModalProjection = projectPublicDisplayFields({
  title: accessFixtureTitle,
  client: [parsedLocationMetadata.client],
  location: [parsedLocationMetadata.location, parsedLocationFacts.location],
  summary: [parsedLocationStructured.summary, parsedLocationMetadata.description],
});
const parsedLocationDetailProjection = projectPublicTenderRecord({
  title: accessFixtureTitle,
  metadata: parsedLocationMetadata,
  structured: normalizedParsedLocation,
  locationFallbacks: [parsedLocationFacts.location],
});
const parsedLocationSurfaceFields = (projection: {
  title: string | null;
  client: string | null;
  location: string | null;
  description: string | null;
}) => ({
  title: projection.title,
  client: projection.client,
  location: projection.location,
  description: projection.description,
});
const parsedLocationExpected = parsedLocationSurfaceFields(parsedLocationListProjection);
assert.equal(parsedLocationExpected.location, "55116 Mainz");
assert.deepEqual(parsedLocationSurfaceFields(parsedLocationModalProjection), parsedLocationExpected);
assert.deepEqual(parsedLocationSurfaceFields(parsedLocationDetailProjection), parsedLocationExpected);
assert.deepEqual({
  title: parsedLocationIndex.title,
  client: parsedLocationIndex.client,
  location: parsedLocationIndex.location,
  description: parsedLocationIndex.description,
}, parsedLocationExpected);

const staleIndexedLocation = projectTenderSearchHit({
  ...meiliAccessHit,
  id: 904,
  bundesland: "Brandenburg",
  location: "55116 Mainz",
  city: "Mainz",
}, {
  title: accessFixtureTitle,
  source: "dtvp",
  url: "https://example.test/tender/904",
  metadataJson: { location: "##" },
  structuredJson: { summary: "## Bekanntmachung", hard_facts: { location: "##" } },
});
assert.equal(staleIndexedLocation.location, "", "a stale indexed location must not outlive the current DB projection");
assert.equal(staleIndexedLocation.city, null);
assert.equal(staleIndexedLocation.bundesland, null, "a stale indexed region must not outlive current location/source evidence");

const neubrandenburgTitle = "Gefährdungsbeurteilung";
const neubrandenburgMetadata = { location: "17033 Neubrandenburg" };
const neubrandenburgStructured = { hard_facts: { location: "17033 Neubrandenburg" } };
const neubrandenburgIndex = buildTenderIndexDocument({
  id: 14706,
  title: neubrandenburgTitle,
  source: "dtvp",
  sourceKey: "dtvp",
  url: "https://example.test/tender/14706",
  deadlineAt: null,
  firstSeenAt: null,
  category: "Bauarbeiten",
  metadataJson: neubrandenburgMetadata,
  structuredJson: neubrandenburgStructured,
  rawText: "Ausführungsort: 17033 Neubrandenburg",
  contractValueMax: null,
  slug: null,
  readinessStatus: "pending",
});
assert.equal(neubrandenburgIndex.location, "17033 Neubrandenburg");
assert.equal(neubrandenburgIndex.bundesland, "Mecklenburg-Vorpommern");
const staleNeubrandenburgSearchHit = projectTenderSearchHit({
  ...neubrandenburgIndex,
  bundesland: "Brandenburg",
}, {
  title: neubrandenburgTitle,
  source: "dtvp",
  url: "https://example.test/tender/14706",
  metadataJson: neubrandenburgMetadata,
  structuredJson: neubrandenburgStructured,
  rawText: "Ausführungsort: 17033 Neubrandenburg",
});
assert.equal(staleNeubrandenburgSearchHit.bundesland, "Mecklenburg-Vorpommern");
const mecklenburgVorpommernSearchPage = selectTenderSearchFallbackResults(
  { query: "", bundesland: "Mecklenburg-Vorpommern" },
  [neubrandenburgIndex],
  0,
);
const brandenburgSearchPage = selectTenderSearchFallbackResults(
  { query: "", bundesland: "Brandenburg" },
  [neubrandenburgIndex],
  0,
);
assert.deepEqual(mecklenburgVorpommernSearchPage.hits.map(({ id }) => id), [14706]);
assert.deepEqual(brandenburgSearchPage.hits, []);

const mvRegionSource = {
  title: "Erneuerung der Ausstattung",
  source: "net-mecklenburg-vorpommern",
  sourceKey: "net-mecklenburg-vorpommern",
  url: "https://vergabe.mv-regierung.de/tender/location-regression",
  deadlineAt: null,
  firstSeenAt: null,
  category: "Bauarbeiten",
  contractValueMax: null,
  slug: null,
  readinessStatus: "pending",
};
const buildMvRegionIndex = (id: number, location: string | null) => buildTenderIndexDocument({
  ...mvRegionSource,
  id,
  metadataJson: location ? { location } : {},
  structuredJson: location ? { hard_facts: { location } } : {},
  rawText: location ? `Ausführungsort: ${location}` : null,
});
const reprojectMvRegionHit = (
  hit: ReturnType<typeof buildTenderIndexDocument>,
  location: string | null,
  staleBundesland: string | null,
) => projectTenderSearchHit({
  ...hit,
  bundesland: staleBundesland,
}, {
  title: mvRegionSource.title,
  source: mvRegionSource.source,
  url: mvRegionSource.url,
  metadataJson: location ? { location } : {},
  structuredJson: location ? { hard_facts: { location } } : {},
  rawText: location ? `Ausführungsort: ${location}` : null,
});

const wittenbergeIndex = buildMvRegionIndex(14707, "19322 Wittenberge");
assert.equal(wittenbergeIndex.location, "19322 Wittenberge");
assert.equal(wittenbergeIndex.bundesland, "Brandenburg");
assert.equal(
  reprojectMvRegionHit(wittenbergeIndex, "19322 Wittenberge", "Mecklenburg-Vorpommern").bundesland,
  "Brandenburg",
  "a current city location must override a stale region and the portal region",
);

const ambiguousPostalIndex = buildMvRegionIndex(14708, "19322");
assert.equal(ambiguousPostalIndex.location, "19322");
assert.equal(ambiguousPostalIndex.bundesland, null);
assert.equal(
  reprojectMvRegionHit(ambiguousPostalIndex, "19322", "Brandenburg").bundesland,
  null,
  "an ambiguous current location must not inherit a portal region or stale indexed region",
);

const absentLocationIndex = buildMvRegionIndex(14709, null);
assert.equal(absentLocationIndex.location, "");
assert.equal(absentLocationIndex.bundesland, "Mecklenburg-Vorpommern");
assert.equal(
  reprojectMvRegionHit(absentLocationIndex, null, "Brandenburg").bundesland,
  "Mecklenburg-Vorpommern",
  "a trusted source may supply a region when the current location is absent",
);

const staleIndexedFacts = projectTenderSearchHit({
  ...meiliAccessHit,
  id: 906,
  client: "Veralteter Auftraggeber",
  deadlineAt: 1,
  hasDeadline: true,
  procedureType: "Veraltetes Verfahren",
}, {
  title: accessFixtureTitle,
  source: "dtvp",
  url: "https://example.test/tender/906",
  metadataJson: { client: "##", description: "##", location: "##", procedure: "##", subject: "##" },
  structuredJson: {
    summary: "## Bekanntmachung",
    hard_facts: { buyer: "##", location: "##", deadline: "##" },
    procurement: { procedure_type: "##" },
    decision_relevant: { scope: ["--"] },
  },
  deadlineAt: null,
  procedureType: "##",
});
assert.equal(staleIndexedFacts.client, "Unbekannt", "a stale indexed client must not replace invalid current values");
assert.equal(staleIndexedFacts.deadlineAt, null, "a stale indexed deadline must not replace invalid current values");
assert.equal(staleIndexedFacts.procedureType, null, "a stale indexed procedure must not replace invalid current values");

// Source-labelled facts in metadata descriptions must resolve identically in
// the live Meilisearch list, modal, and server-rendered detail projections.
const sourceOnlyFacts = {
  client: "Stadt Mainz",
  procedure: "Offenes Verfahren",
  deadline: "04.02.2030 23:59",
  location: "55116 Mainz",
  subject: "Erneuerung der Turnhalle",
  summary: null,
};
const legacyServerTimezoneDeadline = new Date("2030-02-04T23:59:00.000Z");
const correctedBerlinDeadline = parseDeadlineDate(sourceOnlyFacts.deadline)!;
const sourceOnlyDescription = buildPublicAccessLimitedDescription(accessFixtureTitle, sourceOnlyFacts);
const sourceOnlyMetadata = readPublicTenderMeta({
  access_limited: true,
  description: sourceOnlyDescription,
  client: "##",
  procedure: "--",
  location: "##",
  subject: "---",
}, { title: accessFixtureTitle, source: "dtvp" });
const sourceOnlyStructured = {
  summary: "## Bekanntmachung",
  hard_facts: { buyer: "##", location: "##", deadline: "##" },
  decision_relevant: { scope: ["-", "--"] },
  procurement: { procedure_type: "--" },
};
const sourceOnlyDisplayFacts = resolvePublicTenderDisplayFacts({
  title: accessFixtureTitle,
  metadata: sourceOnlyMetadata,
  deadlineAt: correctedBerlinDeadline,
  procedureType: "--",
  hasUsableRawText: true,
});
assert.deepEqual(sourceOnlyDisplayFacts.fallbackFacts, {
  buyer: sourceOnlyFacts.client,
  procedure: sourceOnlyFacts.procedure,
  deadline: "04.02.2030",
  location: sourceOnlyFacts.location,
  summary: sourceOnlyDescription,
  scope: sourceOnlyFacts.subject,
});
assert.equal(sourceOnlyDisplayFacts.deadlineAt?.toISOString(), parseDeadlineDate(sourceOnlyFacts.deadline)?.toISOString());
assert.equal(sourceOnlyDisplayFacts.deadlineAt?.toISOString(), "2030-02-04T22:59:00.000Z");
assert.equal(formatDeadlineDE(sourceOnlyDisplayFacts.deadlineAt), "04.02.2030");
const sourceOnlyDeadlineFallback = resolvePublicTenderDisplayFacts({
  title: accessFixtureTitle,
  metadata: sourceOnlyMetadata,
});
assert.equal(sourceOnlyDeadlineFallback.deadlineAt?.toISOString(), correctedBerlinDeadline.toISOString());
const canonicalStoredDeadline = resolvePublicTenderDisplayFacts({
  title: accessFixtureTitle,
  metadata: sourceOnlyMetadata,
  deadlineAt: new Date("2030-02-05T00:00:00.000Z"),
});
assert.equal(canonicalStoredDeadline.deadlineAt?.toISOString(), "2030-02-05T00:00:00.000Z");
assert.equal(canonicalStoredDeadline.fallbackFacts.deadline, "05.02.2030");
assert.equal(
  resolvePublicDeadlineRepair("04.02.2030 23:59", legacyServerTimezoneDeadline)?.toISOString(),
  "2030-02-04T22:59:00.000Z",
);
assert.equal(resolvePublicDeadlineRepair("04.02.2030 23:59", null), null, "do not fill missing deadlines in a timezone-only backfill");
assert.equal(
  resolvePublicDeadlineRepair("16.07.2030 10:30", new Date("2030-07-16T23:59:00.000Z")),
  null,
  "do not replace stored deadlines that do not exactly match the old UTC wall-clock parse",
);
assert.equal(
  resolvePublicDeadlineRepair("04.02.2030 22:59", parseDeadlineDate("04.02.2030 22:59")),
  null,
  "do not rewrite already-correct Berlin deadlines",
);

const sourceOnlyAccessFallback = getPublicAccessLimitedFallback({
  title: accessFixtureTitle,
  factsText: sourceOnlyMetadata.description,
  evidenceText: "Um Zugriff auf dieses Modul zu erhalten müssen Sie am Vergabeverfahren teilnehmen.",
  explicitlyAccessLimited: true,
});
assert.ok(sourceOnlyAccessFallback);
const sourceOnlyNormalized = normalizeStructured(sourceOnlyStructured, accessFixtureTitle, sourceOnlyDisplayFacts.fallbackFacts);
assert.deepEqual(sourceOnlyNormalized.decision_relevant.scope, [sourceOnlyFacts.subject]);
const sourceOnlyListProjection = projectPublicTenderRecord({
  title: accessFixtureTitle,
  metadata: sourceOnlyMetadata,
  structured: sourceOnlyNormalized,
  clientFallbacks: [sourceOnlyDisplayFacts.fallbackFacts.buyer],
  locationFallbacks: [sourceOnlyDisplayFacts.fallbackFacts.location],
  summaryFallbacks: [sourceOnlyAccessFallback.description, sourceOnlyDisplayFacts.fallbackFacts.summary, sourceOnlyDisplayFacts.fallbackFacts.scope],
});
const sourceOnlyDetailFallback = projectPublicTenderDetailFallback({
  title: accessFixtureTitle,
  metadataJson: sourceOnlyMetadata,
  source: "dtvp",
  fallbackFacts: sourceOnlyDisplayFacts.fallbackFacts,
  summaryFallbacks: [sourceOnlyAccessFallback.description, sourceOnlyDisplayFacts.fallbackFacts.scope],
  accessLimited: true,
  accessLimitedDescriptionMarkdown: sourceOnlyAccessFallback.descriptionMarkdown,
});
const sourceOnlyModalProjection = projectPublicDisplayFields({
  title: sourceOnlyDetailFallback.display.title,
  client: [sourceOnlyDetailFallback.display.client],
  location: [sourceOnlyDetailFallback.display.location],
  summary: [sourceOnlyDetailFallback.display.description],
  descriptionMarkdown: sourceOnlyDetailFallback.display.descriptionMarkdown,
});
const sourceOnlyIndex = buildTenderIndexDocument({
  id: 905,
  title: accessFixtureTitle,
  source: "dtvp",
  sourceKey: "dtvp",
  url: "https://example.test/tender/905",
  deadlineAt: correctedBerlinDeadline,
  firstSeenAt: null,
  category: "Bauarbeiten",
  metadataJson: sourceOnlyMetadata,
  structuredJson: sourceOnlyStructured,
  rawText: "Um Zugriff auf dieses Modul zu erhalten müssen Sie am Vergabeverfahren teilnehmen.",
  contractValueMax: null,
  slug: null,
  readinessStatus: "pending",
});
const sourceOnlySearchHit = projectTenderSearchHit({
  ...sourceOnlyIndex,
  deadlineAt: 1,
  client: "Veralteter Auftraggeber",
  procedureType: "Veraltetes Verfahren",
}, {
  title: accessFixtureTitle,
  source: "dtvp",
  url: "https://example.test/tender/905",
  metadataJson: sourceOnlyMetadata,
  structuredJson: sourceOnlyStructured,
  deadlineAt: correctedBerlinDeadline,
  procedureType: null,
  rawText: "Um Zugriff auf dieses Modul zu erhalten müssen Sie am Vergabeverfahren teilnehmen.",
});
const sourceOnlySurfaceFields = (projection: {
  title: string | null;
  client: string | null;
  location: string | null;
  description: string | null;
}) => ({
  title: projection.title,
  client: projection.client,
  location: projection.location,
  description: projection.description,
});
const sourceOnlyExpected = sourceOnlySurfaceFields(sourceOnlyListProjection);
assert.deepEqual(sourceOnlySurfaceFields(sourceOnlyDetailFallback.display), sourceOnlyExpected);
assert.deepEqual(sourceOnlySurfaceFields(sourceOnlyModalProjection), sourceOnlyExpected);
assert.deepEqual({
  title: sourceOnlyIndex.title,
  client: sourceOnlyIndex.client,
  location: sourceOnlyIndex.location,
  description: sourceOnlyIndex.description,
}, sourceOnlyExpected);
assert.deepEqual({
  title: sourceOnlySearchHit.title,
  client: sourceOnlySearchHit.client,
  location: sourceOnlySearchHit.location,
  description: sourceOnlySearchHit.description,
}, sourceOnlyExpected);
assert.equal(sourceOnlyIndex.deadlineAt, Math.floor(sourceOnlyDisplayFacts.deadlineAt!.getTime() / 1000));
assert.equal(sourceOnlySearchHit.deadlineAt, sourceOnlyIndex.deadlineAt);
assert.equal(sourceOnlySearchHit.procedureType, sourceOnlyFacts.procedure);

const invalidDateFacts = resolvePublicTenderDisplayFacts({
  title: "Beschaffung in Mainz",
  metadata: readPublicTenderMeta({ description: "Angebotsfrist: 31.02.2099" }, { title: "Beschaffung in Mainz" }),
});
assert.equal(invalidDateFacts.deadlineAt, null, "an impossible source date is not displayed as a deadline");

// An expired structured row is still a normalized public fallback, after the
// current metadata candidates have been validated and rejected.
const detailFallbackTitle = "Energetische Sanierung der Grundschule Mainz";
const invalidDetailMetadata = {
  client: "Anmelden erforderlich, um Zugriff zu erhalten",
  location: "00023 Anzahl Lose",
  description: "## Bekanntmachung",
  descriptionMarkdown: "## ungeprüfte Portalnotiz",
};
const staleDetailStructured = {
  title: detailFallbackTitle,
  summary: "Die Grundschule wird energetisch saniert und erhält eine neue Heizungsanlage.",
  hard_facts: { buyer: "Stadt Mainz", location: "55116 Mainz" },
  decision_relevant: { scope: ["Energetische Sanierung der Grundschule"] },
};
const invalidDetailFallbackFacts = {
  buyer: invalidDetailMetadata.client,
  location: invalidDetailMetadata.location,
  summary: invalidDetailMetadata.description,
};
const staleDetailFallback = projectPublicTenderDetailFallback({
  title: detailFallbackTitle,
  metadataJson: invalidDetailMetadata,
  staleStructuredJson: staleDetailStructured,
  source: "dtvp",
  sourceUrl: "https://example.test/tender/stale",
  fallbackFacts: invalidDetailFallbackFacts,
});
const staleDetailNormalized = normalizeStructured(
  staleDetailStructured,
  detailFallbackTitle,
  invalidDetailFallbackFacts,
);
const staleDetailSsrProjection = projectPublicTenderRecord({
  title: detailFallbackTitle,
  metadata: invalidDetailMetadata,
  structured: staleDetailNormalized,
});
const displayFields = (projection: typeof staleDetailFallback.display) => ({
  title: projection.title,
  client: projection.client,
  location: projection.location,
  summary: projection.summary,
  description: projection.description,
  descriptionMarkdown: projection.descriptionMarkdown,
});
assert.deepEqual(displayFields(staleDetailFallback.display), displayFields(staleDetailSsrProjection));
assert.equal(staleDetailFallback.display.title, detailFallbackTitle);
assert.equal(staleDetailFallback.display.client, "Stadt Mainz");
assert.equal(staleDetailFallback.display.location, "55116 Mainz");
assert.equal(
  staleDetailFallback.display.summary,
  "Die Grundschule wird energetisch saniert und erhält eine neue Heizungsanlage.",
);
assert.equal(staleDetailFallback.display.description, staleDetailFallback.display.summary);
assert.ok(isCanonicalPublicDescriptionMarkdown(staleDetailFallback.display.descriptionMarkdown));

// Without a stale row, the same route helper keeps the normal metadata fallback.
const currentDetailMetadata = {
  client: "Landeshauptstadt Mainz",
  location: "55116 Mainz",
  description: "Die Stadt Mainz erneuert die Beleuchtung einer Schule.",
};
const metadataDetailFallback = projectPublicTenderDetailFallback({
  title: "Erneuerung der Schulbeleuchtung",
  metadataJson: currentDetailMetadata,
  source: "dtvp",
  sourceUrl: "https://example.test/tender/current",
  fallbackFacts: {
    buyer: currentDetailMetadata.client,
    location: currentDetailMetadata.location,
    summary: currentDetailMetadata.description,
  },
});
assert.equal(metadataDetailFallback.display.title, "Erneuerung der Schulbeleuchtung");
assert.equal(metadataDetailFallback.display.client, currentDetailMetadata.client);
assert.equal(metadataDetailFallback.display.location, currentDetailMetadata.location);
assert.equal(metadataDetailFallback.display.summary, currentDetailMetadata.description);
assert.equal(metadataDetailFallback.display.description, currentDetailMetadata.description);

const listRouteSource = readFileSync("app/api/tenders/public/list/route.ts", "utf8");
const detailRouteSource = readFileSync("app/api/tenders/public/detail/route.ts", "utf8");
const ssrPageSource = readFileSync("app/ausschreibung/[...params]/page.tsx", "utf8");
const detailModalSource = readFileSync("components/AusschreibungenSection.tsx", "utf8");
const searchRouteSource = readFileSync("app/api/tenders/search/route.ts", "utf8");
const meiliSearchSource = readFileSync("lib/meilisearch.ts", "utf8");
const pipelineSource = readFileSync("lib/pipeline.ts", "utf8");
const generateMetadataSource = ssrPageSource.slice(
  ssrPageSource.indexOf("export async function generateMetadata"),
  ssrPageSource.indexOf("export default async function TenderDetailPage"),
);
assert.match(listRouteSource, /getPublicAccessLimitedFallback/);
assert.match(listRouteSource, /resolvePublicTenderDisplayFacts\(/);
assert.match(detailRouteSource, /getPublicAccessLimitedFallback/);
assert.match(detailRouteSource, /const cachedAccess = accessLimited;\s*const cachedAccessFallback = cachedAccess \? accessFallback : null;/);
assert.match(detailRouteSource, /resolvePublicTenderDisplayFacts\(/);
assert.match(ssrPageSource, /getPublicAccessLimitedFallback/);
assert.match(ssrPageSource, /resolvePublicTenderDisplayFacts\(/);
assert.match(
  generateMetadataSource,
  /projectPublicTenderSeoFacts\(/,
  "SEO metadata must use the shared fallbackFacts projection",
);
assert.match(
  generateMetadataSource,
  /resolvePublicTenderDisplayFacts\(\{[\s\S]*?hasUsableRawText: Boolean\(row\.rawText\?\.trim\(\)\)/,
);
assert.doesNotMatch(
  generateMetadataSource,
  /normalizeStructured\(row\.structuredJson \?\? row\.metadataJson,\s*row\.title \?\? ""\)/,
  "SEO metadata must not project without fallbackFacts (would diverge from the rendered body)",
);
assert.match(detailRouteSource, /const cachedDisplay = projectCachedPublicTenderDetail\(/);
assert.match(detailRouteSource, /sanitizeStructuredValue\(/);
assert.match(ssrPageSource, /sanitizeStructuredValue\(sd\?\.jsonBlob \?\? tender\.metadataJson\)/);
assert.match(detailModalSource, /const projectTenderDisplay = \(tender: ApiTender\) => projectPublicTenderRecord\(/);
assert.match(detailModalSource, /if \(res2\.ok && !data2\.enriching\) \{\s*setDetailData\(data2\);\s*setTenders\(\(previous\) => syncPublicTenderDisplay\(previous, tender\.id, data2\)\);\s*\}/);
assert.match(detailModalSource, /const display = projectPublicTenderRecord\(/);
assert.match(detailModalSource, /title:\s*d\.title,/);
assert.match(detailModalSource, /title:\s*t\.title,/);
assert.match(detailModalSource, /location:\s*tender\.location,/);
assert.match(detailModalSource, /location:\s*d\.location,/);
assert.match(detailModalSource, /location:\s*t\.location,/);
assert.doesNotMatch(detailModalSource, /location:\s*\[tender\.location,\s*tender\.city,\s*tender\.bundesland\]/);
assert.doesNotMatch(detailModalSource, /location:\s*\[d\.location,\s*t\.location,\s*t\.city,\s*t\.bundesland\]/);
assert.match(detailModalSource, /const displayLocation = display\.location \?\? "–";/);
assert.match(detailModalSource, /const location = display\.location \?\? "–";/);
assert.match(ssrPageSource, /const displayLocation = location \|\| "–";/);
assert.match(ssrPageSource, /hasCanonicalPublicDescriptionSection\(descriptionMarkdown, label\)/);
assert.match(ssrPageSource, /!markdownHasSection\(fact\.markdownLabel\)/);
assert.match(detailModalSource, /client && !markdownHasSection\("Auftraggeber"\)/);
assert.match(detailModalSource, /!markdownHasSection\("Leistungsort"\) && <Box>/);
assert.match(searchRouteSource, /searchTenders\(/);
assert.match(meiliSearchSource, /const display = currentDisplay;/);
assert.match(searchRouteSource, /bundesland:\s*hit\.bundesland/);
assert.match(meiliSearchSource, /\.filter\(\(hit\) => !params\.bundesland \|\| hit\.bundesland === params\.bundesland\)/);
assert.match(pipelineSource, /parseDeadlineDate\(tender\.deadline\)/);
assert.match(pipelineSource, /const cachedStructuredChanged = !isDeepStrictEqual\(normalizedCached, blob\)/);
assert.match(pipelineSource, /if \(cachedStructuredChanged\) \{[\s\S]*?markCatalogDirty\(\[tenderId\]\);[\s\S]*?enqueueJob\(JOB_SYNC_MEILI/);
assert.match(
  pipelineSource,
  /const groundedReferenceNumber = pickSourceBackedPublicCandidate\(\s*sourceEvidence,\s*meta\.reference_number,\s*meta\.referenceNumber,\s*\)\s*\|\|\s*null;/,
  "cache detail must validate and source-ground both reference aliases in precedence order",
);

// Cached detail path (the modal's primary source): a metadata description that
// cleans to empty (heading remnant) must fall through to the validated
// fallbackFacts.summary, exactly like the SSR page and the Meilisearch index.
const cachedPathTitle = "Umbau der Sporthalle Musterstadt";
const cachedPathSummary = "Die Sporthalle wird umgebaut und erhält eine neue Lüftungsanlage.";
const cachedPathFacts = {
  buyer: "Stadt Musterfeld",
  procedure: null,
  deadline: null,
  location: "Musterstadt",
  summary: cachedPathSummary,
  scope: "Umbau der Sporthalle",
};
const cachedPathMeta = readPublicTenderMeta(
  { description: "## Bekanntmachung", location: "##" },
  { title: cachedPathTitle },
);
const cachedPathStructured = normalizeStructured(
  { decision_relevant: {} },
  cachedPathTitle,
  cachedPathFacts,
);
const cachedPathDisplay = projectCachedPublicTenderDetail({
  title: cachedPathTitle,
  cachedMeta: cachedPathMeta,
  tenderMeta: cachedPathMeta,
  structured: cachedPathStructured,
  fallbackFacts: cachedPathFacts,
  cachedAccessFallback: null,
});
assert.equal(
  cachedPathDisplay.summary,
  cachedPathSummary,
  "a cleaned-to-empty cached metadata description must fall through to the validated fallbackFacts.summary",
);
assert.equal(
  cachedPathDisplay.location,
  "Musterstadt",
  "a stored `##` location must not surface in the cached modal display",
);

// Same fixture must produce the same summary on the SSR page shape (shared
// deterministic projection, no per-surface divergence).
const cachedPathSsrDisplay = projectPublicTenderRecord({
  title: cachedPathTitle,
  metadata: { description: "## Bekanntmachung", location: "##" },
  structured: cachedPathStructured,
  locationFallbacks: [cachedPathStructured.hard_facts.location, cachedPathMeta.location, cachedPathFacts.location],
  summaryFallbacks: [null, cachedPathFacts.summary, cachedPathFacts.scope],
});
assert.equal(cachedPathSsrDisplay.summary, cachedPathDisplay.summary, "modal and detail page must agree on the same fixture");
assert.equal(cachedPathSsrDisplay.location, cachedPathDisplay.location, "modal and detail page must agree on the location for the same fixture");

// Uncached detail path (instant answer while LLM enrichment runs): the call
// site must use the exact same summary fallback chain as the SSR page and the
// Meilisearch index ([accessFallback, fallbackFacts.summary, fallbackFacts.scope]).
// Regression guard: without fallbackFacts.summary the instant modal answer can
// diverge from the cached modal and the detail page.
assert.match(
  detailRouteSource,
  /summaryFallbacks:\s*\[accessFallback\?\.description,\s*fallbackFacts\.summary,\s*fallbackFacts\.scope\]/,
  "the uncached detail path must include fallbackFacts.summary in its summary fallback chain, like SSR and the Meilisearch index",
);

// Projection-level regression: on the uncached fallback shape, a metadata
// description that cleans to empty falls through to the validated
// fallbackFacts.summary and agrees with the cached modal and the SSR page.
const uncachedPathDisplay = projectPublicTenderDetailFallback({
  title: cachedPathTitle,
  metadataJson: { description: "## Bekanntmachung", location: "##" },
  staleStructuredJson: null,
  source: "dtvp",
  sourceUrl: "https://example.test/tender",
  fallbackFacts: cachedPathFacts,
  summaryFallbacks: [null, cachedPathFacts.summary, cachedPathFacts.scope],
  descriptionMarkdownFallbacks: [cachedPathMeta.descriptionMarkdown],
  accessLimited: false,
  accessLimitedDescriptionMarkdown: null,
});
assert.equal(
  uncachedPathDisplay.display.summary,
  cachedPathSummary,
  "the uncached instant modal path must fall through to the validated fallbackFacts.summary",
);
assert.equal(uncachedPathDisplay.display.summary, cachedPathDisplay.summary);
assert.equal(uncachedPathDisplay.display.summary, cachedPathSsrDisplay.summary, "all three surfaces must agree on the same fixture");
assert.equal(uncachedPathDisplay.display.location, cachedPathDisplay.location, "a stored `##` location must not surface on the uncached instant path either");

// SEO metadata projection: `<meta>` location must match the rendered body's
// Standort, falling through an invalid stored `##` location.
const seoFacts = projectPublicTenderSeoFacts({
  title: cachedPathTitle,
  metadataJson: { client: "Stadt Musterfeld", location: "##", description: "Umbau der Sporthalle in Musterstadt" },
  structuredJson: null,
  source: "dtvp",
  fallbackFacts: cachedPathFacts,
});
assert.equal(seoFacts.location, "Musterstadt", "SEO location must use the same validated fallback as the rendered body");
assert.equal(seoFacts.client, "Stadt Musterfeld");

// Shared structured-blob sanitizer (modal API and SSR page): mojibake is
// repaired and sensitive keys are stripped recursively.
const sanitizedBlob = sanitizeStructuredValue({
  description: "Baugrundst\uFFFDck und Ma\uFFFDnahme",
  cookie: "session=secret",
  nested: { authorization: "Bearer x", note: "\uFFFDbersicht" },
}) as Record<string, unknown>;
assert.equal(sanitizedBlob.description, "Baugrundstück und Maßnahme");
assert.equal("cookie" in sanitizedBlob, false, "sensitive keys must be stripped from the structured blob");
const sanitizedNested = sanitizedBlob.nested as Record<string, unknown>;
assert.equal("authorization" in sanitizedNested, false);
assert.equal(sanitizedNested.note, "Übersicht");

console.log("Public endpoint quality tests passed.");
