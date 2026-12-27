import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  BEMZ_DETAIL_DELAY_MS,
  addBemzDays,
  bemzNoticeUrl,
  berlinDateString,
  deriveBemzNoticeFields,
  fetchBemzDayExport,
  normalizeBemzTitle,
  parseBemzExportZip,
  parseCsv,
  planBemzMissingDays,
  type BemzNoticeDomain,
} from "../lib/bemz-notices";
import { buildOeffentlicheVergabeDetails } from "../lib/oeffvergabe-enrichment";

const fixture = (name: string): string => resolve(process.cwd(), "scripts/fixtures/bemz", name);
const readJson = (name: string): BemzNoticeDomain => JSON.parse(readFileSync(fixture(name), "utf8")) as BemzNoticeDomain;

// --- CSV parsing: BOM, delimiter detection, quotes, "" escapes, embedded newlines ---
assert.deepEqual(
  parseCsv("\uFEFFname;note\r\n\"Wert; 1\";\"Zeile 1\r\nZeile 2 \"\"zitiert\"\"\"\r\nB;C\r\n"),
  [
    ["name", "note"],
    ["Wert; 1", 'Zeile 1\r\nZeile 2 "zitiert"'],
    ["B", "C"],
  ],
);
assert.deepEqual(
  parseCsv("a,b\n\"x,y\",\"line1\nline2\"\n"),
  [["a", "b"], ["x,y", "line1\nline2"]],
);
assert.deepEqual(parseCsv("\uFEFF"), []);
assert.deepEqual(parseCsv("a\tb\r\n1\t2\r\n"), [["a", "b"], ["1", "2"]]);

const purposeCsv = readFileSync(fixture("purpose-quoted.csv"), "utf8");
const purposeRows = parseCsv(purposeCsv);
assert.equal(purposeRows.length, 3);
assert.equal(purposeRows[0][0], "noticeIdentifier");
const purposeDescriptions = purposeRows.slice(1).map((row) => row[9]);
assert.ok(purposeDescriptions.some((description) => description.includes('"')), "quoted values survive");
assert.ok(purposeDescriptions.some((description) => description.includes("\n")), "embedded newlines survive");
assert.deepEqual(parseCsv(`\uFEFF${purposeCsv}`), purposeRows, "BOM is stripped");

// --- Day export join (trimmed real export) ---
const zipBuffer = readFileSync(fixture("notice-export-2026-12-15.zip"));
const exportResult = parseBemzExportZip(zipBuffer);
assert.equal(exportResult.skippedNonCompetition, 2, "result/change notices are skipped");
assert.equal(exportResult.notices.length, 4);
const noticesById = new Map(exportResult.notices.map((notice) => [notice.noticeIdentifier, notice]));
assert.ok(!noticesById.has("a7d80e0e-7d38-48b9-b177-f3c21007a071"));
assert.ok(!noticesById.has("d7613dcd-f9a1-48e4-a8ac-bf4f83e03456"));

const erlangen = noticesById.get("6cf764f6-7e09-4fe3-8a20-9e5325390803");
assert.ok(erlangen);
assert.equal(erlangen.noticeVersion, "01");
assert.equal(erlangen.procedureIdentifier, "106838b8-cf08-42f6-a04e-0334edd39470");
assert.equal(erlangen.formType, "competition");
assert.equal(erlangen.noticeType, "cn-standard");
assert.equal(erlangen.publicationDate, "2026-12-15T00:00:00+01:00");
assert.equal(erlangen.legalBasis, "32014L0024");
assert.equal(erlangen.portalUrl, bemzNoticeUrl(erlangen.noticeIdentifier));
assert.equal(erlangen.title, "Innenausbau Tischler BTB und Wandbekleidung BTE 2.BA");
assert.ok(erlangen.description.includes("\n"), "multi-line description kept");
assert.equal(erlangen.buyerName, "Stadt Erlangen - Zentrale Vergabestelle");
assert.equal(erlangen.buyerCity, "Erlangen");
assert.equal(erlangen.buyerPostCode, "91052");
assert.equal(erlangen.land, "Bayern");
assert.deepEqual(erlangen.cpvCodes, ["45420000"]);
assert.equal(erlangen.estimatedValue, null);
assert.equal(erlangen.currency, null);
assert.equal(erlangen.lots.length, 1);
const erlangenLot = erlangen.lots[0];
assert.equal(erlangenLot.lotIdentifier, "LOT-0000");
assert.equal(erlangenLot.buyerName, "Stadt Erlangen - Zentrale Vergabestelle");
assert.equal(erlangenLot.procedureType, "open");
assert.equal(erlangenLot.mainNature, "works");
assert.equal(erlangenLot.placeCity, "Erlangen");
assert.equal(erlangenLot.placePostCode, "91052");
assert.equal(erlangenLot.publicOpeningDate, "2027-01-14T11:00:00+01:00");
assert.equal(erlangenLot.durationStartDate, "2027-02-25T00:00:00+01:00");
assert.equal(erlangenLot.durationEndDate, "2027-07-02T23:59:59+02:00");

