import {
  buildPublicAccessLimitedDescription,
  buildPublicAccessLimitedDescriptionMarkdown,
  cleanTenderTitle,
  decodePublicResponseBytes,
  cleanPublicDescription,
  extractPublicPortalFacts,
  getPublicAccessLimitedFallback,
  isPublicNavigationSummary,
  isRawPortalDescription,
  pickPublicDescription,
  readPublicResponseText,
} from "@/lib/public-tender-scraper";
import { buildTenderDescriptionMarkdown } from "@/lib/tender-description";
import {
  hasPositivePublicAccessEvidence,
  repairPublicDescriptionFields,
  selectPublicDescriptionMarkdown,
  shouldSyncPublicDescriptionBackfillMeili,
} from "@/lib/public-description-backfill";
import {
  isCanonicalPublicDescriptionMarkdown,
  hasCanonicalPublicDescriptionSection,
  isPdfFormBoilerplate,
  isPdfFormBoilerplateFragment,
  isPopulatedTenderNotice,
  mergePublicTextListWithFallback,
  normalizePublicDisplayCandidate,
  normalizePublicDisplayCandidateForMarkdownEscaping,
  normalizePublicTextList,
  normalizePublicProcedureCandidate,
  isPublicNavigationSummary as isSharedPublicNavigationSummary,
  pickValidatedPublicClient,
  pickValidatedPublicCandidate,
  pickValidatedPublicSummaryForTender,
  pickValidatedPublicSummaryForTitle,
  pickSourceBackedPublicCandidate,
  pickValidatedPublicLocation,
  pickValidatedPublicLocationForTender,
  pickValidatedPublicProcedure,
  projectPublicDisplayFields,
  projectPublicTenderRecord,
  stripPublicPortalChromeHeader,
  groundPublicTenderFields,
  isSourceBackedPublicValue,
} from "@/lib/public-content-quality";
import { pickPublicTenderDescription, readPublicTenderMeta } from "@/lib/tender-meta";
import { resolvePublicTenderDisplayFacts } from "@/lib/public-tender-display-facts";
import { normalizeStructured } from "@/lib/structurer";

const rawPortalText = "(Bekanntmachung Öffentliche Ausschreibung) a)Öffentlicher Auftraggeber (Vergabestelle) NameGrün und Gruga StraßeLührmannstraße 82 Telefon0201 Fax0201";
const cleanText = "Die Stadt beauftragt die Ausführung von Wegebauarbeiten im öffentlichen Raum.";
const subcontractorCheckboxFormFragment = "☐ Ich/wir beabsichtige(n), Teile des Auftrags an Nachunternehmer zu vergeben: Angabe der übernommenen Auftragsteile/des Leistungsbereiches";
const legitimateSubcontractorProse = "Die Vergabestelle gestattet die Vergabe von Teilleistungen an Nachunternehmer; die Verantwortung verbleibt beim Auftragnehmer.";
const serviceBundPdfTemplateFragment = "Auftragsbekanntmachung © Ausgabe 03/2020 Seite 2 von 2 Vergabeunterlagen werden elektronisch zur Verfügung gestellt. Maßnahmen zum Schutz vertraulicher Informationen";
const serviceBundOfferSubmissionTemplateFragment = "Zugelassene Angebotsabgabe elektronisch in Textform mit fortgeschrittener/m Signatur/Siegel. mit qualifizierter/m Signatur/Siegel. schriftlich; Maßnahmen zum Schutz vertraulicher Informationen: Abgabe Verschwiegenheitserklärung";
const serviceBundOfferSubmissionOptionFragment = "Zugelassene Angebotsabgabe elektronisch in Textform mit fortgeschrittener/m Signatur/Siegel.";
const participationWallText =
  "Um Zugriff auf dieses Modul zu erhalten müssen Sie am Vergabeverfahren teilnehmen. Bestätigen Sie die Teilnahme am Verfahren um folgende Vorteile nutzen zu können. Vergabeart: Offenes Verfahren. Abgabefrist 03.08.2026.";
const legitTeilnahmeText =
  "Offenes Verfahren. Die Teilnahmeunterlagen können heruntergeladen werden. Teilnahmefrist: 30.06.2026.";
const bundNavigation = [
  "SERVICE.BUND.DE - Aktuelle Ausschreibungen",
  "Haupt-Navigations-Menü",
  "Meta-Navigation",
  "Andere Ausschreibungen im Bereich",
].join("\n");
const bundFactsText = [
  "Vergabestelle: Stadt Coburg",
  "Vergabeart",
  "Öffentliche Ausschreibung",
  "Angebotsfrist",
  "14.08.2026 10:00",
  "Erfüllungsort",
  "96274 Itzgrund Bayern",
  "Karte anschauen",
].join("\n");

