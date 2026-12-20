import {
  parseTedApiListing,
  stripTedDisplayTitle,
  tedApiLocalizedString,
  tedApiGermanStrings,
  tedApiNoticeToTender,
  tedApiListingQuery,
} from "../lib/public-tender-scraper";
import { parseDeadlineDate } from "../lib/date-utils";
import assert from "node:assert";

// tedApiListingQuery: the sort clause must live in the query — the API ignores
// a body-level "sortOrder" and then returns the window oldest-first, so the
// freshest notices would wait for a full ascending walk.
const tedQuery = tedApiListingQuery("20261206");
assert.ok(tedQuery.includes("place-of-performance=DEU"), "country filter missing");
assert.ok(tedQuery.includes("publication-date>=20261206"), "window filter missing");
assert.ok(/SORT BY publication-date DESC\s*$/.test(tedQuery), `sort clause missing or not terminal: ${tedQuery}`);

// parseTedApiListing: valid numbers kept, junk dropped, dedupe, total + notices carried.
const tedListing = parseTedApiListing({
  totalNoticeCount: 1832,
  notices: [
    { "publication-number": "123456-2026" },
    { "publication-number": "123456-2026" },
    { "publication-number": "not-a-number" },
    { "publication-number": "" },
    {},
    { "publication-number": " 789012-2026 " },
  ],
});
assert.deepEqual(tedListing.ids, ["123456-2026", "789012-2026"]);
assert.equal(tedListing.total, 1832);
assert.equal(tedListing.notices.length, 6);

// tedApiLocalizedString: shapes seen in the API (string, string[], {deu}, {mul}).
assert.equal(tedApiLocalizedString("Direkt"), "Direkt");
assert.equal(tedApiLocalizedString(["A", "B"]), "A");
assert.equal(tedApiLocalizedString({ deu: "Dienstleistungen" }), "Dienstleistungen");
assert.equal(tedApiLocalizedString({ deu: ["Erster", "Zweiter"] }), "Erster");
assert.equal(tedApiLocalizedString({ mul: ["Berlin"] }), "Berlin");
assert.equal(tedApiLocalizedString({}), null);
assert.equal(tedApiLocalizedString(undefined), null);

// tedApiGermanStrings: multi-lot descriptions join; unknown languages ignored.
assert.deepEqual(tedApiGermanStrings({ deu: ["Los 1 Text", "Los 2 Text"] }), ["Los 1 Text", "Los 2 Text"]);
assert.deepEqual(tedApiGermanStrings({ eng: ["English only"] }), []);
assert.deepEqual(tedApiGermanStrings("Direkter Text"), ["Direkter Text"]);

// stripTedDisplayTitle: country + CPV label dropped; digit-bearing segments kept.
assert.equal(
  stripTedDisplayTitle("Deutschland – Dienstleistungen von Sicherheitsdiensten – Personelle Sicherheitsdienstleistungen für mehrere Standorte der ONTRAS-Gruppe"),
  "Personelle Sicherheitsdienstleistungen für mehrere Standorte der ONTRAS-Gruppe",
);
assert.equal(
  stripTedDisplayTitle("Deutschland – Label – Teil A – Teil B"),
  "Teil A – Teil B",
);
assert.equal(stripTedDisplayTitle("Deutschland – Titel mit 2 Terminen"), "Titel mit 2 Terminen");
assert.equal(stripTedDisplayTitle("Neubau Feuerwehrhaus"), "Neubau Feuerwehrhaus");

