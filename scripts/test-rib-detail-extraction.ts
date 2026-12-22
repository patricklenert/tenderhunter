import {
  extractDetailFromMarkdown,
  extractPublicPortalFacts,
  isGenericPublicDetailTitle,
} from "@/lib/public-tender-scraper";

// Regressions-Schutz für RIB Tender (meinauftrag.rib.de) Detailseiten: Das
// Portal labelt den Bekanntmachungsblock auf Englisch ("Contracting
// Authority", "Tender Procedures"), die Werte bleiben deutsch. Der
// Browser-Text kommt geflattet (useBodyText) oder mit Zeilen — beides muss
// client/procedure liefern, damit Bekanntmachungen ohne CPV-Codes
// deterministisch grounded bleiben (sonst stranden sie ohne raw_text).

const FLAT_RIB_NOTICE = [
  "Information Publications Registration Login Search term(s) Show more search options back to hit list",
  "V-26-130 Bauoberleitung, Bauüberwachung und Besondere Leistungen",
  "ApplyRecommend Action: V-26-130 Ersatzneubau Schönhauser Allee Brücke",
  "Dates and deadlines Period Application deadline Feb 3, 2027, 10:00 AM 42 days to go",
  "Expiration time Feb 3, 2027, 10:00 AM 42 days to go Award period",
  "Contracting Authority Senatsverwaltung für Mobilität, Verkehr, Klimaschutz und Umwelt",
  "Brunnenstr. 110d - 111 13355 Berlin submissionsstelle.tiefbau@senmvku.berlin.de",
  "Execution place 13351 Berlin Awarded Tender Procedures",
  "Verhandlungsverfahren mit Teilnahmewettbewerb Subdivision into lots No Side-offers allowed No",
  "CPV Codes Information on ongoing tenders If you would like to receive information on ongoing procurement procedures electronically, please register here. Register now",
].join(" ");

const RIB_NOTICE_WITH_LINES = FLAT_RIB_NOTICE.replace(/(?:^|(?<=[a-z0-9.,)])) (?=[A-ZÄÖÜ][a-zäöüß]+ (?:and|Authority|Procedures)|Brunnenstr\.)/g, "\n");

const RIB_NOTICE_WITH_CPV = FLAT_RIB_NOTICE.replace(
  "CPV Codes Information on ongoing tenders",
  "CPV Codes 45112000-5 Excavating and earthmoving work Information on ongoing tenders",
);

const RIB_URL = "https://meinauftrag.rib.de/public/DetailsByPlatformIdAndTenderId/platformId/2/tenderId/211947";

const run = async (): Promise<void> => {
  // 1. Geflattete Seite: client + procedure ohne CPV-Codes (der Bruch, der
  //    ab 2026-12-14 neue Berlin-Tender contentless hinterließ).
  const flatFacts = extractPublicPortalFacts(FLAT_RIB_NOTICE);
  if (flatFacts.client !== "Senatsverwaltung für Mobilität, Verkehr, Klimaschutz und Umwelt") {
    throw new Error(`Englische RIB-Client-Extraktion fehlgeschlagen: ${JSON.stringify(flatFacts)}`);
  }
  if (flatFacts.procedure !== "Verhandlungsverfahren mit Teilnahmewettbewerb") {
    throw new Error(`Englische RIB-Procedure-Extraktion fehlgeschlagen: ${JSON.stringify(flatFacts)}`);
  }

  const flatExtracted = await extractDetailFromMarkdown(FLAT_RIB_NOTICE, RIB_URL, "berlin-html", true);
  if (!flatExtracted) {
    throw new Error("RIB-Seite ohne CPV-Codes wurde nicht grounded — Tender strandet ohne raw_text.");
  }
  if (flatExtracted.client !== "Senatsverwaltung für Mobilität, Verkehr, Klimaschutz und Umwelt") {
    throw new Error(`Extrahierte Client falsch: ${flatExtracted.client}`);
  }
  if (flatExtracted.procedure !== "Verhandlungsverfahren mit Teilnahmewettbewerb") {
    throw new Error(`Extrahierte Procedure falsch: ${flatExtracted.procedure}`);
  }

  // 2. Seite mit Zeilenstruktur (nicht geflattet) bleibt vollständig extrahierbar.
  const lineFacts = extractPublicPortalFacts(RIB_NOTICE_WITH_LINES);
  if (lineFacts.client !== "Senatsverwaltung für Mobilität, Verkehr, Klimaschutz und Umwelt") {
    throw new Error(`Zeilenbasierte Client-Extraktion fehlgeschlagen: ${JSON.stringify(lineFacts)}`);
  }
  if (lineFacts.procedure !== "Verhandlungsverfahren mit Teilnahmewettbewerb") {
    throw new Error(`Zeilenbasierte Procedure-Extraktion fehlgeschlagen: ${JSON.stringify(lineFacts)}`);
  }

  // 3. Regression: Seite mit CPV-Codes bleibt grounded (vorheriger Erfolgsweg).
  const cpvExtracted = await extractDetailFromMarkdown(RIB_NOTICE_WITH_CPV, RIB_URL, "berlin-html", true);
  if (!cpvExtracted) {
    throw new Error("RIB-Seite mit CPV-Codes verlor ihr Grounding.");
  }
  if (!cpvExtracted.cpvCodes?.includes("45112000-5")) {
    throw new Error(`CPV-Codes gingen verloren: ${JSON.stringify(cpvExtracted.cpvCodes)}`);
  }

  // 4. Chrome-Titel werden erkannt (berlin-html-Merge behält dann den
  //    Listing-Kartentitel) und echte Titel durchgelassen.
  if (!isGenericPublicDetailTitle("Information")) {
    throw new Error("Chrome-Label 'Information' wurde nicht als generisch erkannt.");
  }
  if (!isGenericPublicDetailTitle(
    "Information Publications Registration Login Search term(s) Show more search options back to hit list V-26-130 Bauoberleitung, Bauüberwachung und Besondere Leistungen",
  )) {
    throw new Error("Chrome-Lauf-Titel wurde nicht als generisch erkannt.");
  }
  if (isGenericPublicDetailTitle("Bauoberleitung, Bauüberwachung und Besondere Leistungen")) {
    throw new Error("Echter Ausschreibungstitel wurde fälschlich als Chrome-Titel verworfen.");
  }
  if (!isGenericPublicDetailTitle("")) {
    throw new Error("Leerer Titel muss als generisch gelten.");
  }
};

run()
  .then(() => console.log("RIB detail extraction tests passed."))
  .catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