if (!isRawPortalDescription(rawPortalText)) {
  throw new Error("Roher Portaltext wurde nicht erkannt");
}
if (!isRawPortalDescription(participationWallText)) {
  throw new Error("Teilnahme-Wand-Text wurde nicht erkannt");
}
if (isRawPortalDescription(legitTeilnahmeText)) {
  throw new Error("Legitime Beschreibung mit Teilnahme-Bezug wurde fälschlich verworfen");
}
if (cleanPublicDescription(rawPortalText) !== "") {
  throw new Error("Roher Portaltext wurde nicht verworfen");
}
if (cleanPublicDescription(participationWallText) !== "") {
  throw new Error("Teilnahme-Wand-Text wurde nicht verworfen");
}
if (cleanPublicDescription(cleanText) !== cleanText) {
  throw new Error("Saubere Beschreibung wurde verändert");
}
if (!hasPositivePublicAccessEvidence(false, participationWallText)
  || hasPositivePublicAccessEvidence(false, bundNavigation)
  || !hasPositivePublicAccessEvidence(true, "")) {
  throw new Error("Öffentliche Zugangszusammenfassung erfordert positive Zugangsevidenz");
}
const accessFallback = getPublicAccessLimitedFallback({
  title: "Sanierung der Turnhalle in Mainz",
  factsText: bundFactsText,
  evidenceText: participationWallText,
});
if (!accessFallback?.description.includes("Stadt Coburg")
  || !isCanonicalPublicDescriptionMarkdown(accessFallback.descriptionMarkdown)
  || getPublicAccessLimitedFallback({ title: "Sanierung in Mainz", evidenceText: bundNavigation }) !== null) {
  throw new Error("Neutraler Access-Fallback nutzt keine geprüften Fakten oder feuert auf Navigation");
}
if (!isPublicNavigationSummary(bundNavigation) || cleanPublicDescription(bundNavigation) !== "") {
  throw new Error("Service-Bund-Navigation wurde nicht als Zusammenfassung verworfen");
}
if (pickPublicDescription(rawPortalText, cleanText) !== cleanText) {
  throw new Error("Fallback-Auswahl verwendet nicht die erste brauchbare Beschreibung");
}
const portalSupportWall = [
  "Registrierung oder Anmeldung erforderlich;",
  "Sofern größere Datenmengen verwendet werden sollen muss sich der Benutzer innerhalb der Servicezeiten an den Support der Betreiberin wenden.",
  "Ein Anspruch auf die Verwendung größere Datenmengen besteht jedoch nicht.",
].join(" ");
for (const invalid of ["## Kurzinfo", "##Kurzinfo", "##Bekanntmachung", "## location", "## Bekanntmachung", "#", "\\#\\# Foo", "Foo \\#\\# Bar", "\\#\\#", "... Dienstleistungen ## CPV-Codes ...", "[ROLLEN: bekanntmachung] [ROLLE: bekanntmachung] [DOKUMENT-ID: 51568]", "Formular — Auftragsbekanntmachung ...", "-", "--", "---", "- Verfahren - - - Lose - Ergebnisse - Verträge - - - -", "SERVICE.BUND.DE - Aktuelle Ausschreibungen", "Haupt-Navigations-Menü", "Meta-Navigation", "Andere Ausschreibungen im Bereich", "Verfahren Lose Ergebnisse Verträge", "Verfahren | Lose | Ergebnisse", "�ffentliche Ausschreibung", "�ffentliche Ausschreibung Ã–ffentliche Straße", "HüpstedtVergabeartBeschränkte AusschreibungAngebotsfrist03.08.2026", "<p>Portaltext</p>", "Die angegebene URL (https://example.test) gibt einen 404-Fehler zurück. Es liegen keine Ausschreibungsdaten vor.", "{{description}}", "Anmelden", "Alle Ausschreibungen", "Login", "Log in", "Sign in", "Anmeldung", "Registrieren", "Registrierung", "Formblatt 1", "Anmelden erforderlich, um Zugriff zu erhalten", "Bitte melden Sie sich an, um die vollständigen Vergabeunterlagen einzusehen.", "Sie müssen sich anmelden, um die vollständigen Ausschreibungsunterlagen herunterzuladen.", "Eine Teilnahme ist erforderlich, um die Vergabeunterlagen einzusehen.", portalSupportWall, "Fliesenarbeiten Epoxidharzbeschichtung (GTL", "Ort", "Ort:", "Ort: ", "Standort:", "Stadt", "Land", "Region", "Adresse", "PLZ", "Lieferort:", "Ausführungszeitraum:", "Ausführungszeit:"]) {
  if (normalizePublicDisplayCandidate(invalid) !== null) {
    throw new Error(`Ungültiger öffentlicher Kandidat wurde akzeptiert: ${invalid}`);
  }
}
// Escaped heading remnants (`\#\# …`) render as literal `#` headings in the
// markdown renderer, so they must fail the validator and the canonical gate.
const escapedHeadingMarkdown = "- **Zusammenfassung:** Foo \\#\\# Bar";
if (isCanonicalPublicDescriptionMarkdown(escapedHeadingMarkdown)) {
  throw new Error("Escaped-Heading-Rest in kanonischem Markdown wird nicht verworfen");
}
const escapedHeadingSummaryMarkdown = buildTenderDescriptionMarkdown({
  summary: "Foo ## Bar",
  requirements: ["Lieferung und Montage von Innentüren"],
});
if (/Foo ## Bar|\\\#\\\#/.test(escapedHeadingSummaryMarkdown)
  || /(^|\n)- \*\*Zusammenfassung:\*\*/.test(escapedHeadingSummaryMarkdown)) {
  throw new Error("Beschreibungsmarkdown übernimmt Heading-Reste aus der Zusammenfassung");
}
if (normalizePublicDisplayCandidate("Auftrag \\#12 mit Los \\#3") !== "Auftrag \\#12 mit Los \\#3") {
  throw new Error("Legitime #-Zeichen in dynamischen Fakten wurden zu aggressiv verworfen");
}
const accessOnlyDescriptionCandidates = [
  "Bitte melden Sie sich an, um an diesem Verfahren teilzunehmen.",
  "Teilnahme nur nach vorheriger Anmeldung im Vergabeportal.",
  "Teilnahme am Vergabeverfahren erforderlich.",
  "Teilnahme am Vergabeverfahren erforderlich. Bitte melden Sie sich an, um die Vergabeunterlagen einzusehen.",
  "Bitte reichen Sie Ihr Angebot über das Portal ein. Registrieren Sie sich hierzu und melden Sie sich an.",
];
for (const invalid of accessOnlyDescriptionCandidates) {
  if (normalizePublicDisplayCandidate(invalid) !== null
    || pickValidatedPublicCandidate(invalid, cleanText) !== cleanText) {
    throw new Error(`Zugangs-/Anmeldehinweis blockiert den gültigen Beschreibungs-Fallback nicht: ${invalid}`);
  }
}
const signatureOnlyFormFragment = "Mit freundlichen Grüßen / Ort und Datum / Rechtsverbindliche Unterschrift";
if (!isPdfFormBoilerplateFragment(signatureOnlyFormFragment)
  || normalizePublicDisplayCandidate(signatureOnlyFormFragment) !== null
  || pickValidatedPublicCandidate(signatureOnlyFormFragment, cleanText) !== cleanText
  || normalizePublicDisplayCandidate("Das Angebot muss unterschrieben werden; eine rechtsverbindliche Unterschrift ist erforderlich.")
    !== "Das Angebot muss unterschrieben werden; eine rechtsverbindliche Unterschrift ist erforderlich.") {
  throw new Error("Signaturformular-Boilerplate muss isoliert verworfen werden, ohne gültige Angebotsanforderungen zu verwerfen");
}
const markdownHeadingDescription = "## Bekanntmachung\nDie Stadt sucht ein Unternehmen für die Gebäudereinigung.";
if (normalizePublicDisplayCandidate(markdownHeadingDescription)
    !== "Die Stadt sucht ein Unternehmen für die Gebäudereinigung."
  || pickValidatedPublicCandidate("## Bekanntmachung", markdownHeadingDescription)
    !== "Die Stadt sucht ein Unternehmen für die Gebäudereinigung."
  || ["##", "#", "-", "--"].some((artifact) => normalizePublicDisplayCandidate(artifact) !== null)) {
  throw new Error("Markdown-Überschriften müssen entfernt werden, ohne gültige Prosa oder Artefaktfilter zu verlieren");
}
const encodedHtmlEntityDescription = "Reinigung &ouml;ffentlicher Geb&auml;ude und Anlagen.";
if (normalizePublicDisplayCandidate(encodedHtmlEntityDescription)
  !== "Reinigung öffentlicher Gebäude und Anlagen.") {
  throw new Error("HTML-Entities in gültigen deutschen Beschreibungen wurden nicht dekodiert");
}
const mixedHtmlPdfArtifact = "<html><body>Haupt-Navigations-Menü</body></html> Auftragsbekanntmachung — Formular: Ort und Datum / Rechtsverbindliche Unterschrift";
if (normalizePublicDisplayCandidate(mixedHtmlPdfArtifact) !== null
  || pickValidatedPublicCandidate(mixedHtmlPdfArtifact, cleanText) !== cleanText) {
  throw new Error("Vermischte HTML-/PDF-Artefakte wurden nicht verworfen oder blockieren den gültigen Fallback");
}
const validTenderRequirements = "Die Teilnahme am Vergabeverfahren setzt drei vergleichbare Referenzen voraus; das Angebot ist über das Portal einzureichen. Formblatt 1 ist beizulegen.";
if (normalizePublicDisplayCandidate(validTenderRequirements) !== validTenderRequirements) {
  throw new Error("Gültige Teilnahme-, Angebots- und Formularanforderungen wurden als Zugangswand verworfen");
}
if (JSON.stringify(normalizePublicTextList([portalSupportWall, "Der Auftragnehmer muss die Baustelle absichern."]))
  !== JSON.stringify(["Der Auftragnehmer muss die Baustelle absichern."])) {
  throw new Error("Ungültige Portal-Anforderung blockierte keinen gültigen Folge-Kandidaten");
}
const truncatedTokenArray = ["Fliesenarbeiten", "Epoxidharzbeschichtung", "(GTL"];
const fallbackAfterTruncatedArray = "Ausschreibung von Bodenbelagsarbeiten für das Landratsamt Rhein-Neckar-Kreis.";
const cacheDetailScope = "Die Lieferung von Büromaterial umfasst den Versand an mehrere Standorte.";
const legacyCacheDetailScope = cacheDetailScope.split(/\s+/u).filter((word) => word.length > 3);
if (JSON.stringify(normalizePublicTextList(cacheDetailScope)) !== JSON.stringify([cacheDetailScope])
  || normalizePublicTextList(legacyCacheDetailScope).length !== 0) {
  throw new Error("cache_detail-Scope muss Satzprosa bewahren und alte verlustbehaftete Tokenarrays verwerfen");
}
const repairedLegacyCacheScope = repairPublicDescriptionFields({
  decision_relevant: { scope: legacyCacheDetailScope },
});
const repairedLegacyCacheScopeAgain = repairPublicDescriptionFields(repairedLegacyCacheScope.record);
if (JSON.stringify((repairedLegacyCacheScope.record.decision_relevant as { scope: unknown[] }).scope) !== "[]"
  || !repairedLegacyCacheScope.scopeChanged
  || repairedLegacyCacheScopeAgain.scopeChanged) {
  throw new Error("Der bestehende Beschreibung-Backfill muss alte cache_detail-Tokenarrays idempotent bereinigen");
}
if (JSON.stringify(mergePublicTextListWithFallback(legacyCacheDetailScope, cacheDetailScope))
    !== JSON.stringify([cacheDetailScope])) {
  throw new Error("Ungültiger bestehender cache_detail-Scope muss auf den normalisierten Satz-Fallback zurückfallen");
}
const shortScopeList = ["Lieferung", "Planung", "Umsetzung."];
if (JSON.stringify(normalizePublicTextList(shortScopeList)) !== JSON.stringify(shortScopeList)
  || JSON.stringify(mergePublicTextListWithFallback(shortScopeList, cacheDetailScope)) !== JSON.stringify(shortScopeList)) {
  throw new Error("Gültige kurze Scope-Liste muss unverändert erhalten bleiben");
}
if (JSON.stringify(mergePublicTextListWithFallback(
  ["Die Lieferung für Kl&#228;ranlagen wird ausgeführt.", "##", "-"],
  "Eine alternative gültige Zusammenfassung.",
)) !== JSON.stringify(["Die Lieferung für Kläranlagen wird ausgeführt."])) {
  throw new Error("Gültige Bestandswerte müssen normalisiert bleiben, auch wenn andere Einträge ungültig sind");
}
if (normalizePublicTextList(truncatedTokenArray).length !== 0
  || pickValidatedPublicSummaryForTitle("Bodenbelagsarbeiten", truncatedTokenArray, fallbackAfterTruncatedArray)
    !== fallbackAfterTruncatedArray
  || projectPublicDisplayFields({
    title: "Bodenbelagsarbeiten",
    summary: [{ summary: truncatedTokenArray }, { description: fallbackAfterTruncatedArray }],
  }).description !== fallbackAfterTruncatedArray) {
  throw new Error("Tokenisiertes abgeschnittenes Fragment wurde nicht als Ganzes verworfen oder blockierte den Fallback");
}
const repeatedClientTitle = "Aufrüstung von Speichersystemen";
const repeatedClientName = "Zentraler IT-Dienstleister der Justiz des Landes Brandenburg";
const repeatedClientDescription = `${repeatedClientName} ${repeatedClientName} – Außenstelle Brandenburg`;
const repeatedClientFallback = "Für „Aufrüstung von Speichersystemen“ sind aktuell nur die öffentlich sichtbaren Verfahrensdaten verfügbar. Öffentlich sichtbar sind: Auftraggeber: Zentraler IT-Dienstleister der Justiz des Landes Brandenburg; Verfahren: Offenes Verfahren; Angebotsfrist: 20.11.2026 08:00; Leistungsgegenstand: 30234600-4 Flashspeicher. Die vollständige Leistungsbeschreibung und die Vergabeunterlagen sind auf dem Quellportal derzeit nicht öffentlich verfügbar.";
const repeatedClientProjection = projectPublicTenderRecord({
  title: repeatedClientTitle,
  metadata: { description: repeatedClientFallback },
  structured: { client: repeatedClientName, description: repeatedClientDescription },
});
const normalizedClientEcho = normalizeStructured({
  title: repeatedClientTitle,
  summary: repeatedClientDescription,
  description: repeatedClientDescription,
  hard_facts: { buyer: repeatedClientName },
  decision_relevant: { scope: [] },
}, repeatedClientTitle, { buyer: repeatedClientName, summary: repeatedClientFallback });
const normalizedFlatClientEcho = normalizeStructured({
  title: repeatedClientTitle,
  client: repeatedClientName,
  description: repeatedClientDescription,
}, repeatedClientTitle, { buyer: repeatedClientName, summary: repeatedClientFallback });
const repairedClientEcho = repairPublicDescriptionFields(
  { description: repeatedClientDescription },
  [repeatedClientFallback],
  repeatedClientTitle,
  repeatedClientName,
);
const repairedClientEchoAgain = repairPublicDescriptionFields(
  repairedClientEcho.record,
  [repeatedClientFallback],
  repeatedClientTitle,
  repeatedClientName,
);
const substantiveClientSummary = `Der Auftraggeber ${repeatedClientName} beschafft 20 NVMe-SSDs mit 15,36 TB für die Justiz.`;
if (pickValidatedPublicSummaryForTender(
  repeatedClientTitle,
  repeatedClientName,
  repeatedClientDescription,
  repeatedClientFallback,
) !== repeatedClientFallback
  || repeatedClientProjection.description !== repeatedClientFallback
  || normalizedClientEcho.summary !== repeatedClientFallback
  || normalizedFlatClientEcho.summary !== repeatedClientFallback
  || repairedClientEcho.record.description !== repeatedClientFallback
  || !repairedClientEcho.descriptionChanged
  || repairedClientEchoAgain.descriptionChanged
  || pickValidatedPublicSummaryForTender(repeatedClientTitle, repeatedClientName, substantiveClientSummary)
    !== substantiveClientSummary) {
  throw new Error("Doppelte Auftraggeber-/Standortfragmente müssen verworfen werden, ohne echte Beschaffungsprosa zu verlieren");
}
const truncatedScopeStructured = {
  summary: "Fliesenarbeiten",
  decision_relevant: { scope: truncatedTokenArray },
};
const projectedTruncatedScopeFallback = projectPublicTenderRecord({
  title: "Besucherleitsystem Bodenbelagsarbeiten",
  metadata: { description: fallbackAfterTruncatedArray },
  structured: truncatedScopeStructured,
});
const repairedTruncatedScopePrefix = repairPublicDescriptionFields(
  { ...truncatedScopeStructured },
  [fallbackAfterTruncatedArray],
  "Besucherleitsystem Bodenbelagsarbeiten",
);
if (projectedTruncatedScopeFallback.description !== fallbackAfterTruncatedArray
  || repairedTruncatedScopePrefix.record.summary !== fallbackAfterTruncatedArray
  || JSON.stringify((repairedTruncatedScopePrefix.record.decision_relevant as { scope: unknown[] }).scope) !== "[]"
  || !repairedTruncatedScopePrefix.scopeChanged
  || !repairedTruncatedScopePrefix.summaryChanged
  || JSON.stringify(truncatedScopeStructured.decision_relevant.scope) !== JSON.stringify(truncatedTokenArray)) {
  throw new Error("Ein Summary-Token aus einem abgeschnittenen Scope blockierte keinen gültigen Fallback oder wurde nicht bereinigt");
}
const portalNavigationScope = [
  "Übersicht", "aller", "Plattform", "gelisteten", "Ausschreibungen", "Filtermöglichkeiten", "nach", "Kategorie",
  "(Liefer-", "Dienstleistungen,", "Bauleistungen,", "Architekten-", "Ingenieurleistungen),", "Verfahrensart,",
  "Rechtsrahmen", "Abgabefrist.", "Liste", "enthält", "insgesamt", "über", "verschiedener", "Vergabestellen.",
];
const rawNavigationScopeRecord = {
  decision_relevant: { scope: portalNavigationScope },
};
const repairedNavigationScope = repairPublicDescriptionFields(rawNavigationScopeRecord);
const repairedNavigationScopeAgain = repairPublicDescriptionFields(repairedNavigationScope.record);
if (JSON.stringify((repairedNavigationScope.record.decision_relevant as { scope: unknown[] }).scope) !== "[]"
  || !repairedNavigationScope.scopeChanged
  || repairedNavigationScopeAgain.scopeChanged
  || JSON.stringify(rawNavigationScopeRecord.decision_relevant.scope) !== JSON.stringify(portalNavigationScope)) {
  throw new Error("Unbrauchbare tokenisierte Portal-Navigation im gespeicherten Scope wurde nicht geleert");
}
if (isCanonicalPublicDescriptionMarkdown(`- **Anforderungen:** ${portalSupportWall}`)
  || isCanonicalPublicDescriptionMarkdown("- **Zusammenfassung:** Fliesenarbeiten Epoxidharzbeschichtung (GTL")) {
  throw new Error("Kanonisches Markdown hat Portal-Wall-Text oder abgeschnittene Fragmente akzeptiert");
}
if (normalizePublicDisplayCandidate("Fliesenarbeiten im Gebäude (GTL)") !== "Fliesenarbeiten im Gebäude (GTL)") {
  throw new Error("Vollständige Klammerangabe wurde verworfen");
}
if (!["Anmelden", "Alle Ausschreibungen", "Login", "Log in", "Sign in", "Anmeldung", "Registrieren", "Registrierung"]
  .every(isSharedPublicNavigationSummary)) {
  throw new Error("Standalone-Portalaktionen/-navigation wurden nicht klassifiziert");
}
const gluedBundNavigation = "SERVICE.BUND.DEHaupt-Navigations-Men&#xFC;Meta-NavigationAndere Ausschreibungen im Bereich";
if (!isPublicNavigationSummary(gluedBundNavigation) || normalizePublicDisplayCandidate(gluedBundNavigation) !== null) {
  throw new Error("Verklebte/HTML-kodierte Service-Bund-Navigation wurde als Beschreibung akzeptiert");
}
const validSuffixBase = "Die Stadt Mainz saniert die Turnhalle.";
const appendedPortalArtifacts = [
  "SERVICE.BUND.DE Haupt-Navigations-Menü Meta-Navigation Andere Ausschreibungen im Bereich",
  gluedBundNavigation,
  "Haupt-Navigations-Menü Meta-Navigation Andere Ausschreibungen im Bereich",
];
for (const artifact of appendedPortalArtifacts) {
  if (normalizePublicDisplayCandidate(artifact) !== null
    || normalizePublicDisplayCandidate(`${validSuffixBase} ${artifact}`) !== validSuffixBase) {
    throw new Error(`Portalnavigation muss standalone verworfen und als abtrennbarer Suffix entfernt werden: ${artifact}`);
  }
}
const appendedParticipationWall = "Bitte melden Sie sich an, um die vollständigen Vergabeunterlagen einzusehen.";
if (normalizePublicDisplayCandidate(participationWallText) !== null
  || normalizePublicDisplayCandidate(appendedParticipationWall) !== null
  || normalizePublicDisplayCandidate(`${validSuffixBase} ${appendedParticipationWall}`) !== validSuffixBase
  || normalizePublicDisplayCandidate(`${validSuffixBase} ${participationWallText}`) !== validSuffixBase) {
  throw new Error("Teilnahme-/Login-Wände müssen standalone verworfen und als Suffix entfernt werden");
}
const appendedPdfBoilerplate = "Auftragsbekanntmachung Ausgabe 03/2026 Seite 1 von 2 VHB Formular 412a";
if (!isPdfFormBoilerplateFragment(appendedPdfBoilerplate)
  || normalizePublicDisplayCandidate(appendedPdfBoilerplate) !== null
  || normalizePublicDisplayCandidate(`${validSuffixBase} ${appendedPdfBoilerplate}`) !== validSuffixBase) {
  throw new Error("PDF-Formularboilerplate muss standalone verworfen und als abtrennbarer Suffix entfernt werden");
}
// Berlin vergabekooperation-Firmenhilfe (Bietercockpit-Anleitung als PDF):
// der Scraper hatte das Help-Manual geparst und der Strukturer es als
// Summary übernommen. Der kombinierte Bietercockpit- + Manual-Cue-Dump
// muss verworfen werden, ohne "Firmenhilfe" außerhalb des Bietercockpit-
// Kontexts zu disqualifizieren.
const firmenhilfeManualDump = "AI BIETERCOCKPIT Firmenhilfe 19 Angebotsabgabe - AI - Leistungsverzeichnis April 2018 1 1 2 2 Das AI - Leistungs - verzeichnis wird Ihnen in einer dreigeteilten Sicht (1) angezeigt. Fehlt eine Sicht, können Sie diese über die Schaltflächen der Anzeige (2) einblenden. Prüfen Sie vor dem Speichern die Gesamtsumme (1) des von Ihnen im AI - Leistungsverzeichnis abgegebenen Angebotes. Diese beinhaltet alle von Ihnen";
if (!isPdfFormBoilerplate(firmenhilfeManualDump)
  || !isPdfFormBoilerplateFragment(firmenhilfeManualDump)
  || normalizePublicDisplayCandidate(firmenhilfeManualDump) !== null
  || pickValidatedPublicSummaryForTender("Lieferung von Kabel Typ N2XCH", "BVG", firmenhilfeManualDump, cleanText) !== cleanText) {
  throw new Error("Bietercockpit-Firmenhilfe-Boilerplate muss als Zusammenfassung verworfen und der Fallback nutzbar bleiben");
}
if (normalizePublicDisplayCandidate("Die Bieterhilfe der Vergabestelle erklärt das Anmeldeverfahren für neue Auftragnehmer.") === null) {
  throw new Error("Alltägliche Nennung einer Bieter- bzw. Firmenhilfe darf nicht als Boilerplate verworfen werden");
}
// NetServer-Firmenhilfe (vergabekooperation.berlin u. a.): dieselbe
// Bedienungsanleitung hängt an jeder Detailseite, erwähnt aber kein
// "Bietercockpit" und fiel durch den kombinierten Marker. Als einziges
// Dokument wurde sie zum Tender-Rohtext und sogar qualifiziert
// (39 Tender, 2026-12). "Firmenhilfe" + "Inhaltsverzeichnis" ist eine
// Bedienungsanleitung, kommt in echten Ausschreibungstexten nicht vor.
const netServerFirmenhilfeDump = "[Seite 1] Firmenhilfe Stand: April 2018 [Seite 2] Inhaltsverzeichnis Firmenhilfe 2 Vergabeplattform Seite 3 - 11 Startseite Meine Daten Meine Ausschreibungen Suchen Vergaberecherche 4 Registerkarte \"Suche\" 5 Speichern und Laden von Suchprofilen 8 Weitere Funktionen im Registerkarte \"Beobachtungsliste\" 9 Unter \"Vergabestellen\" finden Sie alle bei der Vergabeplattform registrierten Vergabestellen. Zum Ansehen der Ausschreibung klicken Sie auf das Vorschaubild. Vergabeunterlagen 11 Leistungen Leistungsverzeichnis lesen und verstehen.";
if (!isPdfFormBoilerplate(netServerFirmenhilfeDump)
  || !isPdfFormBoilerplateFragment(netServerFirmenhilfeDump)
  || normalizePublicDisplayCandidate(netServerFirmenhilfeDump) !== null) {
  throw new Error("NetServer-Firmenhilfe-Handbuch muss als Boilerplate verworfen werden");
}
// Redaktionelle ITA-Kurzbeschreibung (echter Tender-Inhalt, kein Stichwort
// aus den formalen Listen): darf nicht als Boilerplate gelten.
const itaEditorialDescription = "Ein Rahmenvertrag soll der Landesverwaltung die Nutzung einer Software ermöglichen, die Rechtsnormen in maschinenverarbeitbare Prüf- und Entscheidungsregeln übersetzt. Zur Lizenzierung kommen Softwarepflege und fachlicher Support.";
if (isPdfFormBoilerplate(itaEditorialDescription)
  || normalizePublicDisplayCandidate(itaEditorialDescription) === null) {
  throw new Error("Redaktionelle Kurzbeschreibung darf nicht als Boilerplate verworfen werden");
}
// RIB Tender (meinauftrag.rib.de) hängt auf jeder Detailseite denselben
// "Nutzungsbedingungen für Bieter"-PDF an. Wird sein Text als Tender-Rohtext
// geparst, stuft der Access-Detector die Ausschreibung fälschlich als
// Zugriffsseite ein und 107 gültige Ausschreibungen wurden als
// paywall_or_terms verworfen. Der Dump muss als Boilerplate verworfen werden,
// ohne legitime Nennungen von Nutzungsbedingungen zu treffen.
const ribTenderTermsDump = "R IB Software GmbH RIB Tender - Nutzungsbedingungen für Bieter Seite 1 von 1 RIB Tender Nutzungsbedingungen für Bieter RIB Software GmbH (Stand: 05/2026) Präambel (1) RIB Tender ist eine Metaplattform für Ausschreibungen. Mit ihr können sich Interessenten, Bewerber und Bieter über Ausschreibungen und Bekanntmachungen der folgenden Vergabeplattformen informieren: vergabeplattform.berlin.de evergabe.gmsh.de vergabe.stuttgart.de. § 1 Allgemeines (1) Anbieter von RIB Tender ist die RIB Software GmbH, Epplestraße 225, Haus 2, 70567 Stuttgart.";
if (!isPdfFormBoilerplate(ribTenderTermsDump)
  || !isPdfFormBoilerplateFragment(ribTenderTermsDump)
  || normalizePublicDisplayCandidate(ribTenderTermsDump) !== null) {
  throw new Error("RIB-Tender-Nutzungsbedingungen-Dump muss als Boilerplate verworfen werden");
}
if (normalizePublicDisplayCandidate("Die allgemeinen Nutzungsbedingungen der Vergabeplattform gelten für die Angebotsabgabe.") === null) {
  throw new Error("Alltägliche Nennung von Nutzungsbedingungen darf nicht als Boilerplate verworfen werden");
}
if (normalizePublicDisplayCandidate("Standort: ##") !== null) {
  throw new Error("Standort-Wert '##' muss verworfen werden");
}
const summarySeparatorArtifact = "- Verfahren - - - Lose - Ergebnisse - Verträge - - - -";
if (normalizePublicDisplayCandidate("--") !== null
  || normalizePublicDisplayCandidate("-") !== null
  || normalizePublicDisplayCandidate("##") !== null
  || normalizePublicDisplayCandidate(summarySeparatorArtifact) !== null
  || normalizePublicDisplayCandidate("— — —") !== null
  || normalizePublicDisplayCandidate("| | |") !== null
  || pickValidatedPublicCandidate("— — —", cleanText) !== cleanText
  || projectPublicDisplayFields({ location: ["##", "55116 Mainz"] }).location !== "55116 Mainz") {
  throw new Error("Ungültiger Standort oder Summary-Separator blieb sichtbar oder blockierte den Fallback");
}
// Legitime deutsche Inhalte mit mehreren eigenständigen Strichen dürfen nicht
// als Markdown-Rest verworfen werden: Die generierte Access-Limited-Zusammen­
// fassung nutzt einen strichgetrennten Los-Titel (Tender #53993), und
// zusammengeführte Los-Listen sind echter Leistungstext (Tender #57025).
const dashyAccessFallback = getPublicAccessLimitedFallback({
  title: "Neubau Sporthalle Zur Ahrensdorfer Heide 11 in Ludwigsfelde - Los 20 - Tischlerarbeiten - Innentüren",
  factsText: "Auftraggeber: Stadt Ludwigsfelde; Verfahren: Offenes Verfahren; Angebotsfrist: 23.12.2026 09:00",
  evidenceText: "Auftraggeber: Stadt Ludwigsfelde; Verfahren: Offenes Verfahren; Angebotsfrist: 23.12.2026 09:00",
  explicitlyAccessLimited: true,
});
if (!dashyAccessFallback?.description
  || normalizePublicDisplayCandidate(dashyAccessFallback.description) !== dashyAccessFallback.description
  || normalizePublicDisplayCandidateForMarkdownEscaping(dashyAccessFallback.description) === null
  || pickValidatedPublicSummaryForTender(
    "Neubau Sporthalle Ludwigsfelde",
    "Stadt Ludwigsfelde",
    dashyAccessFallback.description,
  ) !== dashyAccessFallback.description) {
  throw new Error("Generierte Access-Limited-Zusammenfassung mit strichgetrenntem Los-Titel wurde als Markdown-Rest verworfen");
}
const gluedLotDescription = "Beschaffungsgegenstand ist Los 1: - die Beschaffung eines Vertriebshintergrundsystems (VHGS) - die Beschaffung von zum VHGS zugehörigen Bordrechnern/Fahrscheindruckern Los 2: - die Beschaffung von Multifunktionsanzeigen in den Fahrzeugen (MFA)";
if (normalizePublicDisplayCandidate(gluedLotDescription) !== gluedLotDescription) {
  throw new Error("Zusammengeführte Los-Liste mit eigenständigen Strichen wurde als Markdown-Rest verworfen");
}
if (normalizePublicDisplayCandidate("Die Schule wird saniert – die Arbeiten erfolgen im laufenden Betrieb.")
  !== "Die Schule wird saniert – die Arbeiten erfolgen im laufenden Betrieb.") {
  throw new Error("Legitime deutsche Prosa mit Gedankenstrich wurde als Separator verworfen");
}
if (normalizePublicDisplayCandidate(legitTeilnahmeText) !== legitTeilnahmeText) {
  throw new Error("Legitime deutsche Ausschreibungsprosa mit Teilnahme-Bezug wurde als Zugangs-Wand verworfen");
}
if (normalizePublicDisplayCandidate("Öffentliche Ausschreibung für Kl&#228;ranlage") !== "Öffentliche Ausschreibung für Kläranlage") {
  throw new Error("HTML-Entitäten wurden nicht dekodiert");
}
if (normalizePublicDisplayCandidate("&Uuml;berarbeitung der Au&szlig;enanlagen") !== "Überarbeitung der Außenanlagen") {
  throw new Error("Benannte HTML-Entitäten wurden nicht vollständig dekodiert");
}
if (normalizePublicDisplayCandidate("Die st�dtischen Gebäude werden saniert.") !== "Die städtischen Gebäude werden saniert.") {
  throw new Error("Bekannte deutsche Mojibake-Sequenz wurde nicht repariert");
}
const replacementCharacterSummary = "Die städtischen Gebäude werden mit beschädigtem Text �berarbeitet.";
if (normalizePublicDisplayCandidate(replacementCharacterSummary) !== null
  || pickValidatedPublicCandidate(replacementCharacterSummary, cleanText) !== cleanText) {
  throw new Error("Nicht reparierbares Ersetzungszeichen muss verworfen werden, ohne einen gültigen Fallback zu blockieren");
}
if (!isPdfFormBoilerplate("VHB-Bund-Ausgabe 2019 Eigenerklärung zur Eignung und rechtsverbindliche Unterschrift")) {
  throw new Error("PDF-Formularboilerplate wurde nicht erkannt");
}
if (!isPdfFormBoilerplateFragment(serviceBundOfferSubmissionOptionFragment)
  || normalizePublicDisplayCandidate(serviceBundOfferSubmissionOptionFragment) !== null
  || isCanonicalPublicDescriptionMarkdown(`- **Anforderungen:** ${serviceBundOfferSubmissionOptionFragment}`)) {
  throw new Error("Abgeschnittener Service-Bund-Angebotsformulardump wurde als Beschreibung oder kanonisches Markdown akzeptiert");
}
if (normalizePublicDisplayCandidate("VHB-Bund-Ausgabe 2019 Eigenerklärung zur Eignung und rechtsverbindliche Unterschrift") !== null) {
  throw new Error("PDF-Formularboilerplate wurde als Beschreibung akzeptiert");
}
if (!isPdfFormBoilerplateFragment(subcontractorCheckboxFormFragment)
  || normalizePublicDisplayCandidate(subcontractorCheckboxFormFragment) !== null) {
  throw new Error("Das konkrete Nachunternehmer-Checkbox-Formular wurde als öffentliche Beschreibung akzeptiert");
}
if (isPdfFormBoilerplateFragment(legitimateSubcontractorProse)
  || normalizePublicDisplayCandidate(legitimateSubcontractorProse) !== legitimateSubcontractorProse) {
  throw new Error("Legitime deutsche Prosa über Nachunternehmer wurde als Formularboilerplate verworfen");
}
if (normalizePublicDisplayCandidate(`${legitimateSubcontractorProse} ${subcontractorCheckboxFormFragment}`)
  !== legitimateSubcontractorProse) {
  throw new Error("Gültige Prosa wurde durch angehängte Checkbox-Formulartexte nicht erhalten");
}
if (pickValidatedPublicSummaryForTender(
  "Erneuerung der Energiezentrale in Bautzen",
  "Stadt Bautzen",
  subcontractorCheckboxFormFragment,
  legitimateSubcontractorProse,
) !== legitimateSubcontractorProse) {
  throw new Error("Ungültige erste Nachunternehmer-Zusammenfassung blockiert keinen gültigen Folge-Kandidaten");
}
const populatedVhbNotice = "[Seite 1] VHB-VOL NRW VOL 3a 01/2015 Vergabebekanntmachung Öffentliche Ausschreibung Bekanntmachung Aktenzeichen: Vergabe-Nr.: 1088_044-FL Bezeichnung des Verfahrens: Erneuerung der Fahrleitungsmaste an der Hafenstraße in Krefeld 1. Art der Vergabe 2. Bezeichnung der zur Angebotsabgabe auffordernden Stelle Bezeichnung SWK MOBIL GmbH Postanschrift Telefon-Nummer Telefax-Nummer E-Mail-Adresse Ablauf der Angebotsfrist 22.10.2026 13:00 Uhr";
const populatedVhbNoticeWithScope = "[Seite 1] 121 Bekanntmachung Öffentliche Ausschreibung VHB-Bund Vergabenummer R34/6-2026/08 a) Öffentlicher Auftraggeber Name Struktur-und Genehmigungsdirektion Süd Straße Industriestraße 70 Art der Leistung: Rodungsarbeiten Umfang ca. 3.000 m2 Ablauf der Angebotsfrist am 18.11.2099 um 14:00 Uhr";
const portalPointer = "[Seite 1] VMS © 2024 cosinex GmbH Die Bekanntmachung für dieses Vergabeverfahren finden Sie auf folgenden Vergabeplattformen: Ted - tenders electronical daily https://ted.europa.eu/TED/search/search.do Bekanntmachungsservice Öffentliche Vergabe https://www.oeffentlichevergabe.de/ui/de/advancedSearch";
if (!isPdfFormBoilerplate(populatedVhbNotice) || !isPopulatedTenderNotice(populatedVhbNotice)) {
  throw new Error("Ausgefüllte VHB-Bekanntmachung wurde intern nicht als echte Bekanntmachung erkannt");
}
if (!isPopulatedTenderNotice(populatedVhbNoticeWithScope)) {
  throw new Error("Ausgefüllte Bekanntmachung mit Vergabenummer, Leistungsart und Frist wurde nicht erkannt");
}
if (isPopulatedTenderNotice("VHB-Bund-Ausgabe 2019 Eigenerklärung zur Eignung und rechtsverbindliche Unterschrift")) {
  throw new Error("Leeres VHB-Formular wurde als ausgefüllte Bekanntmachung erkannt");
}
if (!isPdfFormBoilerplate(portalPointer) || isPopulatedTenderNotice(portalPointer)) {
  throw new Error("Cosinex-Portalhinweis wurde als ausgefüllte Bekanntmachung behandelt");
}
if (!isPdfFormBoilerplateFragment(serviceBundPdfTemplateFragment)
  || normalizePublicDisplayCandidate(serviceBundPdfTemplateFragment) !== null) {
  throw new Error("Bekanntes Service-Bund-PDF-Templatefragment wurde als Beschreibung akzeptiert");
}
// Deutsche Rechtsformen enthalten legitime Klein-/Großschreibung (gGmbH, mbH)
// und dürfen nicht als zusammengeklebter Portaltext verworfen werden.
const legalFormClientValues = [
  "Musterstadt gGmbH",
  "Verein für Kultur und Stadtentwicklung gGmbH",
  "Kulturraum Berlin gGmbH (100%-ige Tochtergesellschaft der Stiftung des öffentlichen Rechts - Stiftung für Kulturelle Weiterbildung und Kulturberatung)",
  "Stadtwerke München GmbH",
  "Verein e.V. Berlin",
];
for (const legalFormClientValue of legalFormClientValues) {
  if (normalizePublicDisplayCandidate(legalFormClientValue) === null) {
    throw new Error(`Gültiger Auftraggeber mit deutscher Rechtsform wurde verworfen: ${legalFormClientValue}`);
  }
}
if (normalizePublicDisplayCandidate("SERVICE.BUND.DEHaupt-Navigations-MenüMeta-NavigationAndere Ausschreibungen im Bereich") !== null
  || normalizePublicDisplayCandidate("- Verfahren - - - Lose - Ergebnisse - Verträge - - - -") !== null
  || normalizePublicDisplayCandidate("## Bekanntmachung") !== null
  || normalizePublicDisplayCandidate("Standort: ##") !== null) {
  throw new Error("Artefakte wurden nach der Rechtsform-Korrektur wieder akzeptiert");
}
if (!isPdfFormBoilerplateFragment(serviceBundOfferSubmissionTemplateFragment)
  || !isPdfFormBoilerplateFragment("Maßnahmen zum Schutz vertraulicher Informationen: Abgabe Verschwiegenheitserklärung")
  || normalizePublicDisplayCandidate(serviceBundOfferSubmissionTemplateFragment) !== null) {
  throw new Error("Service-Bund-Angebotsabgabe-/Signatur-Templatefragment wurde als Beschreibung akzeptiert");
}
const validTenderSubmissionRequirement = "Für dieses Verfahren muss die elektronische Angebotsabgabe mit einer qualifizierten Signatur erfolgen; zum Zugriff auf vertrauliche Unterlagen ist eine Verschwiegenheitserklärung vorzulegen.";
if (isPdfFormBoilerplateFragment(validTenderSubmissionRequirement)
  || normalizePublicDisplayCandidate(validTenderSubmissionRequirement) !== validTenderSubmissionRequirement) {
  throw new Error("Echte tender-spezifische Angebots- und Vertraulichkeitsanforderung wurde verworfen");
}
if (normalizePublicDisplayCandidate("Formblatt 1") !== null
  || JSON.stringify(normalizePublicTextList([
    serviceBundPdfTemplateFragment,
    serviceBundOfferSubmissionTemplateFragment,
    "Formblatt 1",
    "Mindestens drei vergleichbare Referenzen sind mit dem Angebot vorzulegen.",
  ])) !== JSON.stringify([
    "Formblatt 1",
    "Mindestens drei vergleichbare Referenzen sind mit dem Angebot vorzulegen.",
  ])) {
  throw new Error("Kandidatenfilter verwirft Templatefragmente, ohne kontextuelle Formular-/Anforderungslisten zu erhalten");
}
const observedVhbNrwFormDump = "[Seite 3] VHB NRW Formular 412a 01/2020 Auftragsbekanntmachung Teilnahmewettbewerb ... Bekanntmachungs-ID ... BMS ...";
if (!isPdfFormBoilerplate(observedVhbNrwFormDump)
  || normalizePublicDisplayCandidate(observedVhbNrwFormDump) !== null) {
  throw new Error("Beobachteter VHB-NRW-Formulartext wurde als Beschreibung akzeptiert");
}
const observedCosinexPageDump = "[Seite 2/4] VO: Sonstige Vergabeart Bekanntmachungs-ID CXS-123 Seite 2 Generierungsdatum 29.09.2026 cosinex BMS CSX";
const observedDocumentDump = "=== anschreiben/321 EU Anfrage Angebotsabgabe.DOCX === Dienststelle Ort, Datum Vergabe-Nr. 321 Sehr geehrte Damen und Herren, anbei die Unterlagen.";
const observedCoverLetterBoilerplate = "Dienststelle Ort, Datum Vergabe-Nr. 321 Sehr geehrte Damen und Herren, anbei erhalten Sie die Unterlagen.";
const observedBietercockpitManual = "Diese Seite enthält ausschließlich das Benutzerhandbuch AI BIETER COCKPIT und keine konkrete Ausschreibung.";
const observedNoTenderExplanation = "Diese Seite enthält keine konkrete Ausschreibung, sondern nur allgemeine Informationen.";
const observedEvidenceDump = "Eigenerklärungen, Eignungsnachweise, Nachweispflichten und Formblätter nach VHB.";
const observedFormalDirectory = "Sehr geehrte Damen und Herren. Anlagenverzeichnis: 1. Anlage 1 Formblatt 1; 2. Anlage 2 Formblatt 2; Vertragsbedingungen.";
for (const artifact of [
  observedCosinexPageDump,
  observedDocumentDump,
  observedCoverLetterBoilerplate,
  observedBietercockpitManual,
  observedNoTenderExplanation,
  observedEvidenceDump,
  observedFormalDirectory,
]) {
  if (!isPdfFormBoilerplate(artifact)
    || !isRawPortalDescription(artifact)
    || normalizePublicDisplayCandidate(artifact) !== null) {
    throw new Error(`Beobachtetes Dokumentartefakt wurde akzeptiert: ${artifact}`);
  }
}
for (const pageOnly of ["[Seite 3]", "[Seite 3 von 4]", "[Seite 2/4]"]) {
  if (normalizePublicDisplayCandidate(pageOnly) !== null) {
    throw new Error(`Reiner Seitenmarker wurde akzeptiert: ${pageOnly}`);
  }
}
const invalidAuditedDescriptions: ReadonlyArray<readonly [number, string]> = [
  [27304, "AI-BIETER-COCKPIT Benutzerhandbuch: Es geht nicht um eine konkrete Ausschreibung, sondern um Software; keine Informationen zu einem spezifischen öffentlichen Auftrag."],
  [24247, "AI Bieter Cockpit Benutzerhandbuch: NICHT um eine konkrete Ausschreibung mit Auftragsgegenstand, sondern um eine Softwareanleitung."],
  [24242, "AI-BIETER-COCKPIT: kein Ausschreibungstext; Keine Ausschreibungsdetails vorhanden. Allgemeine Bauleistungen werden erläutert."],
  [24246, "AI Bieter-Cockpit Anleitung: Es sind keine konkreten Ausschreibungsdetails enthalten. Leistungsverzeichnisse und Software werden nur erklärt."],
  [13412, "Diese Seite enthält ausschließlich das Benutzerhandbuch AI BIETER COCKPIT und keine konkrete Ausschreibung. Allgemeine Bauleistungen werden nur beispielhaft erwähnt."],
  [22808, "AI-BIETER-COCKPIT: kein Ausschreibungstext und keine konkreten Ausschreibungsdetails extrahiert; keine Informationen zu einem spezifischen öffentlichen Auftrag."],
  [24232, "Benutzerhandbuch"],
  [22157, "☒ alle Lose ☐ mehrere Lose ☐ nur Lose. Beschränkung der Zahl der Lose. Formular 311a EU."],
  [7763, "☐ mehrere Lose. Beschränkung der zu vergebenden Lose. Formular 311a EU."],
  [28757, "☒ nur Lose. Formular 311a EU: Beschränkung der Zahl der Lose."],
  [28989, "☒ alle Lose; Beschränkung der Anzahl der Lose im Formular 311a EU."],
  [27997, "[Seite 3] Auftragsbekanntmachung © Ausgabe 03/2020 Seite 3 von 3 ... Telefon ..."],
  [18257, "Vorinformationen zu aktuellen Ausschreibungen: Die Plattform ermöglicht die digitale Teilnahme, Einsicht in die Vergabeunterlagen und die elektronische Angebotsabgabe über Bietercockpit. Allgemeine Bauleistungen werden auf der Plattform erläutert."],
  [1283, "Cookie-Einstellungen: Eigenerklärung zur Eignung; Formblatt 1."],
  [4734, "Source error: Eignungsnachweis und Formblatt 1."],
];
for (const [id, invalid] of invalidAuditedDescriptions) {
  if (normalizePublicDisplayCandidate(invalid) !== null) {
    throw new Error(`Audit-Kandidat ${id} wurde als öffentliche Beschreibung akzeptiert: ${invalid}`);
  }
  if (isSourceBackedPublicValue(invalid, invalid)) {
    throw new Error(`Source-grounding hat nicht-öffentlichen Audit-Kandidaten ${id} als öffentliche Prosa akzeptiert`);
  }
  const groundedArtifact = groundPublicTenderFields({
    description: invalid,
    requirements: [invalid],
  }, invalid);
  if (groundedArtifact.description !== "" || JSON.stringify(groundedArtifact.requirements) !== "[]") {
    throw new Error(`Source-grounding hat nicht-öffentliche Beschreibung/Anforderung ${id} nicht entfernt`);
  }
}
const explicitNoTenderWithScope = "Dies ist keine konkrete Ausschreibung, sondern eine allgemeine Anleitung zu Software und Bauleistungen.";
if (normalizePublicDisplayCandidate(explicitNoTenderWithScope) !== null) {
  throw new Error("Explizite No-Tender-Erklärung mit generischem Scope wurde akzeptiert");
}
const validFormMention = "Für die Bewerbung ist das Formular 412a gemeinsam mit dem Eignungsnachweis einzureichen; ausgeschrieben ist die Betreuung von Auszubildenden.";
if (normalizePublicDisplayCandidate(validFormMention) !== validFormMention) {
  throw new Error("Legitime Beschreibung mit bloßer Formular-Erwähnung wurde verworfen");
}
const validBietercockpitMention = "Die ausgeschriebene Lieferung von Schulungsleistungen erfolgt über das AI Bietercockpit; die Eigenerklärung und der Eignungsnachweis sind mit dem Angebot einzureichen.";
if (isPdfFormBoilerplate(validBietercockpitMention)
  || normalizePublicDisplayCandidate(validBietercockpitMention) !== validBietercockpitMention) {
  throw new Error("Legitime Ausschreibung mit Bietercockpit-/Eignungs-Erwähnung wurde verworfen");
}
const validRequirementMention = "Bei der ausgeschriebenen Leistung sind Eigenerklärung und Formblatt mit dem Angebot einzureichen; die Wartung der Heizungsanlage ist Gegenstand des Auftrags.";
if (normalizePublicDisplayCandidate(validRequirementMention) !== validRequirementMention) {
  throw new Error("Legitime Ausschreibung mit Eigenerklärungs-/Formblatt-Erwähnung wurde verworfen");
}
const validProcedureAndNoticeMention = "Die Vergabeart ist das offene Verfahren; die Bekanntmachungs-ID 12345 gehört zur Ausschreibung über die Lieferung von Schulungsmaterial.";
if (normalizePublicDisplayCandidate(validProcedureAndNoticeMention) !== validProcedureAndNoticeMention) {
  throw new Error("Legitime Vergabeart-/Bekanntmachungs-ID-Erwähnung wurde verworfen");
}
const validPageDescription = "[Seite 2] Die Lieferung von Schulungsmaterial an mehrere Standorte ist beschrieben.";
if (normalizePublicDisplayCandidate(validPageDescription) !== validPageDescription) {
  throw new Error("Legitime Beschreibung mit unkritischem Seitenmarker wurde verworfen");
}
const validNumberedScope = "1. Reinigung der Gebäude, 2. Wartung der Anlagen. Das Formblatt 1 ist mit dem Angebot einzureichen.";
if (normalizePublicDisplayCandidate(validNumberedScope) !== validNumberedScope) {
  throw new Error("Normale nummerierte Leistungsbeschreibung wurde als Anlagenverzeichnis verworfen");
}
const validAuditedDescriptions: ReadonlyArray<readonly [number, string]> = [
  [19254, "Die Durchführung von Praxistagen ist Gegenstand des Auftrags; die Eigenerklärung ist mit dem Angebot einzureichen."],
  [19807, "Die Wartung der Heizungsanlage erfolgt über das Bietercockpit; die elektronische Angebotsabgabe ist vorgesehen."],
  [23311, "Die Beschaffung von Schulungsmaterial umfasst Lieferung und Einrichtung; das Formblatt ist beizufügen."],
  [21633, "Die Lieferung von Möbeln für Schulen ist ausgeschrieben; Eigenerklärungen sind mit dem Angebot einzureichen."],
  [24582, "Die Sanierung des Verwaltungsgebäudes umfasst die Erneuerung der Fenster; das Formblatt ist vorzulegen."],
  [28582, "Die Lieferung von Schulungsmaterial ist Gegenstand der Ausschreibung; die elektronische Angebotsabgabe erfolgt über das Bietercockpit."],
  [9166, "Die Reinigung mehrerer Gebäude wird ausgeschrieben; Einsicht in die Vergabeunterlagen und die Angebotsabgabe erfolgen über das Bietercockpit."],
];
for (const [id, valid] of validAuditedDescriptions) {
  if (normalizePublicDisplayCandidate(valid) !== valid) {
    throw new Error(`Legitimer Audit-Gegenkandidat ${id} wurde verworfen: ${valid}`);
  }
}
const validPortalProcedureMention = "Die Lieferung von Schulungsmaterial ist Gegenstand der Ausschreibung; die elektronische Angebotsabgabe erfolgt über das Bietercockpit.";
const validPortalAccessMention = "Die Reinigung mehrerer Gebäude wird ausgeschrieben; Einsicht in die Vergabeunterlagen und die Angebotsabgabe erfolgen über das Bietercockpit.";
for (const valid of [validPortalProcedureMention, validPortalAccessMention]) {
  if (normalizePublicDisplayCandidate(valid) !== valid) {
    throw new Error(`Konkrete Bietercockpit-Ausschreibung wurde verworfen: ${valid}`);
  }
}
const deutscheEvergabeDashboardArtifacts: ReadonlyArray<readonly [number, string]> = [
  [21437, "Dashboard der Deutschen eVergabe"],
  [21464, "Allgemeine Plattform / Hauptnavigation – keine konkreten Ausschreibungsdaten."],
  [21469, "Keine konkreten Ausschreibungsdetails/Verfahrensinformationen; es handelt sich nicht um eine spezifische Ausschreibung."],
];
for (const [id, artifact] of deutscheEvergabeDashboardArtifacts) {
  if (!isPdfFormBoilerplate(artifact)
    || !isRawPortalDescription(artifact)
    || normalizePublicDisplayCandidate(artifact) !== null) {
    throw new Error(`Deutsche-eVergabe-Dashboard-Artefakt ${id} wurde akzeptiert: ${artifact}`);
  }
}
const validDashboardFallback = "Die Lieferung von Schulungsmaterial für kommunale Bildungsstandorte umfasst Versand und Einrichtung.";
const projectedDashboardFallback = projectPublicTenderRecord({
  title: "Lieferung von Schulungsmaterial",
  structured: {
    summary: deutscheEvergabeDashboardArtifacts[1][1],
    description: deutscheEvergabeDashboardArtifacts[2][1],
  },
  metadata: { description: validDashboardFallback },
});
if (projectedDashboardFallback.description !== validDashboardFallback
  || projectedDashboardFallback.summary !== validDashboardFallback) {
  throw new Error("Gültiger Metadata-Kandidat wird nach verworfenen Dashboard-Summary-/Description-Werten nicht verwendet");
}
if (normalizePublicDisplayCandidate("Die konkrete Ausschreibung betrifft Bauleistungen; die Plattform dient nur der elektronischen Angebotsabgabe.") === null) {
  throw new Error("Konkreter Ausschreibungstext mit normalen Plattform-/Bauleistungswörtern wurde verworfen");
}
if (!isPdfFormBoilerplate("Formular — Auftragsbekanntmachung für Dienstleistungen")) {
  throw new Error("Offensichtlicher Formular-Dump wurde nicht erkannt");
}
for (const formDump of ["Formular 121 — Auftragsbekanntmachung DE 5", "Formular Nr. 121: Auftragsbekanntmachung", "Formular 121 Auftragsbekanntmachung"]) {
  if (!isPdfFormBoilerplate(formDump) || normalizePublicDisplayCandidate(formDump) !== null) {
    throw new Error(`Nummerierter Formular-Dump wurde akzeptiert: ${formDump}`);
  }
}
if (normalizePublicDisplayCandidate("Das Formular 121 beschreibt die Auftragsbekanntmachung für das Verfahren.") === null) {
  throw new Error("Legitime deutsche Prosa wurde als Formular-Dump verworfen");
}
const structuredVhbFallback = "Das Auswahlverfahren richtet sich an Bewerbende für Ausbildung und Studium ab dem Einstellungsjahr 2027.";
const projectedVhbFallback = projectPublicTenderRecord({
  title: "Auswahlverfahren Ausbildung / Studium ab EJ 2027",
  metadata: JSON.stringify({ description: observedVhbNrwFormDump }),
  structured: JSON.stringify({ summary: structuredVhbFallback }),
});
if (projectedVhbFallback.description !== structuredVhbFallback
  || projectedVhbFallback.summary !== structuredVhbFallback) {
  throw new Error("Gültiger structured.summary-Fallback wurde nach verworfener Metadata-Description nicht verwendet");
}
const projectedVhbWithoutFallback = projectPublicTenderRecord({
  title: "Auswahlverfahren Ausbildung / Studium ab EJ 2027",
  metadata: JSON.stringify({ description: observedVhbNrwFormDump }),
});
if (projectedVhbWithoutFallback.description !== null || projectedVhbWithoutFallback.summary !== null) {
  throw new Error("Verworfener VHB-NRW-Formulartext blieb ohne gültigen Fallback öffentlich sichtbar");
}
const metadataDescriptionFallback = "Die Lieferung von Schulungsmaterial für kommunale Bildungsstandorte umfasst Versand und Einrichtung.";
const projectedMetadataDescriptionFallback = projectPublicTenderRecord({
  title: "Lieferung von Schulungsmaterial",
  structured: JSON.stringify({ summary: observedCosinexPageDump }),
  metadata: JSON.stringify({ description: metadataDescriptionFallback }),
});
if (projectedMetadataDescriptionFallback.description !== metadataDescriptionFallback
  || projectedMetadataDescriptionFallback.summary !== metadataDescriptionFallback) {
  throw new Error("Gültiger Metadata-Fallback wurde nach verworfenem structured.summary nicht verwendet");
}
const accessDescriptionFallback = "Für „Lieferung von Schulungsmaterial“ sind aktuell nur die öffentlich sichtbaren Verfahrensdaten verfügbar. Öffentlich sichtbar sind: Auftraggeber: Stadt Mainz; Angebotsfrist: 03.08.2026 08:00; Leistungsort: Mainz; Leistungsumfang: Lieferung von Schulungsmaterial. Die vollständige Leistungsbeschreibung und die Vergabeunterlagen sind auf dem Quellportal derzeit nicht öffentlich verfügbar.";
const projectedAccessDescriptionFallback = projectPublicTenderRecord({
  title: "Lieferung von Schulungsmaterial",
  structured: JSON.stringify({ summary: observedBietercockpitManual }),
  metadata: JSON.stringify({ access_limited: true, description: accessDescriptionFallback }),
});
if (projectedAccessDescriptionFallback.description !== accessDescriptionFallback
  || projectedAccessDescriptionFallback.summary !== accessDescriptionFallback) {
  throw new Error("Gültiger Access-Fallback wurde nach verworfenem structured.summary nicht verwendet");
}
const projectedAuditedFallback = projectPublicTenderRecord({
  title: "Lieferung von Möbeln für Schulen",
  structured: JSON.stringify({ summary: invalidAuditedDescriptions.find(([id]) => id === 1283)?.[1] }),
  metadata: JSON.stringify({ description: validAuditedDescriptions.find(([id]) => id === 21633)?.[1] }),
});
if (projectedAuditedFallback.description !== validAuditedDescriptions.find(([id]) => id === 21633)?.[1]
  || projectedAuditedFallback.summary !== validAuditedDescriptions.find(([id]) => id === 21633)?.[1]) {
  throw new Error("Gültiger Metadata-Kandidat wird nach verworfenem structured Eignungsnachweis nicht verwendet");
}
const noTenderWithScope = invalidAuditedDescriptions.find(([id]) => id === 27304)?.[1];
const projectedNoTenderFallback = projectPublicTenderRecord({
  title: "Lieferung von Schulungsmaterial",
  structured: JSON.stringify({ summary: noTenderWithScope }),
  metadata: JSON.stringify({ description: validPortalProcedureMention }),
});
if (projectedNoTenderFallback.description !== validPortalProcedureMention
  || projectedNoTenderFallback.summary !== validPortalProcedureMention) {
  throw new Error("Gültiger Fallback wird nach verworfenem AI-Bietercockpit-No-Tender-Text nicht verwendet");
}
const projectedNoTenderWithoutFallback = projectPublicTenderRecord({
  title: "Lieferung von Schulungsmaterial",
  structured: JSON.stringify({ summary: noTenderWithScope }),
});
if (projectedNoTenderWithoutFallback.description !== null || projectedNoTenderWithoutFallback.summary !== null) {
  throw new Error("AI-Bietercockpit-No-Tender-Text blieb ohne Fallback öffentlich sichtbar");
}
const observed24246DerivedManual = "Benutzerhandbuch beschreibt gesamten Funktionsumfang Software BIETER COCKPIT, einschließlich Vergaberecherche, Bearbeitung Vergabeunterlagen, Erstellung Abgabe digitaler Angebote, Leistungsverzeichnisverwaltung, flexible Eignungsprüfung, digitale Signaturverfahren ..., Mantelbogenverfahren Teilnahmeanträge.";
if (normalizePublicDisplayCandidate(observed24246DerivedManual) !== null) {
  throw new Error("Tender 24246: abgeleiteter Bietercockpit-Handbuchrest wurde als Beschreibung akzeptiert");
}
const structured24246DerivedManual = {
  summary: "## Bekanntmachung",
  description: "## Kurzinfo",
  decision_relevant: { scope: [observed24246DerivedManual] },
};
const projected24246WithoutFallback = projectPublicTenderRecord({
  title: "Lieferung von Schulungsmaterial",
  structured: structured24246DerivedManual,
});
if (projected24246WithoutFallback.description !== null || projected24246WithoutFallback.summary !== null) {
  throw new Error("Tender 24246: verschachtelter Handbuchrest blieb ohne Metadata-Fallback öffentlich sichtbar");
}
const projected24246WithFallback = projectPublicTenderRecord({
  title: "Lieferung von Schulungsmaterial",
  structured: structured24246DerivedManual,
  metadata: { description: metadataDescriptionFallback },
});
if (projected24246WithFallback.description !== metadataDescriptionFallback
  || projected24246WithFallback.summary !== metadataDescriptionFallback) {
  throw new Error("Tender 24246: gültiger Metadata-Fallback wurde nach verworfenem Handbuchrest nicht verwendet");
}
const structured24246TokenizedManual = {
  summary: observed24246DerivedManual,
  description: observed24246DerivedManual,
  decision_relevant: { scope: observed24246DerivedManual.split(/\s+/u) },
};
const projected24246TokenizedWithoutFallback = projectPublicTenderRecord({
  title: "Lieferung von Schulungsmaterial",
  structured: structured24246TokenizedManual,
});
if (projected24246TokenizedWithoutFallback.description !== null
  || projected24246TokenizedWithoutFallback.summary !== null) {
  throw new Error("Tender 24246: tokenisierte Handbuchfragmente blieben ohne Metadata-Fallback öffentlich sichtbar");
}
const projected24246TokenizedWithFallback = projectPublicTenderRecord({
  title: "Lieferung von Schulungsmaterial",
  structured: structured24246TokenizedManual,
  metadata: { description: metadataDescriptionFallback },
});
if (projected24246TokenizedWithFallback.description !== metadataDescriptionFallback
  || projected24246TokenizedWithFallback.summary !== metadataDescriptionFallback) {
  throw new Error("Tender 24246: gültiger Metadata-Fallback wurde nach verworfenen tokenisierten Handbuchfragmenten nicht verwendet");
}
const projectedMeaningfulScopeArray = projectPublicTenderRecord({
  structured: {
    summary: "## Bekanntmachung",
    decision_relevant: {
      scope: ["Lieferung von Schulungsmaterial", "Einrichtung und Wartung"],
    },
  },
});
if (projectedMeaningfulScopeArray.description !== "Lieferung von Schulungsmaterial Einrichtung und Wartung"
  || projectedMeaningfulScopeArray.summary !== projectedMeaningfulScopeArray.description) {
  throw new Error("Sinnvolle strukturierte Summary-Phrasen wurden nicht als gemeinsamer Fallback projiziert");
}
if (normalizePublicDisplayCandidate("94469 Deggendorf Bayern Karte anschauen Hinweis: service.bund.de ist nur die Veröffentlichungsplattform für Ausschreibungen") !== null) {
  throw new Error("Service-Bund-Footer wurde als Standort akzeptiert");
}
if (normalizePublicDisplayCandidate("Öffentliche Ausschreibung für Bauleistungen") !== "Öffentliche Ausschreibung für Bauleistungen") {
  throw new Error("Gültiger deutscher Kandidat wurde verändert");
}
const compactHeadingFallback = "Vergabeverfahren für Bauleistungen in Mainz";
if (pickValidatedPublicCandidate("##Kurzinfo", "##Bekanntmachung", "-", compactHeadingFallback) !== compactHeadingFallback
  || projectPublicDisplayFields({ summary: ["##Kurzinfo", compactHeadingFallback] }).summary !== compactHeadingFallback) {
  throw new Error("Validierter Fallback wählt keinen gültigen Kandidaten");
}
const sourceBackedDescription = "Die Lieferung und Montage umfasst neue Fenster für die Grundschule.";
const sourceBackedEvidence = `Leistungsumfang: ${sourceBackedDescription}`;
if (pickSourceBackedPublicCandidate(
  sourceBackedEvidence,
  "## Kurzinfo",
  "Eine nicht belegte, aber formal saubere Beschreibung.",
  sourceBackedDescription,
) !== sourceBackedDescription) {
  throw new Error("Ungueltige oder nicht quellengestuetzte Kandidaten blockieren keinen spaeteren belegten Summary-Fallback");
}
if (pickSourceBackedPublicCandidate(sourceBackedEvidence, undefined, "## Bekanntmachung") !== "") {
  throw new Error("Leere oder ungueltige Metadaten duerfen nicht zu unvalidiertem Beschreibungstext fuehren");
}
if (pickValidatedPublicCandidate("Anmelden", "Dokumentierte Bauleistungen in Mainz") !== "Dokumentierte Bauleistungen in Mainz"
  || pickValidatedPublicCandidate("Formblatt 1", "Die Stadt beauftragt die Ausführung von Wegebauarbeiten im öffentlichen Raum.") !== cleanText) {
  throw new Error("Ungültiger kurzer Summary-Kandidat blockiert keinen gültigen Fallback");
}
if (pickValidatedPublicClient("Anmelden erforderlich, um Zugriff zu erhalten", "Stadt Mainz") !== "Stadt Mainz") {
  throw new Error("Validierter Auftraggeber-Fallback wählt keinen gültigen Kandidaten");
}
if (pickValidatedPublicLocationForTender("Erneuerung Energiezentrale in Bautzen", "Stadt Bautzen", "Erneuerung Energiezentrale in Bautzen") !== "") {
  throw new Error("Ausschreibungstitel wurde als Standort übernommen");
}
if (pickValidatedPublicLocationForTender("Messung in Bonn", "Bundesministerium", "53113 Bonn zu richten.") !== "") {
  throw new Error("Postalische Anweisung wurde als Standort übernommen");
}
if (pickValidatedPublicLocationForTender("Wetterwarte Görlitz", "Bundesrepublik Deutschland, Deutscher Wetterdienst", "Deutscher Wetterdienst") !== "") {
  throw new Error("Auftraggeber wurde als Standort übernommen");
}
if (pickValidatedPublicLocationForTender("Erneuerung Energiezentrale in Bautzen", "Stadt Bautzen", "Erneuerung Energiezentrale in Bautzen", "02625 Bautzen") !== "02625 Bautzen") {
  throw new Error("Ungültiger erster Standortkandidat blockiert keinen gültigen Fallback");
}
if (pickValidatedPublicLocationForTender("Schließanlage Joseph Beuys Gesamtschule", "Stadtwerke Bonn", "Ort:", "Köln") !== "Köln") {
  throw new Error("Nacktes Standort-Label blockiert keinen gültigen Fallback");
}
if (pickValidatedPublicLocation("Trier") !== "Trier" || pickValidatedPublicLocation("65510 Idstein") !== "65510 Idstein") {
  throw new Error("Gültige Standort-Werte wurden fälschlich verworfen");
}
for (const invalidLocation of [
  "00023 Anzahl Lose",
  "85435 NUTS-3-Code",
  "Ort der Leistungserbringung ist Dessau-Roßlau. 6.",
  "94469 Deggendorf Bayern Karte anschauen Hinweis: service.bund.de",
  "hat die Postleitzahl 30625.",
  "Postleitzahl 30625",
  ".",
  "..", "....", "..... …", ". . .",
  "...",
  "…",
  "Ort",
  "Ort:",
  "Standort:",
  "Stadt",
  "Land",
  "Region",
  "PLZ",
  "Ausführungszeitraum:",
  "80331 Ort",
  "42285 Land",
]) {
  if (pickValidatedPublicLocation(invalidLocation) !== "") {
    throw new Error(`Ungültiger Standort wurde akzeptiert: ${invalidLocation}`);
  }
}
const postalCodeFallbackFacts = extractPublicPortalFacts("Der Leistungsort hat die Postleitzahl 30625.");
const postalCodeFallbackProjection = projectPublicDisplayFields({
  location: [postalCodeFallbackFacts.location, "30625"],
});
if (postalCodeFallbackFacts.location !== null || postalCodeFallbackProjection.location !== "30625") {
  throw new Error("Postleitzahl-Fallbackphrase wurde als Standort angezeigt statt den belegten Postleitzahlwert zu verwenden");
}
if (pickValidatedPublicLocation("00023 NUTS-3-Code", "55116 Mainz") !== "55116 Mainz") {
  throw new Error("Standort-Fallback wählt keinen gültigen Kandidaten");
}
if (pickValidatedPublicLocation("Alle Ausschreibungen", "55116 Mainz") !== "55116 Mainz") {
  throw new Error("Ungültiger kurzer Standort-Kandidat blockiert keinen gültigen Fallback");
}
// evergabe-nrw klebt den Folge-Label-Wortlaut direkt an den Ortswert.
if (pickValidatedPublicLocation("Ort: Wuppertal Fristen") !== "Wuppertal") {
  throw new Error("Angeklebtes Portal-Label (Fristen) wurde nicht vom Standort abgestreift");
}
if (pickValidatedPublicLocation("Ort: Essen Sonstiges:") !== "Essen") {
  throw new Error("Angeklebtes Portal-Label (Sonstiges:) wurde nicht vom Standort abgestreift");
}
if (pickValidatedPublicLocation("07999 Postanschrift", "50667 Köln") !== "50667 Köln") {
  throw new Error("Portal-Adressblock (nur PLZ nach Label-Abstreifen) wurde als Standort akzeptiert oder blockierte den Fallback");
}
// Label-Komposita ("Ausführungsfristen", "Leistungsbeschreibung") — nach dem
// Abstreifen bleibt nur die PLZ, der Wert ist Junk und wird verworfen; mit
// echtem Ortsnamen bleibt der Ort erhalten. Produktion: "57080 Ausführungsfristen".
if (pickValidatedPublicLocation("57080 Ausführungsfristen") !== "") {
  throw new Error("Angeklebtes Label-Kompositum (Ausführungsfristen) wurde als Standort akzeptiert");
}
if (pickValidatedPublicLocation("Ort: Köln Ausführungsfristen") !== "Köln"
  || pickValidatedPublicLocation("42285 Leistungsbeschreibung") !== ""
  || pickValidatedPublicLocation("80331 Teilnahmebedingungen") !== ""
  || pickValidatedPublicLocation("10115 Zusatzinformationen") !== "") {
  throw new Error("Label-Kompositum wurde nicht vom Standort abgestreift oder zerstörte den echten Ort");
}
const compoundGluedProjection = projectPublicDisplayFields({ location: ["57080 Ausführungsfristen"] });
if (compoundGluedProjection.location !== null && compoundGluedProjection.location !== "") {
  throw new Error("Projektion übernimmt Label-Kompositum in das Anzeige-Standortfeld");
}
const gluedLabelProjection = projectPublicDisplayFields({ location: ["Ort: Wuppertal Fristen"] });
if (gluedLabelProjection.location !== "Wuppertal") {
  throw new Error("Projektion übernimmt angeklebtes Portal-Label in das Anzeige-Standortfeld");
}
// Bereinigung angeklebter Labels darf gültige Standorte nicht beschädigen.
if (pickValidatedPublicLocation("Freiburg im Breisgau") !== "Freiburg im Breisgau"
  || pickValidatedPublicLocation("Land Brandenburg") !== "Land Brandenburg"
  || pickValidatedPublicLocation("80798 München Teilnahmebedingungen") !== "80798 München") {
  throw new Error("Label-Tail-Bereinigung zerstört gültige Standort-Werte");
}
// Angeklebte Kontaktblöcke MIT Wert: Label+Wert-Anhang wird abgeschnitten,
// der echte Ort bleibt als Kopf stehen.
if (pickValidatedPublicLocation("Wuppertal Telefon: 0202 123456") !== "Wuppertal") {
  throw new Error("Angeklebter Telefon-Anhang wurde nicht vom Standort abgeschnitten");
}
if (pickValidatedPublicLocation("Essen Ansprechpartner Herr Dudek") !== "Essen") {
  throw new Error("Angeklebter Ansprechpartner-Anhang wurde nicht vom Standort abgeschnitten");
}
if (pickValidatedPublicLocation("Wuppertal Postanschrift 07999") !== "Wuppertal") {
  throw new Error("Angeklebter Postanschrift-Block wurde nicht vom Standort abgeschnitten");
}
// Prosa-Lieferadressblock mit Kontakt-Glue ist kein Standort (Feld bleibt leer
// und fällt auf den nächsten Kandidaten zurück), gültige Werte bleiben unberührt.
if (pickValidatedPublicLocation(
  "Die Lieferung / Ausführung wird erbeten an folgende Firma: ITO Möbeltransport GmbH Damaschkestraße 31 28307 Bremen Telefon: 421 486910 E-Mail: info@ito-movers.de",
  "Berlin, 10557",
) !== "Berlin, 10557") {
  throw new Error("Lieferadress-Prosa wurde nicht als Standort verworfen oder blockierte den Fallback");
}
if (pickValidatedPublicLocation("Berlin, 10557") !== "Berlin, 10557") {
  throw new Error("Gültiger Standort mit PLZ wurde beschädigt");
}
const portalActionLabels = ["Login", "Log in", "Sign in", "Anmeldung", "Registrieren", "Registrierung"];
for (const label of portalActionLabels) {
  const projectedLabelFallback = projectPublicDisplayFields({
    summary: [label, cleanText],
    location: [label, "55116 Mainz"],
  });
  if (normalizePublicDisplayCandidate(label) !== null
    || pickValidatedPublicCandidate(label, cleanText) !== cleanText
    || pickValidatedPublicLocation(label, "55116 Mainz") !== "55116 Mainz"
    || projectedLabelFallback.summary !== cleanText
    || projectedLabelFallback.location !== "55116 Mainz") {
    throw new Error(`Portalaktion wurde als Zusammenfassung/Standort akzeptiert oder blockiert den Fallback: ${label}`);
  }
}
// Glued Markdown-Heading-Reste mitten im Fließtext ("… 4200 m ##Erstellen der
// Werk- und Montageplanung") werden repariert statt den Kandidaten zu
// verwerfen — reine `##`-Zeilen und reine `##`-Werte fallen weiter durch.
const gluedHeadingPrefix = "Sanierung des Gebäudes, wesentliche Ausführungsarbeiten sind: - 3 ASP für Heizung und Raumlufttechnik - Datenleitung ca. 7000 m";
const gluedHeadingSuffix = "Erstellen der Werk- und Montageplanung - optional: Wartungsvertrag (wird nach Abnahme gesondert beauftragt)";
const gluedHeadingRepaired = `${gluedHeadingPrefix} ${gluedHeadingSuffix}`;
for (const gluedVariant of [
  `${gluedHeadingPrefix} ##${gluedHeadingSuffix}`,
  `${gluedHeadingPrefix} \\#\\#${gluedHeadingSuffix}`,
]) {
  const normalizedGlued = normalizePublicDisplayCandidate(gluedVariant);
  if (normalizedGlued !== gluedHeadingRepaired) {
    throw new Error(`Klebender Markdown-Heading-Rest wurde nicht repariert: ${JSON.stringify(normalizedGlued)}`);
  }
}
// Heading-Rest mit Leerzeichen ("m ## Erstellen …") bleibt unter der
// bestehenden Inline-Heading-Logik verworfen und blockiert keinen Fallback.
if (normalizePublicDisplayCandidate(`${gluedHeadingPrefix} ## ${gluedHeadingSuffix}`) !== null) {
  throw new Error("Inline-Heading mit Leerzeichen wurde nicht mehr verworfen");
}
if (normalizePublicDisplayCandidate("Entwicklung in C# und TypeScript mit React") === null) {
  throw new Error("C#-Prosa wurde durch die Heading-Rest-Reparatur beschädigt");
}
const gluedHeadingProjection = projectPublicDisplayFields({
  title: "Sanierung Otfried-Müller-Haus",
  summary: [`${gluedHeadingPrefix} ##${gluedHeadingSuffix}`, cleanText],
});
if (gluedHeadingProjection.summary !== gluedHeadingRepaired) {
  throw new Error("Klebender Heading-Rest blockierte die Zusammenfassung oder den Fallback");
}
const inlineMarkdownCandidates = [
  "[Lieferung von Schulungsmaterial](https://example.test)",
  "**Lieferung von Schulungsmaterial**",
  "*Lieferung von Schulungsmaterial*",
  "`Lieferung von Schulungsmaterial`",
];
for (const markdownCandidate of inlineMarkdownCandidates) {
  const projectedMarkdownFallback = projectPublicDisplayFields({
    summary: [markdownCandidate, cleanText],
    location: [markdownCandidate, "55116 Mainz"],
  });
  if (normalizePublicDisplayCandidate(markdownCandidate) !== null
    || pickValidatedPublicCandidate(markdownCandidate, cleanText) !== cleanText
    || pickValidatedPublicLocation(markdownCandidate, "55116 Mainz") !== "55116 Mainz"
    || projectedMarkdownFallback.summary !== cleanText
    || projectedMarkdownFallback.location !== "55116 Mainz") {
    throw new Error(`Inline-Markdown wurde als Zusammenfassung/Standort akzeptiert oder blockiert den Fallback: ${markdownCandidate}`);
  }
}
const genuineRegistrationProse = "Die Bieter registrieren sich vor Teilnahme am Vergabeverfahren; ausgeschrieben ist die Lieferung von Schulungsmaterial.";
if (normalizePublicDisplayCandidate(genuineRegistrationProse) !== genuineRegistrationProse) {
  throw new Error("Legitime deutsche Ausschreibungsprosa mit Registrierungsbezug wurde als Portalaktion verworfen");
}
if (normalizePublicDisplayCandidate("Auftraggeber / Ausschreibende Stelle Stadt Mainz") !== "Auftraggeber / Ausschreibende Stelle Stadt Mainz") {
  throw new Error("Gültiger Beschreibungstext wurde unerwartet verändert");
}
const normalizedMeta = readPublicTenderMeta({
  client: "Auftraggeber / Ausschreibende Stelle Stadt Mainz",
  location: "Erfüllungsort: 55116 Mainz",
  description: cleanText,
  descriptionMarkdown: "## Ungeprüfte Beschreibung",
}, { title: "Sanierung in Mainz", source: "dtvp" });
if (normalizedMeta.client !== "Stadt Mainz" || normalizedMeta.location !== "55116 Mainz" || normalizedMeta.description !== cleanText) {
  throw new Error("Öffentliche Metadaten wurden nicht einheitlich normalisiert");
}
if (normalizedMeta.descriptionMarkdown !== "") {
  throw new Error("Ungeprüftes Meta-Markdown wurde übernommen");
}