const asklepios = noticesById.get("1c730bdb-252d-4ced-84dc-194ab0765e4a");
assert.ok(asklepios);
assert.equal(asklepios.noticeVersion, "01");
assert.equal(asklepios.buyerName, "Asklepios Kliniken Hamburg GmbH", "buyer role wins over reviewer");
assert.equal(asklepios.buyerCity, "Hamburg", "leading PLZ stripped from buyer city");
assert.equal(asklepios.buyerPostCode, "22307");
assert.equal(asklepios.land, "Hamburg");
assert.equal(asklepios.lots.length, 2);
assert.deepEqual(asklepios.cpvCodes, ["71250000", "71200000", "71221000", "71240000", "71300000"]);
assert.deepEqual(asklepios.lots[0].cpvCodes, ["71200000", "71221000", "71240000", "71250000"]);
assert.deepEqual(asklepios.lots[1].cpvCodes, ["71240000", "71250000", "71300000"]);
assert.equal(asklepios.lots[0].title, "Los 1 - Objektplanung Gebäude und Innenräume");
assert.equal(asklepios.lots[0].procedureType, "neg-w-call");
assert.equal(asklepios.lots[0].estimatedValue, null);

const aalen = noticesById.get("e7457026-bd4c-4454-9166-6975e66504f2");
assert.ok(aalen);
assert.equal(aalen.estimatedValue, 338402.8);
assert.equal(aalen.currency, "EUR");
assert.equal(aalen.buyerCity, "", "pure PLZ is not a city");
assert.equal(aalen.buyerPostCode, "14542");
assert.equal(aalen.land, "Brandenburg");
assert.equal(aalen.lots.length, 2);
assert.equal(aalen.lots[0].estimatedValue, 169201.4);
assert.equal(aalen.lots[0].currency, "EUR");
assert.equal(aalen.lots[1].estimatedValue, 169201.4);
assert.equal(aalen.lots[0].title, "Los 1");
assert.equal(aalen.lots[0].mainNature, "supplies");

const werder = noticesById.get("1fd36fea-66bf-465b-b68a-5bf9bccd81d6");
assert.ok(werder);
assert.equal(werder.buyerName, "Stadt Werder (Havel)");
assert.equal(werder.buyerCity, "Werder (Havel)");
assert.equal(werder.land, "Brandenburg");
assert.equal(werder.lots.length, 4);
assert.deepEqual(werder.lots.map((lot) => lot.lotIdentifier), ["LOT-0001", "LOT-0002", "LOT-0003", "LOT-0004"]);
assert.equal(werder.lots[3].title, "LOS 4 Glasflächen- und Rahmenreinigung, ggf. Sonderreinigung");
assert.deepEqual(werder.cpvCodes, ["90910000", "90911200", "90911300", "90919000"]);

// --- Field derivation from format=domain fixtures ---
const domainFields = deriveBemzNoticeFields(readJson("detail-domain.json"));
assert.equal(domainFields.title, "Innenausbau Tischler BTB und Wandbekleidung BTE 2.BA");
assert.ok(domainFields.description.startsWith("- ca. 120 m² Akustikverkleidung"));
assert.equal(domainFields.buyerName, "Stadt Erlangen - Zentrale Vergabestelle");
assert.equal(domainFields.buyerCity, "Erlangen");
assert.equal(domainFields.land, "Bayern");
assert.deepEqual(domainFields.cpvCodes, ["45420000"]);
assert.equal(domainFields.deadlineAt, new Date("2027-01-14T11:00:00+01:00").toISOString());
assert.equal(domainFields.submissionUrl, "https://www.meinauftrag.rib.de");
assert.equal(domainFields.portalUrl, "https://oeffentlichevergabe.de/ui/de/notices/6cf764f6-7e09-4fe3-8a20-9e5325390803");
assert.deepEqual(domainFields.documents, [], "procurementDocuments-Landingpages (Login-Walls) werden verworfen");
assert.equal(domainFields.value, null);
assert.equal(domainFields.currency, null);
assert.equal(domainFields.procedureType, "open");
assert.equal(domainFields.contact, "E-Mail: submissionsstelle@stadt.erlangen.de, Tel: +49 9131863131, Web: https://vergabe.bayern.de");
assert.equal(domainFields.duration, "Start: 2027-02-25, Ende: 2027-07-02");
assert.ok(domainFields.lotDescription?.includes("Akustikverkleidung"));
assert.equal((domainFields.tedPublication as Record<string, unknown> | null)?.publicationId, "869795-2026");

