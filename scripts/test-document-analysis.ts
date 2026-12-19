import assert from "node:assert/strict";
import { buildDocumentAnalysis, documentAnalysisFieldLabel, withEvidenceValues } from "../lib/document-analysis";

const populatedVhbNotice = "[Seite 1]\nVHB-VOL NRW VOL 3a 01/2015 Vergabebekanntmachung Öffentliche Ausschreibung Bekanntmachung Aktenzeichen: Vergabe-Nr.: 1088_044-FL Bezeichnung des Verfahrens: Erneuerung der Fahrleitungsmaste an der Hafenstraße in Krefeld 1. Art der Vergabe 2. Bezeichnung der zur Angebotsabgabe auffordernden Stelle Bezeichnung SWK MOBIL GmbH Postanschrift Telefon-Nummer Telefax-Nummer E-Mail-Adresse\n[Seite 2]\nAblauf der Angebotsfrist 18.11.2099 14:00 Uhr. Art der Leistung: Rodungsarbeiten Umfang der Leistung: Freimachen des Baufeldes ca. 3.000 m2.";
const populatedNoticeAnalysis = buildDocumentAnalysis([{
  id: 900,
  role: "bekanntmachung",
  parseStatus: "parsed",
  downloadStatus: "downloaded",
  errorMessage: null,
  extractedText: populatedVhbNotice,
  pageCount: 2,
  roleConfidence: 0.9,
}]);
assert.equal(populatedNoticeAnalysis.coverage.parsed, 1, "a populated VHB notice must count as parsed internally");
assert.ok(populatedNoticeAnalysis.evidence.some((item) => item.field === "deadline"), "a populated VHB notice must provide deadline evidence");
assert.ok(populatedNoticeAnalysis.evidence.some((item) => item.field === "scope"), "a populated VHB notice must provide scope evidence");

const placeholderScopeAnalysis = buildDocumentAnalysis([{
  id: 902,
  role: "bekanntmachung",
  parseStatus: "parsed",
  downloadStatus: "downloaded",
  errorMessage: null,
  extractedText: "[Seite 1] VHB-VOL NRW VOL 3a 01/2015 Vergabebekanntmachung Öffentliche Ausschreibung Bekanntmachung Aktenzeichen: Vergabe-Nr.: 1088_044-FL Bezeichnung des Verfahrens: Erneuerung der Fahrleitungsmaste an der Hafenstraße in Krefeld 1. Art der Vergabe 6. Art und Umfang der Leistung sowie Ort der Leistungserbringung Siehe Vergabeunterlagen. 12. Ablauf der Angebotsfrist 02.11.2026 10:00 Uhr",
  pageCount: 1,
  roleConfidence: 0.9,
}]);
assert.equal(placeholderScopeAnalysis.coverage.parsed, 1, "a populated notice with a scope pointer must remain usable");
assert.ok(!placeholderScopeAnalysis.evidence.some((item) => item.field === "scope"), "a pointer to separate tender documents must not be emitted as scope evidence");

const blankFormAnalysis = buildDocumentAnalysis([{
  id: 901,
  role: "bekanntmachung",
  parseStatus: "parsed",
  downloadStatus: "downloaded",
  errorMessage: null,
  extractedText: "VHB-Bund-Ausgabe 2019 Eigenerklärung zur Eignung und rechtsverbindliche Unterschrift",
  pageCount: 1,
  roleConfidence: 0.9,
}]);
assert.equal(blankFormAnalysis.coverage.parsed, 0, "a blank VHB form must remain unusable");

const analysis = buildDocumentAnalysis([
  {
    id: 1,
    role: "bekanntmachung",
    parseStatus: "parsed",
    downloadStatus: "downloaded",
    errorMessage: null,
    extractedText: "[Seite 2]\nAbgabefrist: 15.08.2026",
    pageCount: 2,
    roleConfidence: 0.85,
  },
  {
    id: 2,
    role: "leistungsbeschreibung",
    parseStatus: "parsed",
    downloadStatus: "downloaded",
    errorMessage: null,
    extractedText: "[Seite 1]\nLeistungsbeschreibung: Dachdeckungsarbeiten am Hauptgebäude",
    pageCount: 1,
    roleConfidence: 0.85,
  },
  {
    id: 4,
    role: "bekanntmachung",
    roles: ["bekanntmachung", "leistungsbeschreibung"],
    roleHints: [
      {
        role: "bekanntmachung",
        confidence: 0.9,
        source: "linktext",
        evidence: [{ source: "linktext", match: "bekanntmachung" }],
      },
      {
        role: "leistungsbeschreibung",
        confidence: 0.9,
        source: "linktext",
        evidence: [{ source: "linktext", match: "leistungsbeschreibung" }],
      },
    ],
    parseStatus: "parsed",
    downloadStatus: "downloaded",
    errorMessage: null,
    extractedText: "Bekanntmachung und Leistungsbeschreibung: Abgabefrist und Leistungsumfang.",
    pageCount: 1,
    roleConfidence: 0.9,
  },
]);