const surfaceFixture = {
  metadataDescription: "- Verfahren - - - Lose - Ergebnisse - Verträge - - - -",
  structuredSummary: "Sanierung der Turnhalle in Mainz",
  metadataLocation: "##",
  structuredLocation: "55116 Mainz",
};
const listSurface = {
  description: pickValidatedPublicCandidate(surfaceFixture.metadataDescription, surfaceFixture.structuredSummary),
  location: pickValidatedPublicCandidate(surfaceFixture.metadataLocation, surfaceFixture.structuredLocation),
};
const modalSurface = {
  description: pickValidatedPublicCandidate(surfaceFixture.metadataDescription, surfaceFixture.structuredSummary),
  location: pickValidatedPublicCandidate(surfaceFixture.metadataLocation, surfaceFixture.structuredLocation),
};
const detailSurface = {
  description: pickValidatedPublicCandidate(surfaceFixture.structuredSummary, surfaceFixture.metadataDescription),
  location: pickValidatedPublicCandidate(surfaceFixture.structuredLocation, surfaceFixture.metadataLocation),
};
if (JSON.stringify(listSurface) !== JSON.stringify(modalSurface)
  || JSON.stringify(modalSurface) !== JSON.stringify(detailSurface)) {
  throw new Error("Listenansicht, Modal und Detailseite wählen keine konsistenten Anzeige-Fallbacks");
}

