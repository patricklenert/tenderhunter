/**
 * Tests fuer extractBundDetailFromHtml (service.bund.de Detailseiten).
 *
 * Der Generator-RSS-Feed liefert keine Beschreibungstexte — Titel, Vergabestelle,
 * Erfüllungsort, Frist und Referenz kommen aus der Detailseite. Die Beschreibung
 * wird als satzartige Prosa aus den Detail-Fakten gebaut, weil der
 * Display-Validator Portal-Label-Zeilen und <pre>-Bekanntmachungs-Dumps
 * verwirft.
 *
 * Ausführen (Host, reine Logik): npx tsx --tsconfig tsconfig.json scripts/test-bund-detail-extraction.ts
 */
import { extractBundDetailFromHtml } from "@/lib/public-tender-scraper";

const fixture = (overrides: Partial<Record<"title" | "employer" | "description" | "location" | "deadline" | "tags", string | null>> = {}): string => {
  const title = overrides.title !== undefined ? overrides.title : "Lieferung von Testkomponenten für Datenzentren";
  const employer = overrides.employer !== undefined ? overrides.employer : "Beschaffungsamt des Bundesministeriums des Innern";
  const location = overrides.location !== undefined ? overrides.location : "10117 Berlin";
  const deadline = overrides.deadline !== undefined ? overrides.deadline : "31.01.2027";
  const tags = overrides.tags !== undefined ? overrides.tags : '<li class="results-detail__tag">Lieferleistungen</li><li class="results-detail__tag">National</li><li class="results-detail__tag">Öffentliche Ausschreibung</li>';
  const description = overrides.description !== undefined
    ? overrides.description
    : "Lieferung von Serverkomponenten an Bundesdatenzentren\n\nVergabe-Nr.:\n12-TEST/2026-001";
  return `<html><body><main>
<a class="back-to-list" href="/ausschreibungen"><span>Zur Liste</span></a>
<h1 class="results-detail__title" id="headerMain">${title}</h1>
<div class="results-detail__header"><div class="results-detail__header-main"><div class="results-detail__info">
<p class="results-detail__eyebrow">Vergabestelle</p><p class="results-detail__employer">${employer}</p>
<ul class="results-detail__tags">${tags}</ul>
<div class="results-detail__apply-block">
<div><p class="results-detail__label">Erfüllungsort</p><p class="results-detail__value">${location}</p></div>
<p class="results-detail__label">Ausschreibungsfrist</p><p class="results-detail__value">${deadline}</p>
</div></div></div></div>
<div class="results-detail__body"><div class="results-detail__main"><div class="results-detail__content results-detail__description">
<h2>Beschreibung</h2><div><pre>${description}</pre></div>
</div></div></div></main></body></html>`;
};

const URL = "https://service.bund.de/ausschreibungen/ausschreibungen-detail?tx_tenders_tenders%5BtenderUid%5D=12345";

const assert = (condition: boolean, message: string): void => {
  if (!condition) throw new Error(`Test fehlgeschlagen: ${message}`);
};

const run = (): void => {
  const tender = extractBundDetailFromHtml(fixture(), URL);
  assert(tender !== null, "Detailseite wird extrahiert");
  if (!tender) return;
  assert(tender.title === "Lieferung von Testkomponenten für Datenzentren", `Titel: ${tender.title}`);
  assert(tender.client.includes("Beschaffungsamt"), `Vergabestelle: ${tender.client}`);
  assert(tender.location === "10117 Berlin", `Erfüllungsort: ${tender.location}`);
  assert(tender.deadline !== null && tender.deadline.startsWith("2027-01-31"), `Frist: ${tender.deadline}`);
  assert(tender.referenceNumber === "12-TEST/2026-001", `Referenz: ${tender.referenceNumber}`);
  assert(tender.procedure === "Öffentliche Ausschreibung", `Verfahren: ${tender.procedure}`);
  assert(tender.description.length >= 50, `Beschreibung-Länge: ${tender.description.length}`);
  assert(!tender.description.includes("Vergabestelle:"), "Beschreibung darf keine Portal-Label-Zeilen enthalten");
  assert(tender.descriptionMarkdown.includes("**Auftraggeber:**"), "Canonical-Markdown mit Auftraggeber");
  assert(tender.descriptionMarkdown.includes("12-TEST/2026-001"), "Canonical-Markdown mit Referenz");

  // Beschreibung-freie Seite: Fakten allein müssen eine gültige Prosa ergeben.
  const minimal = extractBundDetailFromHtml(fixture({ description: "" }), URL);
  assert(minimal !== null && minimal.description.length > 0, "Fakten-Prosa ohne Beschreibungssektion");

  // Kein Erfüllungsort und keine Tags: Beschreibung bleibt nutzbar.
  const sparse = extractBundDetailFromHtml(fixture({ location: "", tags: "", employer: "Bundesnetzagentur" }), URL);
  assert(sparse !== null && sparse.description.length > 0, "Beschreibung ohne Ort/Tags");
  assert(sparse?.client.includes("Bundesnetzagentur") ?? false, "Client aus employer-Fallback");

  // 404-artige Seite: keine Extraktion.
  const notFound = extractBundDetailFromHtml("<html><body><main><h1>Seite nicht gefunden!</h1><p>Diese Seite existiert nicht.</p></main></body></html>", URL);
  assert(notFound === null, "Fehlerseite wird verworfen");

  // Konsent-/Zugriffsseite: keine Extraktion.
  const blocked = extractBundDetailFromHtml('<html><body><main><h1>Bitte bestätigen</h1><p>Bitte bestätigen Sie Ihre Auswahl, um fortzufahren. Cookies erforderlich. Zugang nur nach Anmeldung möglich.</p></main></body></html>', URL);
  assert(blocked === null, "Zugriffsseite wird verworfen");

  console.log("Bund-RSS Detail-Extraktion Tests bestanden.");
};

try {
  run();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