// tedApiNoticeToTender: full mapping from a captured cn-standard response.
const notice = {
  "publication-number": "846757-2026",
  "notice-type": "cn-standard",
  "notice-title": { deu: "Deutschland – Reinigung und Sanierung des städtischen und ländlichen Raumes, und zugehörige Dienstleistungen – Gewässerunterhaltung 2. Ordnung Nordwest, Gewässerunterhaltung 2. Ordnung im Bezirk Spandau 2027-2030" },
  "description-lot": { deu: ["Ufer-, Gewässer- und Schwerpunktreinigung an 35 Fließgewässern."] },
  "description-proc": { deu: "Ufer-, Gewässer- und Schwerpunktreinigung an 35 Fließgewässern." },
  "deadline-receipt-request": ["2027-01-21T10:00:00+01:00"],
  "deadline-receipt-tender-date-lot": ["2027-01-21+01:00"],
  "organisation-name-buyer": { deu: ["Land Berlin, Senatsverwaltung für Mobilität, Verkehr, Klimaschutz und Umwelt"] },
  "buyer-city": { mul: ["Berlin"] },
  "place-of-performance-city-lot": ["Berlin"],
  "additional-classification-lot": ["79713000", "79715000"],
  links: {
    html: { DEU: "https://ted.europa.eu/de/notice/-/detail/846757-2026" },
    pdf: { DEU: "https://ted.europa.eu/de/notice/846757-2026/pdf" },
  },
};
const tender = tedApiNoticeToTender(notice, "846757-2026");
assert.ok(tender, "tender extracted");
assert.equal(tender.title, "Gewässerunterhaltung 2. Ordnung Nordwest, Gewässerunterhaltung 2. Ordnung im Bezirk Spandau 2027-2030");
assert.equal(tender.client, "Land Berlin, Senatsverwaltung für Mobilität, Verkehr, Klimaschutz und Umwelt");
assert.equal(tender.deadline, "2027-01-21T10:00:00+01:00");
assert.equal(tender.location, "Berlin");
assert.deepEqual(tender.cpvCodes, ["79713000", "79715000"]);
assert.equal(tender.sourceUrl, "https://ted.europa.eu/de/notice/-/detail/846757-2026");
assert.deepEqual(tender.pdfUrls, ["https://ted.europa.eu/de/notice/846757-2026/pdf"]);
assert.equal(tender.source, "TED");
assert.equal(tender.externalId, "846757-2026");
assert.ok(tender.description.includes("Schwerpunktreinigung"));
assert.ok(tender.descriptionMarkdown.length > 0, "descriptionMarkdown built");
// Deadline parses (ISO with offset falls through to new Date()).
assert.ok(parseDeadlineDate(tender.deadline) instanceof Date);

// Date-only receipt fallback ("2027-01-21+01:00") normalizes to a bare date.
const dateOnlyNotice = {
  "publication-number": "846796-2026",
  "notice-title": { deu: "Deutschland – Bau von Bahnhöfen – Modernisierung VST Hagen Hbf" },
  "description-lot": { deu: ["Modernisierung des Verkehrssteigs Hagen Hbf."] },
  "deadline-receipt-tender-date-lot": ["2027-01-12+01:00"],
  "organisation-name-buyer": { deu: ["Deutsche Bahn AG"] },
};
const dateOnlyTender = tedApiNoticeToTender(dateOnlyNotice, "846796-2026");
assert.ok(dateOnlyTender);
assert.equal(dateOnlyTender.deadline, "2027-01-12");
assert.ok(parseDeadlineDate(dateOnlyTender.deadline) instanceof Date);

// Award notice without deadline/decription-lot: still extractable.
const canNotice = {
  "publication-number": "578339-2026",
  "notice-type": "can-standard",
  "notice-title": { deu: "Deutschland – Dienstleistungen von Sicherheitsdiensten – Personelle Sicherheitsdienstleistungen für mehrere Standorte der ONTRAS-Gruppe" },
  "description-lot": { deu: ["Die ONTRAS Gastransport GmbH plant die Neuvergabe der personellen Sicherheitsdienstleistungen."] },
  "organisation-name-buyer": { deu: ["ONTRAS Gastransport GmbH"] },
  "buyer-city": { mul: ["Leipzig"] },
  "place-of-performance-city-lot": ["Leipzig", "Sayda", "Leipzig"],
  "additional-classification-lot": ["79713000"],
};
const canTender = tedApiNoticeToTender(canNotice, "578339-2026");
assert.ok(canTender);
assert.equal(canTender.deadline, null);
assert.equal(canTender.location, "Leipzig, Sayda");
assert.equal(canTender.sourceUrl, "https://ted.europa.eu/de/notice/-/detail/578339-2026");
assert.deepEqual(canTender.pdfUrls, ["https://ted.europa.eu/de/notice/578339-2026/pdf"]);

// Non-German or titleless notices are dropped.
assert.equal(tedApiNoticeToTender({ "notice-title": { eng: "Germany – Security services – Title only" } }, "999999-2026"), null);
assert.equal(tedApiNoticeToTender({}, "999999-2026"), null);

console.log("test-ted-api-extraction: alle Pruefungen bestanden");