const projectedDisplay = projectPublicDisplayFields({
  title: ["## Bekanntmachung", "Erneuerung Energiezentrale in Bautzen"],
  client: ["Anmelden erforderlich, um Zugriff zu erhalten", "Stadt Bautzen"],
  location: ["Erneuerung Energiezentrale in Bautzen", "02625 Bautzen"],
  summary: ["- Verfahren - - - Lose - Ergebnisse - Verträge - - - -", "Dokumentierte Bauleistungen in Bautzen"],
  descriptionMarkdown: ["## Ungeprüft", "- **Zusammenfassung:** Dokumentierte Bauleistungen in Bautzen"],
});
if (projectedDisplay.title !== "Erneuerung Energiezentrale in Bautzen"
  || projectedDisplay.client !== "Stadt Bautzen"
  || projectedDisplay.location !== "02625 Bautzen"
  || projectedDisplay.summary !== "Dokumentierte Bauleistungen in Bautzen"
  || projectedDisplay.description !== "Dokumentierte Bauleistungen in Bautzen"
  || projectedDisplay.descriptionMarkdown !== "- **Zusammenfassung:** Dokumentierte Bauleistungen in Bautzen") {
  throw new Error("Gemeinsame öffentliche Anzeigeprojektion verwirft ungültige Kandidaten nicht konsistent");
}

