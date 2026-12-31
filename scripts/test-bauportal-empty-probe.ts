import assert from "node:assert/strict";
import { bauportalListingDetailLinkCount } from "../lib/public-tender-scraper";
import { isUnexpectedEmptyPublicSourceResult } from "../lib/public-pagination";

// Link-Muster zählt bauportal-Detail-Links (Listing + Liveness-Probe).
const generalListing = `
  <html><body>
    <a href="oeffentliche_ausschreibung_vobvol_details_6208_Ort_Projekt_3213113.html">A</a>
    <a href="/oeffentliche_ausschreibung_details_123_Andere_999.html">B</a>
    <a href="https://www.bauportal-deutschland.de/oeffentliche_ausschreibung_details_456_X_1.html">C</a>
    <a href="ausschreibungen.html">Kein Detail</a>
    <a href="oeffentliche_ausschreibung_vobvol_details_999_Y.html?seite=2">Anker zählt nicht (endet nicht auf .html)</a>
  </body></html>
`;
assert.equal(bauportalListingDetailLinkCount(generalListing), 3, "zählt nur _details_-Links mit .html-Ende");
assert.equal(bauportalListingDetailLinkCount(""), 0, "leere Seite zählt 0");

// Aktuelle Kategorie-Situation (2026-12-31): Seite lädt, listet 0 Links.
const emptyCategory = `<html><head><title>Ausschreibungen für Facility Management - Hausverwaltung | Seite 1</title></head><body><a href="ausschreibungsarchiv.html">Archiv</a></body></html>`;
assert.equal(bauportalListingDetailLinkCount(emptyCategory), 0, "leere Kategorie zählt 0");

// Klassifikation: Portal lebt (Probe > 0) → emptyIsSweepEnd → kein Ausfall.
const base = {
  emptyAllowed: false,
  tenderCount: 0,
  exhausted: true,
  pendingCount: 0,
  listedCount: 0,
  detailAttempted: 0,
};
assert.equal(isUnexpectedEmptyPublicSourceResult({ ...base, emptyIsSweepEnd: true }), false, "lebendes Portal mit leerer Kategorie ist kein unexpected empty");
assert.equal(isUnexpectedEmptyPublicSourceResult({ ...base, emptyIsSweepEnd: false }), true, "tot wirkendes Portal (Probe 0) bleibt unexpected empty");

console.log("test-bauportal-empty-probe: OK");