// --- Regression: buildOeffentlicheVergabeDetails validiert BEMZ-Rohwerte an der Grenze ---
const artifactDerived = {
  ...domainFields,
  buyerName: "##",
  contact: "Haupt-Navigations-Menü Meta-Navigation",
  description: "- Verfahren - - - Lose - Ergebnisse - Verträge - - - -",
  lotDescription: "\uFFFDffentliche Ausschreibung Ã–ffentliche Straße",
};
const artifactRow = {
  noticeIdentifier: "test-artifact",
  buyerName: "Stadt Erlangen - Zentrale Vergabestelle",
  portalUrl: domainFields.portalUrl,
};
const cleanedArtifact = buildOeffentlicheVergabeDetails(artifactRow, artifactDerived);
assert.equal(cleanedArtifact.buyer, artifactRow.buyerName, "Artefakt-Buyer muss auf den validen Zeilenwert zurückfallen");
assert.equal(cleanedArtifact.contact, null, "Navigations-Kontakt muss verworfen werden");
assert.equal(cleanedArtifact.description, null, "Separator-Zusammenfassung muss verworfen werden");
assert.equal(cleanedArtifact.lotDescription, null, "Mojibake-Losbeschreibung muss verworfen werden");
assert.equal(cleanedArtifact.portalUrl, domainFields.portalUrl);
assert.equal(cleanedArtifact.procedure, "open");

const cleanedValid = buildOeffentlicheVergabeDetails(artifactRow, {
  ...domainFields,
  description: "Die Stadt Erlangen vergibt Tischlerarbeiten für das Bürogebäude in der Fäustenleinsau.",
  lotDescription: "Akustikverkleidung und Wandbekleidung im Sitzungssaal",
});
assert.equal(cleanedValid.buyer, "Stadt Erlangen - Zentrale Vergabestelle", "Valider Buyer bleibt unverändert");
assert.equal(cleanedValid.description, "Die Stadt Erlangen vergibt Tischlerarbeiten für das Bürogebäude in der Fäustenleinsau.", "Gültige Beschreibung bleibt erhalten");
assert.equal(cleanedValid.lotDescription, "Akustikverkleidung und Wandbekleidung im Sitzungssaal", "Gültige Losbeschreibung bleibt erhalten");
assert.equal(cleanedValid.contact, domainFields.contact);
assert.equal(buildOeffentlicheVergabeDetails(artifactRow, domainFields).description, null, "Bullet-Remnant-Beschreibung bleibt konsistent zur Promotion-Semantik verworfen");

const requestFields = deriveBemzNoticeFields(readJson("detail-requests.json"));
assert.equal(requestFields.deadlineAt, new Date("2026-12-21T12:00:00+01:00").toISOString(), "two-stage deadlineReceiptRequests");
assert.equal(requestFields.buyerName, "Asklepios Kliniken Hamburg GmbH");
assert.equal(requestFields.buyerCity, "Hamburg");
assert.equal(requestFields.land, "Hamburg");
assert.deepEqual(requestFields.cpvCodes, ["71250000", "71200000", "71221000", "71240000", "71300000"]);
assert.equal(requestFields.submissionUrl, "https://www.deutsche-evergabe.de/dashboards/dashboard_off/c4100835-9ccd-4f32-8fb8-afdc31ea0a65");
assert.deepEqual(requestFields.documents, [], "Dashboard-Landingpage wird verworfen");
assert.equal(requestFields.procedureType, "neg-w-call");
assert.equal(requestFields.value, null);
assert.equal(requestFields.currency, null);