const titleAwareProjection = projectPublicDisplayFields({
  title: "Sanierung der Kl&#228;ranlage in Mainz",
  summary: ["  SANIERUNG   DER KLÄRANLAGE IN MAINZ  ", cleanText],
});
const titleOnlyProjection = projectPublicDisplayFields({
  title: "Sanierung der Kläranlage in Mainz",
  summary: "SANIERUNG DER KLÄRANLAGE IN MAINZ",
});
if (titleAwareProjection.summary !== cleanText || titleOnlyProjection.summary !== null) {
  throw new Error("Titelgleiche Zusammenfassungen werden nicht verworfen oder blockieren keinen gültigen Fallback");
}

if (pickValidatedPublicCandidate("- - -", "Dokumentierte Bauleistungen in Mainz") !== "Dokumentierte Bauleistungen in Mainz") {
  throw new Error("Ein nach Bereinigung leerer Kandidat blockiert keinen gültigen Fallback");
}
if (pickValidatedPublicCandidate("\u00ad", "Dokumentierte Bauleistungen in Mainz") !== "Dokumentierte Bauleistungen in Mainz") {
  throw new Error("Ein nach Normalisierung leerer Kandidat blockiert keinen gültigen Fallback");
}
if (pickPublicTenderDescription({ rawText: "Nur internes Analyse-Korpus ohne öffentliche Freigabe" }) !== "") {
  throw new Error("Internes raw_text wurde als öffentlicher Beschreibungskandidat verwendet");
}

const sharedTenderSource = {
  title: "Sanierung der Turnhalle in Mainz",
  metadata: JSON.stringify({
    description: "## Bekanntmachung",
    client: "Anmelden erforderlich, um Zugriff zu erhalten",
    city: "##",
  }),
  structured: JSON.stringify({
    summary: "Dokumentierte Bauleistungen in Mainz",
    hardFacts: { buyer: "Stadt Mainz", location: "55116 Mainz" },
  }),
};
const recordListSurface = projectPublicTenderRecord(sharedTenderSource);
const recordModalSurface = projectPublicDisplayFields({
  title: sharedTenderSource.title,
  client: ["Anmelden erforderlich, um Zugriff zu erhalten", "Stadt Mainz"],
  location: ["##", "55116 Mainz"],
  summary: ["## Bekanntmachung", "Dokumentierte Bauleistungen in Mainz"],
});
const recordDetailSurface = projectPublicTenderRecord(sharedTenderSource);
const projectedSurfaces = [recordListSurface, recordModalSurface, recordDetailSurface];
if (projectedSurfaces.some((surface) => JSON.stringify(surface) !== JSON.stringify(projectedSurfaces[0]))) {
  throw new Error("Listenansicht, Modal und SSR nutzen nicht dieselbe öffentliche Projektion");
}
if (projectedSurfaces[0].client !== "Stadt Mainz"
  || projectedSurfaces[0].location !== "55116 Mainz"
  || projectedSurfaces[0].description !== "Dokumentierte Bauleistungen in Mainz") {
  throw new Error("Verschachtelte/JSON-stringifizierte Structured-Daten wurden nicht projiziert");
}

const historicalAccessSummary = "Für „Praxistage im Ökolandbau“ sind aktuell nur die öffentlich sichtbaren Verfahrensdaten verfügbar. Öffentlich sichtbar sind: Auftraggeber: Ministerium für Landwirtschaft, Weinbau, Umwelt und Forsten; Verfahren: zugänglich..; Angebotsfrist: 08.08.2026 23:59; Leistungsort: Mainz; Leistungsumfang: Durchführung von Praxistagen. Die vollständige Leistungsbeschreibung und die Vergabeunterlagen sind auf dem Quellportal erst nach Teilnahme am Verfahren zugänglich.";
const normalizedHistoricalAccessSummary = normalizePublicDisplayCandidate(historicalAccessSummary);
if (!normalizedHistoricalAccessSummary
  || normalizedHistoricalAccessSummary.includes("Verfahren: zugänglich")
  || normalizedHistoricalAccessSummary.includes("zugänglich..")
  || !normalizedHistoricalAccessSummary.includes("Auftraggeber: Ministerium für Landwirtschaft, Weinbau, Umwelt und Forsten")
  || !normalizedHistoricalAccessSummary.includes("Angebotsfrist: 08.08.2026 23:59")
  || !normalizedHistoricalAccessSummary.includes("Leistungsort: Mainz")
  || !normalizedHistoricalAccessSummary.includes("Leistungsumfang: Durchführung von Praxistagen")
  || !normalizedHistoricalAccessSummary.includes("Die vollständige Leistungsbeschreibung")) {
  throw new Error("Historischer Zugangstext wurde nicht eng und faktenwahrend normalisiert");
}
const projectedHistoricalAccess = projectPublicDisplayFields({ summary: historicalAccessSummary });
if (!projectedHistoricalAccess.summary || projectedHistoricalAccess.summary.includes("Verfahren: zugänglich")) {
  throw new Error("Gemeinsame Anzeigeprojektion liefert weiterhin ein ungültiges Zugangsverfahren");
}
const accessFallbackWithoutProcedure = "Für „Sanierung in Mainz“ sind aktuell nur die öffentlich sichtbaren Verfahrensdaten verfügbar. Öffentlich sichtbar sind: Auftraggeber: Stadt Mainz; Angebotsfrist: 03.08.2026 08:00; Leistungsort: 55116 Mainz; Leistungsumfang: Sanierung der Turnhalle. Die vollständige Leistungsbeschreibung und die Vergabeunterlagen sind auf dem Quellportal erst nach Teilnahme am Verfahren zugänglich.";
if (!normalizePublicDisplayCandidate(accessFallbackWithoutProcedure)) {
  throw new Error("Gültiger Access-Fallback ohne Verfahren wurde verworfen");
}
const accessFallbackWithProcedure = accessFallbackWithoutProcedure.replace("Angebotsfrist:", "Verfahren: Offenes Verfahren; Angebotsfrist:");
if (!normalizePublicDisplayCandidate(accessFallbackWithProcedure)?.includes("Verfahren: Offenes Verfahren")) {
  throw new Error("Gültiges offenes Verfahren wurde aus dem Access-Fallback entfernt");
}
const accessFallbackWithPortalProcedure = accessFallbackWithoutProcedure.replace(
  "Angebotsfrist:",
  "Verfahren: Offenes Verfahren (sangaben); Angebotsfrist:",
);
const normalizedAccessFallbackWithPortalProcedure = normalizePublicDisplayCandidate(accessFallbackWithPortalProcedure);
if (!normalizedAccessFallbackWithPortalProcedure
  || !normalizedAccessFallbackWithPortalProcedure.includes("Verfahren: Offenes Verfahren")
  || normalizedAccessFallbackWithPortalProcedure.includes("sangaben")) {
  throw new Error("Bekanntes Portalfragment im Access-Fallback wurde nicht entfernt");
}
const accessFallbackWithTruncatedProcedure = accessFallbackWithoutProcedure.replace(
  "Angebotsfrist:",
  "Verfahren: Verhandlungsverfahren mit; Angebotsfrist:",
);
const normalizedAccessFallbackWithTruncatedProcedure = normalizePublicDisplayCandidate(accessFallbackWithTruncatedProcedure);
if (!normalizedAccessFallbackWithTruncatedProcedure
  || !normalizedAccessFallbackWithTruncatedProcedure.includes("Verfahren: Verhandlungsverfahren")
  || normalizedAccessFallbackWithTruncatedProcedure.includes("Verfahren: Verhandlungsverfahren mit")) {
  throw new Error("Abgeschnittenes Verfahren wurde im Access-Fallback nicht auf den Fakten-Basiswert reduziert");
}

