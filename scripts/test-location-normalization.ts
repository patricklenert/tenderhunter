import assert from "node:assert/strict";
import { pickValidatedPublicLocation, projectPublicDisplayFields } from "../lib/public-content-quality";
import { deriveBundesland, deriveCity, normalizeBundesland } from "../lib/bundesland";
import { normalizeOperatingArea, normalizeTenderLocation } from "../lib/location";

const RHEINLAND_PFALZ = "Rheinland-Pfalz";

for (const alias of ["RLP", "RP", "r.l.p.", "Rheinland Pfalz", "Rheinland-Pfalz"]) {
  assert.equal(normalizeBundesland(alias), RHEINLAND_PFALZ, `Bundesland alias: ${alias}`);
  assert.equal(deriveBundesland(alias), RHEINLAND_PFALZ, `Location alias: ${alias}`);
}

const rheinlandPfalzCities: Array<[string, string]> = [
  ["Koblenz", "Koblenz"],
  ["Ludwigshafen am Rhein", "Ludwigshafen"],
  ["Bad Kreuznach", "Bad Kreuznach"],
  ["Bingen am Rhein", "Bingen"],
  ["Frankenthal (Pfalz)", "Frankenthal"],
  ["Germersheim", "Germersheim"],
  ["Idar-Oberstein", "Idar-Oberstein"],
  ["Landau in der Pfalz", "Landau"],
  ["Neustadt an der Weinstrasse", "Neustadt an der Weinstraße"],
  ["Neuwied", "Neuwied"],
  ["Pirmasens", "Pirmasens"],
  ["Speyer", "Speyer"],
  ["Worms", "Worms"],
  ["Zweibruecken", "Zweibrücken"],
];

for (const [location, city] of rheinlandPfalzCities) {
  assert.equal(deriveBundesland(location), RHEINLAND_PFALZ, `RLP city: ${location}`);
  assert.equal(deriveCity(location), city, `RLP city canonicalization: ${location}`);
}

const postalCodeCases: Array<[string, string]> = [
  ["54290", RHEINLAND_PFALZ],
  ["Ausführungsort: 54 290 Trier", RHEINLAND_PFALZ],
  ["76726", RHEINLAND_PFALZ],
  ["76829 Landau", RHEINLAND_PFALZ],
  ["66953", RHEINLAND_PFALZ],
  ["66482", RHEINLAND_PFALZ],
  ["76706", "Baden-Württemberg"],
  ["76133", "Baden-Württemberg"],
  ["76275", "Baden-Württemberg"],
  ["66111", "Saarland"],
  ["66424", "Saarland"],
  ["53113", "Nordrhein-Westfalen"],
  ["57072", "Nordrhein-Westfalen"],
];

for (const [location, bundesland] of postalCodeCases) {
  assert.equal(deriveBundesland(location), bundesland, `Postal code: ${location}`);
}

assert.equal(deriveBundesland("54"), null, "A postal prefix alone is not a postal code");
assert.equal(deriveBundesland("Neubrandenburg"), "Mecklenburg-Vorpommern");
assert.equal(deriveBundesland("17033 Neubrandenburg"), "Mecklenburg-Vorpommern");
assert.equal(deriveBundesland("17033"), null, "An ambiguous postal code must not infer a Bundesland");
assert.equal(deriveBundesland("19322 Wittenberge"), "Brandenburg");
assert.equal(deriveBundesland("19246 Zarrentin am Schaalsee"), "Mecklenburg-Vorpommern");
assert.equal(deriveBundesland("19322"), null, "An ambiguous postal code must not infer a Bundesland");
assert.equal(deriveBundesland("Brandenburg"), "Brandenburg");
assert.equal(deriveBundesland("Brandenburg an der Havel"), "Brandenburg");

assert.deepEqual(normalizeOperatingArea(["RLP", "RP", "Bayern"]), {
  nationwide: false,
  bundeslaender: [RHEINLAND_PFALZ, "Bayern"],
  unresolvedRegions: [],
});

assert.deepEqual(normalizeTenderLocation({ metadataLocation: "66953" }), {
  bundesland: RHEINLAND_PFALZ,
  city: null,
  label: RHEINLAND_PFALZ,
  source: "metadata",
});