const valueFields = deriveBemzNoticeFields(readJson("detail-value.json"));
assert.equal(valueFields.title, "Beschaffung von vorgestreckten Aalen");
assert.equal(valueFields.value, 338402.8);
assert.equal(valueFields.currency, "EUR");
assert.equal(valueFields.deadlineAt, new Date("2027-01-14T12:00:00+01:00").toISOString());
assert.equal(valueFields.buyerName, "Landesfischereiverband Brandenburg/Berlin e. V. (LFVBB) Pfarrgartenweg 2 14542 Werder (Havel)");
assert.equal(valueFields.buyerCity, "");
assert.equal(valueFields.land, "Brandenburg");
assert.deepEqual(valueFields.cpvCodes, ["03311000"]);
assert.equal(valueFields.submissionUrl, "https://vergabemarktplatz.brandenburg.de/VMPSatellite/notice/CXP9YGGHGEM");
assert.deepEqual(valueFields.documents, [], "VMPSatellite-Notice-Page wird verworfen");

// --- Regression: echte Datei-URLs bleiben Dokumente, Landingpages/Portal-Chrome fliegen ---
const fileFields = deriveBemzNoticeFields({
  noticeIdentifier: "file-1",
  lots: [
    { id: "L1", procurementDocuments: [
      { url: "https://vergabe.landbw.de/NetServer/download/unterlagen.pdf" },
      { url: "https://www.evergabe.de/unterlagen/54321-Tender-1a29e045bc1" },
      { url: "https://vergabe.landbw.de/NetServer/PublicationControllerServlet?function=Detail&TWOID=54321-Tender-1a1caaeb6f2" },
      { url: "https://www.vergabe24.de/vergabeunterlagen/54321-Tender-1a18287d5ad" },
      { url: "https://www.ausschreibungen.ls.brandenburg.de/NetServer/TenderingProcedureDetails?function=_Details&TenderOID=54321-Tender-1a1f2dbef6c" },
    ] },
  ],
} as unknown as BemzNoticeDomain);
assert.deepEqual(fileFields.documents, ["https://vergabe.landbw.de/NetServer/download/unterlagen.pdf"],
  "Nur echte Datei-URLs bleiben; NetServer-Controller, Vergabeunterlagen- und Vergabe-Loginseiten fliegen");

// earliest deadline across mixed keys/lots; lot value sum fallback; plain-string title
const mixedDomain: BemzNoticeDomain = {
  noticeIdentifier: "mixed-1",
  purpose: { title: "String Title", description: [{ value: "Beschreibung", languageId: "DEU" }] },
  classification: { mainClassificationCode: { value: "12345678" } },
  lots: [
    { id: "L1", submissionTerms: { deadlineReceiptTenders: "2027-02-10T10:00:00+01:00" }, purpose: { estimatedValue: { value: 100, currencyID: "EUR" } } },
    { id: "L2", submissionTerms: { deadlineReceiptRequests: "2027-01-15T09:00:00+01:00" }, purpose: { estimatedValue: { value: 50, currencyID: "EUR" } } },
    { id: "L3", submissionTerms: { deadlineReceiptTenders: "not-a-date" } },
  ],
};
const mixedFields = deriveBemzNoticeFields(mixedDomain);
assert.equal(mixedFields.title, "String Title");
assert.equal(mixedFields.description, "Beschreibung");
assert.equal(mixedFields.deadlineAt, new Date("2027-01-15T09:00:00+01:00").toISOString());
assert.equal(mixedFields.value, 150);
assert.equal(mixedFields.currency, "EUR");
assert.deepEqual(mixedFields.cpvCodes, ["12345678"]);
assert.equal(mixedFields.portalUrl, "https://oeffentlichevergabe.de/ui/de/notices/mixed-1");

// missing fields
const emptyFields = deriveBemzNoticeFields({});
assert.deepEqual(emptyFields, {
  title: "",
  description: "",
  buyerName: "",
  buyerCity: "",
  land: null,
  cpvCodes: [],
  deadlineAt: null,
  submissionUrl: null,
  portalUrl: "",
  documents: [],
  value: null,
  currency: null,
  procedureType: null,
  tedPublication: null,
  contact: "",
  duration: null,
  lotDescription: null,
});
const partialFields = deriveBemzNoticeFields({ noticeIdentifier: "nur-titel", purpose: { title: [{ value: "Nur Titel" }] } });
assert.equal(partialFields.title, "Nur Titel");
assert.equal(partialFields.deadlineAt, null);
assert.equal(partialFields.submissionUrl, null);
assert.equal(partialFields.land, null);

// --- Title normalization and daily-job day planning ---
assert.equal(normalizeBemzTitle("Innenausbau Tischler BTB & Wandbekleidung BTE 2.BA"), "innenausbau tischler btb wandbekleidung bte 2 ba");
assert.equal(normalizeBemzTitle("Sanierung Straße – Köln"), "sanierung strasse koeln");
assert.equal(normalizeBemzTitle("   "), "");