const repairedAccessFields = repairPublicDescriptionFields({
  description: historicalAccessSummary,
  summary: historicalAccessSummary,
});
const repairedDescription = repairedAccessFields.record.description;
const repairedSummary = repairedAccessFields.record.summary;
if (typeof repairedDescription !== "string"
  || typeof repairedSummary !== "string"
  || repairedDescription.includes("Verfahren: zugänglich")
  || repairedSummary.includes("zugänglich..")) {
  throw new Error("Backfill repariert den historischen Zugangs-Text nicht faktenwahrend");
}
const unchangedPublicFields = repairPublicDescriptionFields({
  description: "Offenes Verfahren",
  summary: "Die Stadt beauftragt die Ausführung von Wegebauarbeiten im öffentlichen Raum.",
});
if (unchangedPublicFields.descriptionChanged || unchangedPublicFields.summaryChanged
  || unchangedPublicFields.record.description !== "Offenes Verfahren"
  || unchangedPublicFields.record.summary !== cleanText) {
  throw new Error("Backfill überschreibt gültige öffentliche Felder unnötig");
}
const summaryFallback = repairPublicDescriptionFields({
  description: "## Bekanntmachung",
  summary: "Dokumentierte Bauleistungen in Mainz",
});
if (!summaryFallback.descriptionChanged
  || summaryFallback.record.description !== "Dokumentierte Bauleistungen in Mainz"
  || summaryFallback.record.summary !== "Dokumentierte Bauleistungen in Mainz") {
  throw new Error("Backfill verwendet keinen gültigen Summary-Fallback");
}
const displayFactRepair = repairPublicDescriptionFields({
  client: "Anmelden erforderlich, um Zugriff zu erhalten",
  buyer: "Stadt Mainz",
  location: "##",
  city: "55116 Mainz",
  hard_facts: {
    buyer: "##",
    client: "Stadt Mainz",
    location: "##",
    city: "55116 Mainz",
  },
}, [], "Sanierung der Grundschule Mainz", "Stadt Mainz", {
  client: ["Stadt Mainz"],
  location: ["55116 Mainz"],
});
const displayFactRepairAgain = repairPublicDescriptionFields(
  displayFactRepair.record,
  [],
  "Sanierung der Grundschule Mainz",
  "Stadt Mainz",
  { client: ["Stadt Mainz"], location: ["55116 Mainz"] },
);
if (displayFactRepair.record.client !== "Stadt Mainz"
  || displayFactRepair.record.location !== "55116 Mainz"
  || (displayFactRepair.record.hard_facts as { buyer: string; location: string }).buyer !== "Stadt Mainz"
  || (displayFactRepair.record.hard_facts as { buyer: string; location: string }).location !== "55116 Mainz"
  || !displayFactRepair.clientChanged
  || !displayFactRepair.locationChanged
  || displayFactRepairAgain.clientChanged
  || displayFactRepairAgain.locationChanged) {
  throw new Error("Backfill bereinigt ungültige Auftraggeber-/Standortwerte nicht fallback-validiert und idempotent");
}
const checkboxBackfill = repairPublicDescriptionFields({
  description: subcontractorCheckboxFormFragment,
  summary: subcontractorCheckboxFormFragment,
}, [legitimateSubcontractorProse], "Erneuerung der Energiezentrale in Bautzen", "Stadt Bautzen");
const checkboxBackfillAgain = repairPublicDescriptionFields(
  checkboxBackfill.record,
  [legitimateSubcontractorProse],
  "Erneuerung der Energiezentrale in Bautzen",
  "Stadt Bautzen",
);
const oldCheckboxMarkdown = buildTenderDescriptionMarkdown({ summary: "Die bisherige öffentliche Zusammenfassung bleibt bestehen." });
const generatedCheckboxMarkdown = buildTenderDescriptionMarkdown({ summary: legitimateSubcontractorProse });
const repairedCheckboxMarkdown = selectPublicDescriptionMarkdown(
  { descriptionMarkdown: oldCheckboxMarkdown },
  generatedCheckboxMarkdown,
  checkboxBackfill.descriptionChanged || checkboxBackfill.summaryChanged,
);
const secondPassCheckboxMarkdown = selectPublicDescriptionMarkdown(
  { descriptionMarkdown: repairedCheckboxMarkdown },
  buildTenderDescriptionMarkdown({ summary: legitimateSubcontractorProse }),
  checkboxBackfillAgain.descriptionChanged || checkboxBackfillAgain.summaryChanged,
);
if (!checkboxBackfill.descriptionChanged
  || !checkboxBackfill.summaryChanged
  || checkboxBackfill.record.description !== legitimateSubcontractorProse
  || checkboxBackfill.record.summary !== legitimateSubcontractorProse
  || checkboxBackfillAgain.descriptionChanged
  || checkboxBackfillAgain.summaryChanged
  || repairedCheckboxMarkdown !== generatedCheckboxMarkdown
  || secondPassCheckboxMarkdown !== repairedCheckboxMarkdown) {
  throw new Error("Checkbox-Backfill übernimmt den gültigen Fallback samt Markdown nicht idempotent");
}

const repairTitle = "Sanierung der Kläranlage in Mainz";
const richMetadataDescription = "Die Kläranlage wird umfassend saniert und die technische Ausrüstung erneuert.";
const titleEchoProjection = projectPublicTenderRecord({
  title: repairTitle,
  metadata: { description: richMetadataDescription },
  structured: { summary: "SANIERUNG DER KLÄRANLAGE IN MAINZ" },
});
const repairedTitleEcho = repairPublicDescriptionFields(
  { summary: "SANIERUNG DER KLÄRANLAGE IN MAINZ" },
  [titleEchoProjection.description ?? ""],
  repairTitle,
);
const preservedMetadataDescription = repairPublicDescriptionFields(
  { description: richMetadataDescription },
  [titleEchoProjection.description ?? ""],
  repairTitle,
);
const removedTitleEcho = repairPublicDescriptionFields({
  description: "Sanierung der Kläranlage in Mainz",
  summary: " SANIERUNG   DER KLÄRANLAGE IN MAINZ ",
}, [], repairTitle);
if (titleEchoProjection.description !== richMetadataDescription
  || repairedTitleEcho.record.summary !== richMetadataDescription
  || !repairedTitleEcho.summaryChanged
  || preservedMetadataDescription.descriptionChanged
  || preservedMetadataDescription.record.description !== richMetadataDescription
  || "description" in removedTitleEcho.record
  || "summary" in removedTitleEcho.record
  || !removedTitleEcho.descriptionChanged
  || !removedTitleEcho.summaryChanged) {
  throw new Error("Backfill ersetzt Titel-Echos nicht mit validen öffentlichen Fallbacks bzw. entfernt sie nicht ohne Fallback");
}

const existingCanonicalMarkdown = buildTenderDescriptionMarkdown({ summary: "Bisherige kanonische Markdown-Beschreibung." });
const generatedCanonicalMarkdown = buildTenderDescriptionMarkdown({ summary: "Aktualisierte kanonische Markdown-Beschreibung." });
if (selectPublicDescriptionMarkdown(
  { descriptionMarkdown: existingCanonicalMarkdown },
  generatedCanonicalMarkdown,
  false,
) !== existingCanonicalMarkdown) {
  throw new Error("Unveränderte öffentliche Felder überschreiben kein vorhandenes kanonisches Markdown");
}
if (selectPublicDescriptionMarkdown(
  { descriptionMarkdown: existingCanonicalMarkdown },
  generatedCanonicalMarkdown,
  summaryFallback.descriptionChanged || summaryFallback.summaryChanged,
) !== generatedCanonicalMarkdown) {
  throw new Error("Reparierte öffentliche Felder aktualisieren das kanonische Markdown nicht");
}
for (const invalidMarkdown of [undefined, "## Ungeprüfte Beschreibung"]) {
  if (selectPublicDescriptionMarkdown(
    { descriptionMarkdown: invalidMarkdown },
    generatedCanonicalMarkdown,
    false,
  ) !== generatedCanonicalMarkdown) {
    throw new Error("Fehlendes oder ungültiges Markdown wird nicht kanonisch neu generiert");
  }
}
if (!shouldSyncPublicDescriptionBackfillMeili(false, true)
  || shouldSyncPublicDescriptionBackfillMeili(true, true)
  || shouldSyncPublicDescriptionBackfillMeili(false, false)) {
  throw new Error("Expliziter Meilisearch-Sync wird nicht unabhängig von Änderungen oder im Dry-Run korrekt ausgewertet");
}

const markdown = buildTenderDescriptionMarkdown({
  client: "Stadt [Mainz]",
  procedure: "Offenes Verfahren",
  deadline: "03.08.2026 08:00",
  location: "55116 Mainz",
  value: "100.000 EUR",
  duration: "24 Monate",
  reference: "AZ-42",
  summary: "Softwareentwicklung [mit Link](https://example.test)",
  requirements: ["Referenzen", "Zertifikat"],
  awardCriteria: [{ criterion: "Preis", weight: 70 }],
  cpv: ["72200000-7"],
});
if (!markdown.includes("- **Auftraggeber:** Stadt \\[Mainz\\]")) {
  throw new Error("Markdown-Werte werden nicht sicher escaped");
}
if (markdown.includes("](https://example.test)")) {
  throw new Error("Markdown-Beschreibung lässt dynamische Links zu");
}
if (!isCanonicalPublicDescriptionMarkdown(markdown)) {
  throw new Error("Generiertes Markdown wird nicht als kanonische Anzeige erkannt");
}
const dynamicMarkdown = buildTenderDescriptionMarkdown({
  client: "Stadt < 5",
  summary: "Softwareentwicklung [mit Link](https://example.test)",
  reference: "AZ-42\n- **Eingeschleuste Liste:** ja",
  requirements: ["<script>alert(1)</script>"],
});
if (!dynamicMarkdown.includes("Stadt \\< 5")
  || dynamicMarkdown.includes("](https://example.test)")
  || dynamicMarkdown.includes("<script")
  || dynamicMarkdown.includes("\n- **Eingeschleuste Liste:**")
  || dynamicMarkdown.includes("Eingeschleuste Liste")
  || !isCanonicalPublicDescriptionMarkdown(dynamicMarkdown)) {
  throw new Error("Dynamische Fakten dürfen kein HTML, keinen Link und keinen zusätzlichen Markdown-Listenblock erzeugen");
}
if (!hasCanonicalPublicDescriptionSection(markdown, "Auftraggeber")
  || hasCanonicalPublicDescriptionSection("## Ungeprüft", "Auftraggeber")
  || hasCanonicalPublicDescriptionSection(markdown, "Unbekannt")) {
  throw new Error("Doppelte Key-Facts werden nur bei kanonischen Markdown-Abschnitten erkannt");
}
const filteredRequirementMarkdown = buildTenderDescriptionMarkdown({
  summary: cleanText,
  requirements: [
    serviceBundPdfTemplateFragment,
    serviceBundOfferSubmissionOptionFragment,
    serviceBundOfferSubmissionTemplateFragment,
    "Formblatt 1 ist mit dem Angebot einzureichen.",
    "Mindestens drei vergleichbare Referenzen sind mit dem Angebot vorzulegen.",
  ],
});
if (filteredRequirementMarkdown.includes(serviceBundPdfTemplateFragment)
  || filteredRequirementMarkdown.includes(serviceBundOfferSubmissionOptionFragment)
  || filteredRequirementMarkdown.includes(serviceBundOfferSubmissionTemplateFragment)
  || !filteredRequirementMarkdown.includes("Formblatt 1 ist mit dem Angebot einzureichen.")
  || !filteredRequirementMarkdown.includes("Mindestens drei vergleichbare Referenzen sind mit dem Angebot vorzulegen.")
  || !isCanonicalPublicDescriptionMarkdown(filteredRequirementMarkdown)) {
  throw new Error("Beschreibung-Markdown filtert Service-Bund-Fragmente nicht, oder verwirft gültige Form-/Anforderungswerte");
}
const escapedMarkdown = buildTenderDescriptionMarkdown({ client: "Stadt < 5 `A` ~~B~~" });
if (!escapedMarkdown.includes("Stadt \\< 5 \\`A\\` \\~\\~B\\~\\~")
  || !isCanonicalPublicDescriptionMarkdown(escapedMarkdown)) {
  throw new Error("Markdown-Sonderzeichen werden nicht sicher und kanonisch escaped");
}
const oddEscapeMarkdown = buildTenderDescriptionMarkdown({ client: "Stadt * Mainz" });
if (!oddEscapeMarkdown.includes("Stadt \\* Mainz") || !isCanonicalPublicDescriptionMarkdown(oddEscapeMarkdown)) {
  throw new Error("Builder-erzeugtes Markdown mit ungeradem Escape-Backslash wurde verworfen");
}
const evenEscapeMarkdown = String.raw`- **Zusammenfassung:** \\*ungeprüfte Formatierung\\*`;
if (isCanonicalPublicDescriptionMarkdown(evenEscapeMarkdown)) {
  throw new Error("Gerade Backslash-Folge wurde fälschlich als Escape vor Markdown-Emphasis akzeptiert");
}
if (isCanonicalPublicDescriptionMarkdown("## Ungeprüfte Beschreibung\n- Rohdaten")) {
  throw new Error("Ungeprüftes Markdown wurde als kanonisch akzeptiert");
}
if (isCanonicalPublicDescriptionMarkdown("- **Zusammenfassung:** ... Dienstleistungen ## CPV-Codes ...")) {
  throw new Error("Inline-Markdown-Rest wurde als kanonisch akzeptiert");
}
if (isCanonicalPublicDescriptionMarkdown("- **Zusammenfassung:** **ungeprüfte Formatierung**")) {
  throw new Error("Unescaped Markdown-Formatierung wurde als kanonisch akzeptiert");
}
if (isCanonicalPublicDescriptionMarkdown("- **Zusammenfassung:** ~~ungeprüfte Formatierung~~")) {
  throw new Error("Unescaped Markdown-Durchstreichung wurde als kanonisch akzeptiert");
}

const groundedSource = "**Auftraggeber:** Stadt Mainz\n**Angebotsfrist:** 14.08.2026, 10:00 Uhr\n**Erfüllungsort:** 55116&nbsp;Mainz\nLeistungsgegenstand: Lieferung von Schulungsmaterial\nfür Schulen.";
const groundedFacts = groundPublicTenderFields({
  title: "Lieferung von Schulungsmaterial für Schulen",
  client: "Stadt Mainz",
  deadline: "2026-08-14",
  description: "Lieferung von Schulungsmaterial für Schulen.",
  scope: "Lieferung von Schulungsmaterial für Schulen.",
  location: "55116 Mainz",
  requirements: ["Lieferung von Schulungsmaterial für Schulen.", "Mindestens 10 Jahre Erfahrung"],
}, groundedSource);
if (groundedFacts.title !== "Lieferung von Schulungsmaterial für Schulen"
  || groundedFacts.client !== "Stadt Mainz"
  || groundedFacts.deadline !== "2026-08-14"
  || groundedFacts.description !== "Lieferung von Schulungsmaterial für Schulen."
  || groundedFacts.scope !== "Lieferung von Schulungsmaterial für Schulen."
  || groundedFacts.location !== "55116 Mainz"
  || JSON.stringify(groundedFacts.requirements) !== JSON.stringify(["Lieferung von Schulungsmaterial für Schulen."])) {
  throw new Error("Explizite Quellfakten mit Whitespace-/Entity-Normalisierung wurden nicht erhalten");
}
const unsupportedFacts = groundPublicTenderFields({
  title: "Sanierung des Rathauses in Berlin",
  client: "Landeshauptstadt Berlin",
  deadline: "2026-08-28",
  description: "Die Stadt Mainz plant eine umfassende Beschaffung von Schulungsmaterial für alle Schulen.",
  scope: "Die Lieferung umfasst außerdem Installation und langfristige Wartung.",
  location: "10115 Berlin",
  requirements: ["Mindestens 10 Jahre Erfahrung"],
}, groundedSource);
if (unsupportedFacts.title !== ""
  || unsupportedFacts.client !== ""
  || unsupportedFacts.deadline !== null
  || unsupportedFacts.description !== ""
  || unsupportedFacts.scope !== ""
  || unsupportedFacts.location !== null
  || JSON.stringify(unsupportedFacts.requirements) !== "[]") {
  throw new Error("Nicht belegte LLM-Fakten wurden nicht sicher in leere Werte zurückgewiesen");
}
const portalNoise = "SERVICE.BUND.DEHaupt-Navigations-MenüMeta-NavigationAndere Ausschreibungen im Bereich";
const groundedPortalNoise = groundPublicTenderFields({
  title: "Lieferung von Schulungsmaterial für Schulen",
  description: portalNoise,
  scope: "## Bekanntmachung",
  location: "##",
  requirements: [
    "Meta-Navigation",
    "Anmelden erforderlich, um Zugriff zu erhalten",
    "VHB-Bund-Ausgabe 2019 Eigenerklärung zur Eignung und rechtsverbindliche Unterschrift",
    "Lieferung von Schulungsmaterial für Schulen.",
  ],
}, `${groundedSource}\nLeistungsort: ##\n${portalNoise}\nAnmelden erforderlich, um Zugriff zu erhalten\nVHB-Bund-Ausgabe 2019 Eigenerklärung zur Eignung und rechtsverbindliche Unterschrift`);
if (groundedPortalNoise.description !== ""
  || groundedPortalNoise.scope !== ""
  || groundedPortalNoise.location !== null
  || JSON.stringify(groundedPortalNoise.requirements) !== JSON.stringify(["Lieferung von Schulungsmaterial für Schulen."])) {
  throw new Error("Quellgestützte Navigation/Boilerplate wurde vor der Persistierung nicht aus LLM-Feldern entfernt");
}
const unsafeCanonicalHints = [
  "SERVICE.BUND.DE - Aktuelle Ausschreibungen",
  "Haupt-Navigations-Menü",
  "Meta-Navigation",
  "Andere Ausschreibungen im Bereich",
  "VHB-Bund-Ausgabe 2019 Eigenerklärung zur Eignung und rechtsverbindliche Unterschrift",
  "Anmelden erforderlich, um Zugriff zu erhalten",
  "<p>Portaltext</p>",
  "�ffentliche Ausschreibung Ã–ffentliche Straße",
];
for (const hint of unsafeCanonicalHints) {
  if (isCanonicalPublicDescriptionMarkdown(`- **Hinweis:** ${hint}`)) {
    throw new Error(`Ungeprüfter Hinweis wurde als kanonisches Markdown akzeptiert: ${hint}`);
  }
}
const normalizedCanonicalArtifacts = [
  "Die st�dtischen Gebäude werden saniert.",
  "Die Stadt saniert die Kl&auml;ranlage.",
  "Die Stadt saniert die \uFFFDffentliche Straße.",
  "SERVICE.BUND.DEHaupt-Navigations-Men&#xFC;Meta-NavigationAndere Ausschreibungen im Bereich",
  "Anmelden erforderlich, um Zugriff zu erhalten",
  serviceBundPdfTemplateFragment,
  serviceBundOfferSubmissionOptionFragment,
];
for (const artifact of normalizedCanonicalArtifacts) {
  if (isCanonicalPublicDescriptionMarkdown(`- **Zusammenfassung:** ${artifact}`)) {
    throw new Error(`Nicht kanonischer, reparierbarer oder Portaltext wurde als Markdown akzeptiert: ${artifact}`);
  }
}
const normalizedMarkdownFallback = buildTenderDescriptionMarkdown({
  summary: "Die städtischen Gebäude werden saniert.",
});
const normalizedMarkdownProjection = projectPublicDisplayFields({
  descriptionMarkdown: [
    "- **Zusammenfassung:** Die st�dtischen Gebäude werden saniert.",
    `- **Anforderungen:** ${serviceBundOfferSubmissionOptionFragment}`,
    normalizedMarkdownFallback,
  ],
});
if (normalizedMarkdownProjection.descriptionMarkdown !== normalizedMarkdownFallback) {
  throw new Error("Reparierbares gespeichertes Markdown blieb ungeprüft sichtbar oder blockierte den gültigen Fallback");
}
const safeHintMarkdown = "- **Hinweis:** Die vollständige Leistungsbeschreibung und die Vergabeunterlagen sind auf dem Quellportal derzeit nicht öffentlich verfügbar.";
const hintMarkdownFallback = projectPublicDisplayFields({
  descriptionMarkdown: [
    "- **Hinweis:** Andere Ausschreibungen im Bereich",
    safeHintMarkdown,
  ],
});
if (!isCanonicalPublicDescriptionMarkdown(safeHintMarkdown)
  || hintMarkdownFallback.descriptionMarkdown !== safeHintMarkdown) {
  throw new Error("Kanonischer Hinweis-Fallback verwirft gute Prosa oder übernimmt Navigation");
}