assert.equal(
  normalizeTenderLocation({ city: "Zweibruecken" }).label,
  "Zweibrücken, Rheinland-Pfalz",
);

// Nackte Feld-Labels/Platzhalter dürfen nie als Stadt oder Standort durchrutschen.
for (const junk of ["Ort:", "Ort", "Land", "Stadt:", "Standort:", "Ausführungszeitraum:", "Postanschrift", "Postanschrift:"]) {
  assert.equal(deriveCity(junk), null, `Junk-Standort muss null ergeben: ${junk}`);
  assert.equal(deriveCity(`42285 ${junk.replace(/:$/, "")}`), null, `Junk-Stadt nach PLZ muss null ergeben: ${junk}`);
}
assert.equal(deriveCity("42285 Land"), null, "Unbekanntes Wort nach PLZ ist keine Stadt");
assert.equal(deriveCity("42285 Wuppertal"), "Wuppertal", "Gültige Stadt nach PLZ bleibt erhalten");
assert.equal(deriveCity("80331 Ort"), null, "PLZ plus nacktes Label-Wort ist keine Stadt");

// Chop-Fragmente und Platzhalter aus alten Extractor-Beständen (Produktion
// 2026-12-29: "ührung" aus "Ausführung von Bauleistungen", "xxx", Satz-Chops
// aus "Dies sind die Reviere …") dürfen nie als Standort durchrutschen.
for (const junk of [
  "ührung",
  "xxx",
  "führung",
  "e sind die Reviere Grittel, Heidhof, Neu Göhren u. Niendorf des Forstamtes Kaliß der Landesforstanstalt M-V",
  "software-service@bnetza.de Bundesnetzagentur Tulpenfeld 4 53113 Bonn 6.",
  "Ausführungszeit (Monat/Jahr)",
]) {
  assert.equal(pickValidatedPublicLocation(junk), "", `Junk-Standort muss verworfen werden: ${junk}`);
}

// Inhalts tragende Satz-Standorte bleiben gültig (echte Ortsinfo, kein Label).
for (const keep of [
  "Durchführungsort ist Hannover in den Räumen des Bildungsträgers",
  "Mehrere Ausführungsorte im Bezirk des REZ Südwest, AA Frankfurt/Main, AA Bad Homburg",
]) {
  assert.notEqual(pickValidatedPublicLocation(keep), "", `Inhaltstragender Standort darf nicht verworfen werden: ${keep}`);
}

// Geografische Allgemeinwerte und beschreibende Mehrwort-Werte bleiben gültig.
for (const valid of [
  "bundesweit",
  "deutschlandweit",
  "bayern",
  "mecklenburg-vorpommern",
  "u.a. Ritterhude (s. Leistungsbeschreibung)",
  "div. Schulen im Stadtgebiet von Halle (Saale)",
  "diverse Orte",
  "gem. Ausschreibungsunterlagen",
]) {
  assert.equal(pickValidatedPublicLocation(valid), valid, `Gültiger Standort muss erhalten bleiben: ${valid}`);
}

// Alter Postverteil-Zusatz wird abgestreift, der Ort bleibt.
assert.equal(pickValidatedPublicLocation("hamburg 6."), "hamburg");

// Erstes Kandidat-Feld ungültig → Fallback auf den nächsten validen Kandidaten.
assert.equal(pickValidatedPublicLocation("ührung", "Köln"), "Köln");
assert.equal(pickValidatedPublicLocation("ührung", "xxx"), "", "Kein valider Kandidat → leer");

// Oberflächen-Konsistenz: dieselbe Fixture (structured Junk + leeres Metadata)
// ergibt auf dem gemeinsamen Projektions-Sink (Liste, Modal, Detailseite) leer.
const choppedFixture = projectPublicDisplayFields({
  location: [{ hard_facts: { location: "ührung" } }, {}, "ührung"],
});
assert.equal(choppedFixture.location ?? "", "", "Chop-Fragment darf keine Oberfläche erreichen");
const fallbackFixture = projectPublicDisplayFields({
  location: [{ hard_facts: { location: "ührung" } }, {}, "Köln"],
});
assert.equal(fallbackFixture.location, "Köln", "Valider Fallback-Kandidat muss gewinnen");

console.log("Location normalization tests passed.");