assert.equal(berlinDateString(new Date("2026-12-15T23:30:00Z")), "2026-12-16");
assert.equal(addBemzDays("2026-12-31", 1), "2027-01-01");
assert.equal(addBemzDays("2026-03-01", -1), "2026-02-28");
assert.deepEqual(planBemzMissingDays("2026-12-13", { now: new Date("2026-12-16T10:00:00Z") }), ["2026-12-14", "2026-12-15"]);
assert.deepEqual(planBemzMissingDays("2026-12-15", { now: new Date("2026-12-16T10:00:00Z") }), []);
assert.deepEqual(planBemzMissingDays("2026-12-20", { now: new Date("2026-12-16T10:00:00Z") }), []);
const initialDays = planBemzMissingDays(null, { now: new Date("2026-12-16T10:00:00Z") });
assert.equal(initialDays.length, 14);
assert.equal(initialDays[0], "2026-12-02");
assert.equal(initialDays[13], "2026-12-15");
const cappedDays = planBemzMissingDays("2026-11-25", { now: new Date("2026-12-16T10:00:00Z") });
assert.equal(cappedDays.length, 14);
assert.equal(cappedDays[0], "2026-11-26");
assert.equal(cappedDays[13], "2026-12-09");
assert.deepEqual(
  planBemzMissingDays("2026-12-14", { now: new Date("2026-12-15T22:30:00Z") }),
  [],
  "before Berlin midnight yesterday is 2026-12-14",
);
assert.deepEqual(
  planBemzMissingDays("2026-12-14", { now: new Date("2026-12-15T23:30:00Z") }),
  ["2026-12-15"],
  "after Berlin midnight yesterday is 2026-12-15",
);
assert.deepEqual(
  planBemzMissingDays("2022-11-30", { now: new Date("2022-12-06T10:00:00Z") }),
  ["2022-12-01", "2022-12-02", "2022-12-03", "2022-12-04", "2022-12-05"],
  "clamped to 2022-12-01",
);
assert.deepEqual(planBemzMissingDays("2026-12-10", { now: new Date("2026-12-16T10:00:00Z"), maxDays: 3 }), [
  "2026-12-11",
  "2026-12-12",
  "2026-12-13",
]);

// --- fetchBemzDayExport: HTTP 400 -> available false, other errors throw, zip path ---
const installFetchMock = (mock: (input: string | URL, init?: RequestInit) => Promise<Response>): {
  calls: () => string[];
  restore: () => void;
} => {
  const original = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    calls.push(String(input));
    return mock(input, init);
  }) as typeof fetch;
  return {
    calls: () => calls,
    restore: () => {
      globalThis.fetch = original;
    },
  };
};

const main = async () => {
  const unavailableMock = installFetchMock(async () => new Response(
    "The specified pubDay exceeds the allowed range. It must lie in the past.",
    { status: 400, headers: { "Content-Type": "text/plain" } },
  ));
  try {
    const unavailable = await fetchBemzDayExport("2026-12-16");
    assert.deepEqual(unavailable, {
      available: false,
      pubDay: "2026-12-16",
      reason: "The specified pubDay exceeds the allowed range. It must lie in the past.",
    });
    assert.ok(unavailableMock.calls()[0].includes("pubDay=2026-12-16"));
    assert.ok(unavailableMock.calls()[0].includes("format=csv.zip"));
  } finally {
    unavailableMock.restore();
  }

  const availableMock = installFetchMock(async () => new Response(new Uint8Array(zipBuffer), { status: 200 }));
  try {
    const available = await fetchBemzDayExport("2026-12-15");
    assert.equal(available.available, true);
    if (available.available) {
      assert.equal(available.pubDay, "2026-12-15");
      assert.equal(available.notices.length, 4);
      assert.equal(available.skippedNonCompetition, 2);
    }
  } finally {
    availableMock.restore();
  }

  const errorMock = installFetchMock(async () => new Response("kaputt", { status: 500 }));
  try {
    await assert.rejects(() => fetchBemzDayExport("2026-12-15"), /HTTP 500/);
  } finally {
    errorMock.restore();
  }

  await assert.rejects(() => fetchBemzDayExport("15.12.2026"), /Ungueltiger BEMZ-pubDay/);
  assert.equal(BEMZ_DETAIL_DELAY_MS, 300);
  console.log("test-bemz-notices: alle Pruefungen bestanden");
};

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