const accessFacts = extractPublicPortalFacts(
  "Auftraggeber / Ausschreibende Stelle Stadt Mainz Vergabeart Offenes Verfahren Abgabefrist 03.08.2026 08:00 Erfüllungsort 55116 Mainz Leistungsgegenstand Softwareentwicklung",
);
const cpvVmpFacts = extractPublicPortalFacts("Leistungsgegenstand: 45000000-7 Bauarbeiten VMP 11.5.2");
if (cpvVmpFacts.subject !== "45000000-7 Bauarbeiten") {
  throw new Error(`Terminale VMP-Version blieb im CPV-Leistungsgegenstand: ${cpvVmpFacts.subject}`);
}
if (extractPublicPortalFacts("Leistungsgegenstand: 45000000-7 Bauarbeiten VMP 11.5.2.").subject !== "45000000-7 Bauarbeiten") {
  throw new Error("Satzzeichen nach der terminalen VMP-Version verhinderten die CPV-Bereinigung");
}
for (const subject of [
  "Bauarbeiten VMP 11.5.2",
  "45000000-7 Bauarbeiten VMP 11.5.2 zusätzlicher Text",
]) {
  if (extractPublicPortalFacts(`Leistungsgegenstand: ${subject}`).subject !== subject) {
    throw new Error(`VMP-Versionstext außerhalb eines terminalen CPV-Suffixes wurde verändert: ${subject}`);
  }
}
const historicalCpvVmpSummary = "Für „Bauarbeiten“ sind aktuell nur die öffentlich sichtbaren Verfahrensdaten verfügbar. Öffentlich sichtbar sind: Leistungsgegenstand: 45000000-7 Bauarbeiten VMP 11.5.2. Die vollständige Leistungsbeschreibung und die Vergabeunterlagen sind auf dem Quellportal erst nach Teilnahme am Verfahren zugänglich.";
const projectedHistoricalCpvVmp = projectPublicTenderRecord({
  title: "Bauarbeiten",
  metadata: { access_limited: true, description: historicalCpvVmpSummary },
});
if (projectedHistoricalCpvVmp.description?.includes("VMP 11.5.2")
  || !projectedHistoricalCpvVmp.description?.includes("Leistungsgegenstand: 45000000-7 Bauarbeiten")) {
  throw new Error("Historischer Access-Summary wurde in der normalen Tender-Projektion nicht von der VMP-Version bereinigt");
}
const historicalCpvVmpMeta = readPublicTenderMeta({
  access_limited: true,
  description: historicalCpvVmpSummary,
}, { title: "Bauarbeiten", source: "dtvp" });
if (historicalCpvVmpMeta.description.includes("VMP 11.5.2")
  || !historicalCpvVmpMeta.description.includes("Leistungsgegenstand: 45000000-7 Bauarbeiten")) {
  throw new Error("Historischer Access-Summary wurde beim Lesen der Tender-Metadaten nicht von der VMP-Version bereinigt");
}
const accessMarkdown = buildPublicAccessLimitedDescriptionMarkdown("Softwareentwicklung für die Stadt Mainz", accessFacts);
if (!accessMarkdown.startsWith("- **Auftraggeber:** Stadt Mainz")) {
  throw new Error("Zugangsbeschränkte Ausschreibung erzeugt keine Markdown-Faktenliste");
}
if (!accessMarkdown.includes("- **Angebotsfrist:** 03.08.2026 08:00")) {
  throw new Error("Angebotsfrist fehlt in der Markdown-Faktenliste");
}
if (!accessMarkdown.includes("- **Leistungsgegenstand:** Softwareentwicklung")) {
  throw new Error("Leistungsgegenstand fehlt in der Markdown-Faktenliste");
}
if (!accessMarkdown.includes("vollständige Leistungsbeschreibung") || !accessMarkdown.includes("- **Hinweis:**")) {
  throw new Error("Zugangshinweis fehlt in der Markdown-Beschreibung");
}
if (!isCanonicalPublicDescriptionMarkdown(accessMarkdown)) {
  throw new Error("Zugangsbeschränkte Markdown-Beschreibung ist nicht kanonisch");
}

const accessWallFacts = extractPublicPortalFacts(
  "Um Zugriff auf dieses Modul zu erhalten müssen Sie am Vergabeverfahren teilnehmen. Bestätigen Sie die Teilnahme am Verfahren um folgende Vorteile nutzen zu können. Die vollständige Leistungsbeschreibung und die Vergabeunterlagen sind auf dem Quellportal erst nach Teilnahme am Verfahren zugänglich.",
);
if (accessWallFacts.procedure !== null) {
  throw new Error(`Zugangs-/Teilnahmehinweis wurde als Verfahren publiziert: ${accessWallFacts.procedure}`);
}
const accessWallDescription = buildPublicAccessLimitedDescription("Zugangsbeschränkte Ausschreibung", accessWallFacts);
const accessWallMarkdown = buildPublicAccessLimitedDescriptionMarkdown("Zugangsbeschränkte Ausschreibung", accessWallFacts);
for (const generated of [accessWallDescription, accessWallMarkdown]) {
  if (generated.includes("Verfahren: zugänglich") || generated.includes("zugänglich..")) {
    throw new Error("Generierter Zugangstext enthält einen ungültigen Zugänglichkeitswert");
  }
  if (/Um Zugriff auf dieses Modul|Bestätigen Sie die Teilnahme|müssen Sie am Vergabeverfahren teilnehmen/i.test(generated)) {
    throw new Error("Rohe Teilnahme-/Wall-Prosa wurde in den generierten Zugangstext übernommen");
  }
}
if (accessWallDescription !== `Für „Zugangsbeschränkte Ausschreibung“ sind aktuell nur die öffentlich sichtbaren Verfahrensdaten verfügbar. Die vollständige Leistungsbeschreibung und die Vergabeunterlagen sind auf dem Quellportal derzeit nicht öffentlich verfügbar.`) {
  throw new Error("Zugangstext ohne verlässliche Fakten ist nicht neutral kanonisch");
}
if (normalizedHistoricalAccessSummary?.includes("erst nach Teilnahme am Verfahren zugänglich")) {
  throw new Error("Historischer Access-Fallback enthält eine nicht belegte Zugangsvoraussetzung");
}
if (!isCanonicalPublicDescriptionMarkdown(accessWallMarkdown)) {
  throw new Error("Zugangsbeschränkte Markdown-Beschreibung ist nach Wall-Bereinigung nicht kanonisch");
}
const validProcedureFacts = extractPublicPortalFacts("Vergabeart: Offenes Verfahren");
if (validProcedureFacts.procedure !== "Offenes Verfahren") {
  throw new Error("Gültiges Verfahren wurde fälschlich verworfen");
}
for (const [raw, expected] of [
  ["Offenes Verfahren (sangaben)", "Offenes Verfahren"],
  ["Offenes Verfahren (Losangaben)", "Offenes Verfahren"],
  ["Offenes Verfahren Angaben zu den Losen", "Offenes Verfahren"],
  ["Offenes Verfahren", "Offenes Verfahren"],
  ["Nichtoffenes Verfahren", "Nichtoffenes Verfahren"],
  ["Nicht offenes Verfahren mit", "Nicht offenes Verfahren"],
  ["Verhandlungsverfahren", "Verhandlungsverfahren"],
  ["Verhandlungsverfahren mit", "Verhandlungsverfahren"],
  ["Verhandlungsverfahren ohne", "Verhandlungsverfahren"],
  ["Verhandlungsverfahren mit Teilnahmewettbewerb", "Verhandlungsverfahren mit Teilnahmewettbewerb"],
] as const) {
  if (normalizePublicProcedureCandidate(raw) !== expected) {
    throw new Error(`Verfahrensnormalisierung verändert ${raw} unerwartet`);
  }
}
const tender29014Title = "Auswahlverfahren Ausbildung / Studium ab EJ 2027";
const tender29014TruncatedProcedure = "Verhandlungsvergabe mit öffentlichem";
const tender29014BaseProcedure = "Verhandlungsvergabe";
const tender29014CompleteProcedure = "Verhandlungsvergabe mit öffentlichem Teilnahmewettbewerb";
if (normalizePublicProcedureCandidate(tender29014TruncatedProcedure) !== tender29014BaseProcedure
  || normalizePublicProcedureCandidate(tender29014CompleteProcedure) !== tender29014CompleteProcedure) {
  throw new Error("Tender 29014: abgeschnittenes Verfahren wurde nicht auf den Basiswert reduziert oder vollständiger Wert verändert");
}
const tender29014Facts = extractPublicPortalFacts(
  `Auftraggeber: Ausbildungswerk Stadt Mainz Vergabeart: ${tender29014TruncatedProcedure} Abgabefrist: 03.08.2026 10:00`,
);
if (tender29014Facts.procedure !== tender29014BaseProcedure) {
  throw new Error(`Tender 29014: Access-Fakten liefern nicht den erwarteten Basiswert: ${tender29014Facts.procedure}`);
}
const tender29014Description = buildPublicAccessLimitedDescription(tender29014Title, tender29014Facts);
const tender29014Markdown = buildPublicAccessLimitedDescriptionMarkdown(tender29014Title, tender29014Facts);
for (const generated of [tender29014Description, tender29014Markdown]) {
  if (!generated.includes(tender29014BaseProcedure)
    || generated.includes(tender29014TruncatedProcedure)
    || generated.includes(tender29014CompleteProcedure)) {
    throw new Error("Tender 29014: abgeschnittenes Verfahren erscheint weiterhin im öffentlichen Access-Fallback");
  }
}
const tender29014GeneratedAccessSummary = `Für „${tender29014Title}“ sind aktuell nur die öffentlich sichtbaren Verfahrensdaten verfügbar. Öffentlich sichtbar sind: Verfahren: ${tender29014TruncatedProcedure}; Angebotsfrist: 03.08.2026 10:00. Die vollständige Leistungsbeschreibung und die Vergabeunterlagen sind auf dem Quellportal erst nach Teilnahme am Verfahren zugänglich.`;
const normalizedTender29014GeneratedAccessSummary = normalizePublicDisplayCandidate(tender29014GeneratedAccessSummary);
if (!normalizedTender29014GeneratedAccessSummary
  || !normalizedTender29014GeneratedAccessSummary.includes(`Verfahren: ${tender29014BaseProcedure}`)
  || normalizedTender29014GeneratedAccessSummary.includes(tender29014TruncatedProcedure)
  || normalizedTender29014GeneratedAccessSummary.includes(tender29014CompleteProcedure)) {
  throw new Error("Tender 29014: generierter Access-Summary-Pfad veröffentlicht das abgeschnittene Verfahren");
}
const tender29014Meta = readPublicTenderMeta({
  access_limited: true,
  description: tender29014GeneratedAccessSummary,
  procedure: tender29014TruncatedProcedure,
}, { title: tender29014Title, source: "dtvp" });
if (tender29014Meta.procedure !== tender29014BaseProcedure
  || tender29014Meta.description.includes(tender29014TruncatedProcedure)
  || tender29014Meta.description.includes(tender29014CompleteProcedure)) {
  throw new Error("Tender 29014: Form-/Access-Fallback gibt das abgeschnittene Verfahren öffentlich aus");
}
if (normalizePublicProcedureCandidate("(Losangaben)") !== null
  || normalizePublicProcedureCandidate("mit") !== null
  || pickValidatedPublicProcedure("mit", "Verhandlungsverfahren") !== "Verhandlungsverfahren"
  || pickValidatedPublicProcedure("(Losangaben)", "Verhandlungsverfahren") !== "Verhandlungsverfahren") {
  throw new Error("Ungültiges Portalfragment blockiert keinen späteren gültigen Verfahrenswert");
}
for (const accessOnlyProcedure of ["zugänglich", "verfügbar", "nicht verfügbar"]) {
  if (extractPublicPortalFacts(`Verfahren: ${accessOnlyProcedure}.`).procedure !== null) {
    throw new Error(`Generischer Zugangswert wurde als Verfahren akzeptiert: ${accessOnlyProcedure}`);
  }
}
const incidentalProcedureText = "Die Vergabe erfolgt als öffentliche Ausschreibung nach dem Verfahren der VOB mit elektronischer Auftragsvergabe über die Auftragsbörse. Der Zuschlag erfolgt ausschließlich nach dem Preis als einzigem Kriterium (100 %). Nebenangebote und mehrere Hauptangebote sind nicht zugelassen. Die Bieter müssen Nachweise der Fachkunde, Leistungsfähigkeit und Zuverlässigkeit gemäß § 6a Abs. 2 VOB/A erbringen.";
const incidentalProcedureFacts = extractPublicPortalFacts(incidentalProcedureText);
if (normalizePublicProcedureCandidate(incidentalProcedureFacts.procedure ?? "") !== null
  || incidentalProcedureFacts.procedure !== null
  || pickValidatedPublicProcedure(incidentalProcedureFacts.procedure, "Öffentliche Ausschreibung") !== "Öffentliche Ausschreibung") {
  throw new Error("Ein Verfahrensfragment aus Beschreibungstext wurde nicht verworfen oder blockiert keinen gültigen Fallback");
}
const punctuationFacts = {
  client: "Stadt Mainz.",
  procedure: "Offenes Verfahren.",
  deadline: null,
  location: null,
  subject: null,
  summary: null,
};
const punctuationDescription = buildPublicAccessLimitedDescription("Sanierung in Mainz", punctuationFacts);
const punctuationMarkdown = buildPublicAccessLimitedDescriptionMarkdown("Sanierung in Mainz", punctuationFacts);
if (punctuationDescription.includes("Offenes Verfahren..") || punctuationMarkdown.includes("Offenes Verfahren..")) {
  throw new Error("Abschließende Satzzeichen wurden im Zugangstext verdoppelt");
}

const userExampleFacts = extractPublicPortalFacts(
  "Für „Praxistage im Ökolandbau“ sind aktuell nur die öffentlich sichtbaren Verfahrensdaten verfügbar. Öffentlich sichtbar sind: Auftraggeber: Ministerium für Landwirtschaft, Weinbau, Umwelt und Forsten; Verfahren: Öffentliche Ausschreibung; Angebotsfrist: 08.08.2026 23:59; Leistungsgegenstand: 80000000-4 Allgemeine und berufliche Bildung. Die vollständige Leistungsbeschreibung und die Vergabeunterlagen sind auf dem Quellportal erst nach Teilnahme am Verfahren zugänglich.",
);
if (userExampleFacts.subject !== "80000000-4 Allgemeine und berufliche Bildung") {
  throw new Error("Leistungsgegenstand wird aus der Zugangsbeschreibung nicht sauber begrenzt");
}

const bundFacts = extractPublicPortalFacts(bundFactsText);
if (bundFacts.client !== "Stadt Coburg" || bundFacts.procedure !== "Öffentliche Ausschreibung") {
  throw new Error("Zeilengetrennte Service-Bund-Fakten wurden nicht gelesen");
}
if (bundFacts.deadline !== "14.08.2026 10:00" || bundFacts.location !== "96274 Itzgrund Bayern") {
  throw new Error("Service-Bund-Frist oder -Leistungsort wurden nicht sauber gelesen");
}
const invalidFirstFacts = extractPublicPortalFacts([
  "Vergabestelle: Anmelden erforderlich, um Zugriff zu erhalten",
  "Auftraggeber / Ausschreibende Stelle",
  "Stadt Mainz",
].join("\n"));
if (invalidFirstFacts.client !== "Stadt Mainz") {
  throw new Error("Ungültiger erster Auftraggeber blockiert keinen gültigen Fallback");
}
const bundMarkdown = buildPublicAccessLimitedDescriptionMarkdown("Generalsanierung Kläranlage", bundFacts);
if (/service\.bund|navigations|andere ausschreibungen/i.test(bundMarkdown)) {
  throw new Error("Service-Bund-Navigation ist in Fakten-Markdown gelangt");
}