assert.equal(analysis.coverageStatus, "complete");
assert.equal(analysis.coverage.parsed, 3);
assert.deepEqual(analysis.coverage.missingRoles, []);
assert.deepEqual(analysis.coverage.byRole.bekanntmachung, { total: 2, parsed: 2 });
assert.deepEqual(analysis.coverage.byRole.leistungsbeschreibung, { total: 2, parsed: 2 });
assert.equal(analysis.evidence.length, 2);
assert.equal(analysis.evidence[0].page, 2);
assert.equal(analysis.evidence[0].documentId, 1);
assert.equal(documentAnalysisFieldLabel("scope"), "Leistungsumfang");

const boundaryAnalysis = buildDocumentAnalysis([
  {
    id: 6,
    role: "leistungsbeschreibung",
    parseStatus: "parsed",
    downloadStatus: "downloaded",
    errorMessage: null,
    extractedText: "XXXXXXXXXX elektronische Abgabe (Qualifizierte elektr. Signatur) Ausschreibungs-ID CXP4Y9PMU06 Auftragsgegenstand 71000000-8 Dienstleistungen von Architektur-, Konstruktions- und Ingenieurbüros und Prüfstellen",
    pageCount: 1,
    roleConfidence: 0.85,
  },
]);
const scopeEvidence = boundaryAnalysis.evidence.find((evidence) => evidence.field === "scope");
assert.ok(scopeEvidence);
assert.match(scopeEvidence.quote, /elektronische Abgabe/);
assert.doesNotMatch(scopeEvidence.quote, /^tronische Abgabe/);

const serviceBundOfferSubmissionTemplateFragment = "Zugelassene Angebotsabgabe elektronisch in Textform mit fortgeschrittener/m Signatur/Siegel. mit qualifizierter/m Signatur/Siegel. schriftlich; Maßnahmen zum Schutz vertraulicher Informationen: Abgabe Verschwiegenheitserklärung";
const mixedTemplateAnalysis = buildDocumentAnalysis([{
  id: 8,
  role: "bekanntmachung",
  roles: ["bekanntmachung", "leistungsbeschreibung"],
  parseStatus: "parsed",
  downloadStatus: "downloaded",
  errorMessage: null,
  extractedText: `[Seite 1]\nAnforderungen: ${serviceBundOfferSubmissionTemplateFragment}\n[Seite 2]\nAbgabefrist: 14.08.2027\nLeistungsbeschreibung: Lieferung von Schulungsmaterial an Schulen.\nMindestanforderung: Mindestens drei vergleichbare Referenzen sind mit dem Angebot vorzulegen.`,
  pageCount: 2,
  roleConfidence: 0.9,
}]);
assert.equal(mixedTemplateAnalysis.coverage.parsed, 1, "a PDF with the form fragment and tender facts remains usable");
assert.ok(mixedTemplateAnalysis.evidence.some((evidence) => evidence.field === "deadline" && /14\.08\.2027/.test(evidence.quote)));
assert.ok(mixedTemplateAnalysis.evidence.some((evidence) => evidence.field === "scope" && evidence.page === 2));
assert.ok(mixedTemplateAnalysis.evidence.some((evidence) => evidence.field === "requirements" && evidence.page === 2));
assert.ok(mixedTemplateAnalysis.evidence.every((evidence) => !evidence.quote.includes(serviceBundOfferSubmissionTemplateFragment)));
assert.ok(mixedTemplateAnalysis.evidence.every((evidence) => !/fortgeschrittener\/m|qualifizierter\/m|Abgabe Verschwiegenheitserklärung/iu.test(evidence.quote)));