/**
 * Verbindliche Regressionstests für Display-Artefakte auf allen drei
 * Oberflächen (Liste, Detail-Modal, Detailseite). Alle Oberflächen laufen
 * durch dieselbe Projektionsschicht (projectPublicTenderRecord /
 * projectPublicDisplayFields), daher prüfen die Fälle die gemeinsame
 * Validierung und die Fallback-Kette.
 */
const runPublicDisplayRegressionTests = (): void => {
  // Standortwert `##` wird verworfen; valider Fallback-Kandidat gewinnt.
  if (pickValidatedPublicLocation("##") !== "") {
    throw new Error("Standortwert '##' wurde als Standort akzeptiert");
  }
  if (pickValidatedPublicLocation("##", "#", "--", "k.A.") !== "") {
    throw new Error("Nur aus Junk bestehende Standortkandidaten wurden akzeptiert");
  }
  if (pickValidatedPublicLocation("##", "80331 München") !== "80331 München"
    || pickValidatedPublicLocation("k.A.", "67549 Worms, Alzeyer Straße 111") !== "67549 Worms, Alzeyer Straße 111") {
    throw new Error("Valider Standort-Fallback wurde nach ungültigem ersten Kandidaten nicht gewählt");
  }
  if (pickValidatedPublicLocationForTender("Sanierung der Turnhalle", "Stadt Lünen", "##", "Standort: ##") !== "") {
    throw new Error("Standort '##' mit Titel-Echo-Ausschluss wurde akzeptiert");
  }

  // Zusammenfassungs-Artefakte: Separatoren, Nav-Vokabular, Nav-Arrays.
  if (pickValidatedPublicSummaryForTender("Bau eines Schulgebäudes", null,
    "- Verfahren - - - Lose - Ergebnisse - Verträge - - - -",
    "Verfahren Lose Ergebnisse Verträge",
    "Verfahren | Lose | Ergebnisse",
    "Verfahren – Lose – Ergebnisse – Verträge") !== "") {
    throw new Error("Nav-/Separator-Artefakt wurde als Zusammenfassung akzeptiert");
  }
  if (JSON.stringify(normalizePublicTextList(["Verfahren", "Lose", "Ergebnisse", "Verträge"])) !== "[]") {
    throw new Error("Portal-Navigations-Array wurde als scope/summary-Liste akzeptiert");
  }
  if (JSON.stringify(normalizePublicTextList(["Aktuelle Ausschreibungen", "Andere Ausschreibungen im Bereich"])) !== "[]") {
    throw new Error("Portal-Navigations-Array mit zwei Worten pro Item wurde akzeptiert");
  }
  if (JSON.stringify(normalizePublicTextList(["Los 1: Reinigung", "Los 2: Gartenpflege"])) !== JSON.stringify(["Los 1: Reinigung", "Los 2: Gartenpflege"])) {
    throw new Error("Gültige Lose-Liste wurde als Navigation verworfen");
  }

  // Unbrauchbare Platzhalter werden verworfen; gültige Inhalte bleiben.
  for (const placeholder of ["k.A.", "k. A.", "entfällt", "entfallen", "??", "?", "siehe oben", "siehe Anhang.", "wird nachgereicht", "nicht verfügbar"]) {
    if (normalizePublicDisplayCandidate(placeholder) !== null) {
      throw new Error(`Unbrauchbarer Platzhalter wurde als Anzeige-Wert akzeptiert: ${placeholder}`);
    }
  }
  for (const valid of [
    "Bau eines Schulgebäudes mit 12 Klassenräumen in München",
    "Öffentliche Ausschreibung",
    "Los 1: Reinigung",
    "Reinigung der Liegenschaften; Verfahren und Ergebnisse werden dokumentiert",
  ]) {
    if (normalizePublicDisplayCandidate(valid) !== valid) {
      throw new Error(`Gültiger deutscher Inhalt wurde zu aggressiv bereinigt: ${valid}`);
    }
  }

  // Reversible Mojibake wird repariert statt verworfen.
  if (normalizePublicDisplayCandidate("Ã–ffentliche Ausschreibung") !== "Öffentliche Ausschreibung"
    || normalizePublicDisplayCandidate("Die Stadt saniert das GebÃ¤ude in der StraÃŸe.") !== "Die Stadt saniert das Gebäude in der Straße.") {
    throw new Error("Reversible cp1252/UTF-8-Mojibake wurde nicht repariert");
  }
  // Unreparable Mojibake (U+FFFD gemischt mit rohen Sequenzen) bleibt verworfen.
  if (normalizePublicDisplayCandidate("Die StÃ¤dte sind saniert; Stra�e bleibt kaputt.") !== null) {
    throw new Error("Unreparable Mojibake mit Ersatzzeichen wurde akzeptiert");
  }

  // PDF-Formular- und Login-Wall-Boilerplate bleibt ausgeschlossen.
  if (normalizePublicDisplayCandidate("VHB - Bund - Ausgabe 2021 Eigenerklärung zur Eignung Angaben zu Arbeitskräften") !== null) {
    throw new Error("PDF-Formularboilerplate wurde als Beschreibung akzeptiert");
  }

  // Dasselbe Fixture liefert für Liste (Index → Treffer-Neuprojektion),
  // Detail-Modal und Detailseite konsistente bereinigte Werte.
  const fixtureTitle = "Sanierung und Modernisierung der Schulanlagen in Beispielstadt";
  const fixtureMetadata = {
    client: "Stadtwerke Beispielstadt GmbH",
    location: "##",
    description: "## Bekanntmachung\n- Verfahren - - - Lose - Ergebnisse - Verträge - - - -",
  };
  const fixtureStructured = normalizeStructured({
    hard_facts: {
      buyer: "Stadtwerke Beispielstadt GmbH",
      location: "80331 München",
    },
    decision_relevant: {
      scope: ["Sanierung der Schulanlagen inkl. Dachsanierung und Fensterbau"],
    },
    summary: "- Verfahren - - - Lose - Ergebnisse - Verträge - - - -",
  }, fixtureTitle, {});
  const displayRecord = projectPublicTenderRecord({
    title: fixtureTitle,
    metadata: fixtureMetadata,
    structured: fixtureStructured,
    clientFallbacks: ["Stadtwerke Beispielstadt GmbH"],
    locationFallbacks: ["##"],
    summaryFallbacks: [firmenhilfeManualDump, "Verfahren Lose Ergebnisse Verträge"],
  });
  // Liste: die Suchroute projiziert die Trefferwerte ein zweites Mal.
  const listProjection = projectPublicDisplayFields({
    title: displayRecord.title,
    client: displayRecord.client,
    location: [displayRecord.location, displayRecord.location],
    summary: displayRecord.description,
  });
  if (listProjection.location !== displayRecord.location
    || listProjection.description !== displayRecord.description
    || listProjection.title !== displayRecord.title
    || listProjection.client !== displayRecord.client) {
    throw new Error(`Listenansicht und Detailprojektion liefern abweichende Werte: ${JSON.stringify({ list: listProjection, record: displayRecord })}`);
  }
  if (displayRecord.location !== "80331 München") {
    throw new Error(`Fixture-Standort-Fallback liefert nicht den validen DB-Wert: ${String(displayRecord.location)}`);
  }
  if (displayRecord.description === null || displayRecord.description.includes("Verfahren")
    || displayRecord.description.includes("##")) {
    throw new Error(`Fixture-Zusammenfassung enthält Nav-/Markdown-Artefakte: ${String(displayRecord.description)}`);
  }
  if (!displayRecord.description.includes("Sanierung der Schulanlagen")) {
    throw new Error(`Leerer erster Kandidat fiel nicht auf den nächsten validen Kandidaten zurück: ${String(displayRecord.description)}`);
  }

  // RIB Tender (meinauftrag.rib.de, Berlin-Quelle): der englische
  // Seitenkopf "Information Publications Registration Login …" und der
  // UI-Rahmen (Cookie-Banner, Trefferlisten-Navigation) dürfen nie als
  // Beschreibung/Zusammenfassung erscheinen; die deutsche
  // "Brief Description"-Sektion darunter ist die echte Zusammenfassung.
  const ribChromeDump = [
    "Information Publications Registration Login Search term(s) Show more search options back to hit list",
    "SGA_Musterplatz Leistungen der Freiraumplanung für die Grundsanierung der Wege- und Platzflächen, 12047 Berlin",
    "Brief Description Der Auftrag beinhaltet Objektplanungsleistungen für Freianlagen entsprechend HOAI Teil 3.",
    "Dates and deadlines Period Application deadline Jan 22, 2027, 11:00 AM",
    "Contracting Authority Bezirksamt Musterstadt Execution place 12047 Berlin",
    "To be able to see the place of execution on the map, you must activate the option Marketing in the Cookie Settings!",
    "Awarded Tender Procedures Verhandlungsverfahren mit Teilnahmewettbewerb CPV Codes Documents Download",
    "Open RIB Tender About RIB Tender We use cookies to provide our services Necessary Personalization Statistics Allow selection Allow all cookies",
  ].join(" ");
  if (normalizePublicDisplayCandidate(ribChromeDump) !== null) {
    throw new Error("RIB-Portalrahmen (englischer Seitenkopf, Cookie-Banner) wurde als Beschreibung akzeptiert");
  }
  if (pickValidatedPublicCandidate(ribChromeDump, cleanText) !== cleanText) {
    throw new Error("RIB-Portalrahmen blockierte den gültigen Fallback-Kandidaten");
  }
  if (pickValidatedPublicSummaryForTender("SGA_Musterplatz Leistungen", null, ribChromeDump) !== "") {
    throw new Error("RIB-Portalrahmen wurde als Zusammenfassung akzeptiert");
  }
  const ribFacts = extractPublicPortalFacts(ribChromeDump);
  if (ribFacts.summary !== "Der Auftrag beinhaltet Objektplanungsleistungen für Freianlagen entsprechend HOAI Teil 3.") {
    throw new Error(`RIB 'Brief Description' wurde nicht als Zusammenfassung extrahiert: ${String(ribFacts.summary)}`);
  }
  // Der Kopf-Streif darf gültigen Inhalt nicht beschädigen: Text OHNE
  // Kopf bleibt unverändert, und andere Portale liefern weiterhin Prosa.
  if (!stripPublicPortalChromeHeader(cleanText).includes(cleanText)) {
    throw new Error("Chrome-Header-Streif veränderte gültigen Text ohne Kopf");
  }
  const ribBriefOnly = "Information Publications Registration Login Search term(s) Show more search options back to hit list Brief Description Sanierung der Sporthalle inkl. Dach und Fassade.";
  if (normalizePublicDisplayCandidate(ribBriefOnly)
    !== "Brief Description Sanierung der Sporthalle inkl. Dach und Fassade."
    && normalizePublicDisplayCandidate(ribBriefOnly) !== "Sanierung der Sporthalle inkl. Dach und Fassade.") {
    throw new Error(`Kopf-Streif zerstörte Inhalt hinter dem Portalrahmen: ${String(normalizePublicDisplayCandidate(ribBriefOnly))}`);
  }

  // Standort-Artefakte: vollständig eingeklammerte Regions-Reste,
  // Satzfragmente mit hängendem Doppelpunkt, Listen-Bullet-Reste.
  if (pickValidatedPublicLocation("(Harz)", "(Anhalt-Bitterfeld)", "(Berlin)") !== "") {
    throw new Error("Nur eingeklammerte Regions-Reste wurden als Standort akzeptiert");
  }
  if (pickValidatedPublicLocation("Die jeweilige Prüfung erfordern in der Regel eine örtliche Anwesenheit beim Auftraggeber:") !== "") {
    throw new Error("Satzfragment mit hängendem Doppelpunkt wurde als Standort akzeptiert");
  }
  if (pickValidatedPublicLocation("(Harz)", "38889 Blankenburg (Harz)") !== "38889 Blankenburg (Harz)") {
    throw new Error("Valider Standort hinter eingeklammertem Rest wurde nicht gewählt");
  }
  if (pickValidatedPublicLocation("- Berlin Charlottenburg-Wilmersdorf, Berlin") !== "Berlin Charlottenburg-Wilmersdorf, Berlin"
    || pickValidatedPublicLocation("• Hamburg") !== "Hamburg") {
    throw new Error("Führender Listen-Bullet wurde nicht vom Standortwert abgestreift");
  }
  // Echte Ausführungsorte-Prosa (TED) und zusammengesetzte Ortsnamen bleiben.
  if (pickValidatedPublicLocation("Strecke 6100 Hamburg - Berlin sowie Strecken 6401, 6441 und 6442 in Mecklenburg Vorpommern") === ""
    || pickValidatedPublicLocation("Halle (Saale), Kreisfreie Stadt") !== "Halle (Saale), Kreisfreie Stadt") {
    throw new Error("Gültige Ausführungsorte wurden zu aggressiv bereinigt");
  }
  // Die RIB-Kurzfassung schlägt den rohen Portalrahmen als summary-Fallback.
  const ribFallbackFacts = resolvePublicTenderDisplayFacts({
    title: "SGA_Musterplatz Leistungen der Freiraumplanung",
    metadata: { description: ribChromeDump, client: "", location: "", procedure: "", subject: "" },
  }).fallbackFacts;
  if (ribFallbackFacts.summary !== "Der Auftrag beinhaltet Objektplanungsleistungen für Freianlagen entsprechend HOAI Teil 3.") {
    throw new Error(`Portal-Kurzfassung wurde nicht als summary-Fallback gewählt: ${String(ribFallbackFacts.summary)}`);
  }
};

const testResponseEncoding = async (): Promise<void> => {
  const windows1252Bytes = Buffer.from([
    ...Buffer.from("Öffentliche Ausschreibung ", "latin1"),
    0x96,
    ...Buffer.from(" Straße ", "latin1"),
    0x80,
  ]);
  const windows1252Text = decodePublicResponseBytes(windows1252Bytes, "text/html; charset=windows-1252");
  if (windows1252Text !== "Öffentliche Ausschreibung – Straße €"
    || windows1252Text.includes("\uFFFD")
    || /[ÃÂ]/u.test(windows1252Text)) {
    throw new Error("Windows-1252-Response wurde als U+FFFD/Mojibake dekodiert");
  }
  const responseText = await readPublicResponseText(new Response(
    Buffer.from("Leistungsbeschreibung für Gebäude", "latin1"),
    { headers: { "content-type": "text/html; charset=ISO-8859-1" } },
  ));
  if (responseText !== "Leistungsbeschreibung für Gebäude") {
    throw new Error("ISO-8859-1-Response wurde nicht korrekt dekodiert");
  }
  if (decodePublicResponseBytes(Buffer.from("UTF-8 fallback"), "text/html; charset=unbekannt") !== "UTF-8 fallback") {
    throw new Error("Unbekanntes Charset verhindert den sicheren UTF-8-Fallback");
  }
  const utf8German = "Öffentliche Ausschreibung für Straße";
  const wronglyDeclaredUtf8 = decodePublicResponseBytes(
    Buffer.from(utf8German, "utf8"),
    "text/html; charset=windows-1252",
  );
  if (wronglyDeclaredUtf8 !== utf8German) {
    throw new Error(`Gültige UTF-8-Bytes wurden trotz falscher, gültiger Charset-Angabe nicht erkannt: ${wronglyDeclaredUtf8}`);
  }
  const utf8WithPunctuation = "Planung – Sanierung der Gebäude";
  if (decodePublicResponseBytes(
    Buffer.from(utf8WithPunctuation, "utf8"),
    "text/html; charset=windows-1252",
  ) !== utf8WithPunctuation) {
    throw new Error("Mojibake aus falsch deklariertem UTF-8 mit typografischem Gedankenstrich wurde nicht erkannt");
  }
  if (decodePublicResponseBytes(Buffer.from(utf8German, "utf8"), "text/html; charset=utf-8") !== utf8German) {
    throw new Error("Korrekt deklarierter UTF-8-Text wurde verändert");
  }
  if (normalizePublicDisplayCandidate("�ffentliche Ausschreibung Ã–ffentliche Straße") !== null) {
    throw new Error("U+FFFD/Mojibake wurde als öffentlicher Anzeigetext akzeptiert");
  }
  if (cleanTenderTitle("Strasse Gebaeude Gelaende") !== "Straße Gebäude Gelände") {
    throw new Error("Bekannte deutsche Encoding-Reparatur wurde beschädigt");
  }
  if (!cleanTenderTitle("�ffentliche Ausschreibung").includes("\uFFFD")) {
    throw new Error("Unbekanntes Ersatzzeichen wurde durch Löschen mit dem Folgetext verklebt");
  }
  // ReDoS-Regression (2026-12-24): die PLACEHOLDER-Alternative
  // `(?:[.\u2026][\s.]*)+` backtracked kategorisch auf Punkt-Säulen aus
  // Inhaltsverzeichnissen (".... 13 Teil I ...") und blockierte den
  // Worker-Event-Loop (structure_tender span 2,5 h bei 100 % CPU).
  const dottedLeaderToc = `${".".repeat(114)} 13 Teil I – Leistungsbeschreibung ${".".repeat(92)} 13 Teil II – Vertragsbedingungen ${".".repeat(100)}`;
  const redosStart = Date.now();
  normalizePublicDisplayCandidate(dottedLeaderToc);
  if (Date.now() - redosStart > 1_000) {
    throw new Error(`Punkt-Säulen-Validierung war kategorisch langsam (${Date.now() - redosStart}ms) — ReDoS-Regression`);
  }
  if (normalizePublicDisplayCandidate(".".repeat(400)) !== null) {
    throw new Error("Reine Punktkette wurde als öffentlicher Anzeigetext akzeptiert");
  }
  if (Date.now() - redosStart > 1_000) {
    throw new Error(`Punkt-Säulen-Validierung war kategorisch langsam (${Date.now() - redosStart}ms) — ReDoS-Regression`);
  }
};

testResponseEncoding()
  .then(runPublicDisplayRegressionTests)
  .then(() => console.log("Public-description tests passed."))
  .catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