const enriched = withEvidenceValues(analysis, { deadline: "15.08.2026" });
assert.equal(enriched.evidence.find((evidence) => evidence.field === "deadline")?.value, "15.08.2026");

// Unbrauchbare Fallback-Werte (Markdown-Reste, Portalnavigation) dürfen nicht
// als scheinbar gültige Anzeige gespeichert werden.
const enrichedGarbage = withEvidenceValues(analysis, {
  scope: "##",
  deadline: "- Verfahren - - - Lose - Ergebnisse - Verträge - - - -",
});
assert.equal(enrichedGarbage.evidence.find((evidence) => evidence.field === "scope")?.value, null);
assert.equal(enrichedGarbage.evidence.find((evidence) => evidence.field === "deadline")?.value, null);
// Null/undefiniert lässt den vorhandenen Wert unverändert (bestehendes Verhalten).
const enrichedValidScope = withEvidenceValues(analysis, { scope: "Rodungsarbeiten Umfang ca. 3.000 m2" });
assert.equal(enrichedValidScope.evidence.find((evidence) => evidence.field === "scope")?.value, "Rodungsarbeiten Umfang ca. 3.000 m2");
const enrichedNullKeepsExisting = withEvidenceValues(enrichedValidScope, { scope: null });
assert.equal(enrichedNullKeepsExisting.evidence.find((evidence) => evidence.field === "scope")?.value, "Rodungsarbeiten Umfang ca. 3.000 m2");

// Belegzitate: Portalnavigation / Login-Wall darf nicht als „Beleg" erscheinen.
const wallQuoteAnalysis = buildDocumentAnalysis([{
  id: 11,
  role: "bekanntmachung",
  parseStatus: "parsed",
  downloadStatus: "downloaded",
  errorMessage: null,
  extractedText: "Registrieren Sie sich, um die vollständige Leistungsbeschreibung einzusehen. Melden Sie sich an, um Zugriff auf die Vergabeunterlagen zu erhalten. Art der Leistung: Melden Sie sich bitte an, damit Sie Zugriff auf die Ausschreibungsdetails erhalten. Bitte melden Sie sich an, um das Vergabeverfahren zu starten. Anmeldung erforderlich, um die Ausschreibungsunterlagen anzusehen.",
  pageCount: 1,
  roleConfidence: 0.9,
}]);
assert.ok(!wallQuoteAnalysis.evidence.some((evidence) => /zugriff auf die vergabeunterlagen/iu.test(evidence.quote)),
  "ein Belegzitat aus einer Login-/Teilnahme-Wand darf nicht erscheinen");

const partial = buildDocumentAnalysis([
  {
    id: 3,
    role: "bekanntmachung",
    parseStatus: "failed",
    downloadStatus: "failed",
    errorMessage: "Teilnahme erforderlich",
    extractedText: null,
    pageCount: null,
    roleConfidence: 0.85,
  },
]);
assert.equal(partial.coverageStatus, "blocked");
assert.ok(partial.coverage.missingRoles.includes("leistungsbeschreibung"));

const hintedOnly = buildDocumentAnalysis([
  {
    id: 5,
    role: null,
    roleHints: [{
      role: "leistungsbeschreibung",
      confidence: 0.8,
      source: "content",
      evidence: [{ source: "content", match: "leistungsbeschreibung" }],
    }],
    parseStatus: "parsed",
    downloadStatus: "downloaded",
    errorMessage: null,
    extractedText: "Leistungsbeschreibung mit ausreichendem Textinhalt.",
    pageCount: 1,
    roleConfidence: null,
  },
]);
assert.equal(hintedOnly.coverage.byRole.leistungsbeschreibung?.parsed, 1);
assert.ok(hintedOnly.coverage.missingRoles.includes("bekanntmachung"));

const htmlOnly = buildDocumentAnalysis([
  {
    id: 7,
    role: "bekanntmachung",
    parseStatus: "parsed",
    downloadStatus: "downloaded",
    errorMessage: null,
    extractedText: "Portal-Login statt Ausschreibungsdokument mit ausreichendem Text.",
    pageCount: 1,
    roleConfidence: 0.85,
    contentType: "text/html; charset=utf-8",
  },
]);
assert.equal(htmlOnly.coverage.discovered, 0);
assert.equal(htmlOnly.evidence.length, 0);

console.log("Document analysis tests passed.");
