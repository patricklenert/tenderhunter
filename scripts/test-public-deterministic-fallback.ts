import assert from "node:assert/strict";
import {
  buildDeterministicListingTenders,
  extractDetailFromMarkdown,
  pickPublicDescription,
} from "@/lib/public-tender-scraper";

// --- Deterministic listing fallback (LLM deaktiviert) ---

const listingMarkdown = `## Ausschreibungen

- [Sanierung der Turnhalle in Mainz](https://vergabe.example.de/project/A123)
- [Softwareentwicklung Datenbankfrontend](https://vergabe.example.de/project/B456)
- [Impressum](https://vergabe.example.de/impressum)
- [Datenschutz](https://vergabe.example.de/datenschutz)
- [Kanalreinigung in Mainz](/project/C789)
- [Sanierung der Turnhalle in Mainz](https://vergabe.example.de/project/A123)`;

const listingTenders = buildDeterministicListingTenders(
  listingMarkdown,
  "https://vergabe.example.de/ausschreibungen",
  "example-portal",
);

assert.equal(listingTenders.length, 3, "navigation links and duplicates are not listing tenders");
assert.deepEqual(
  listingTenders.map((tender) => tender.title),
  ["Sanierung der Turnhalle in Mainz", "Softwareentwicklung Datenbankfrontend", "Kanalreinigung in Mainz"],
);
assert.equal(listingTenders[0]?.sourceUrl, "https://vergabe.example.de/project/A123");
assert.equal(listingTenders[2]?.sourceUrl, "https://vergabe.example.de/project/C789", "relative listing links resolve against the listing URL");
assert.equal(listingTenders[0]?.deadline, null, "listing entries without evidence carry no deadline");
assert.equal(pickPublicDescription(listingTenders[0]?.description), "", "listing entries without evidence carry no description");

// An empty listing page must yield no tenders instead of failing the source.
assert.deepEqual(
  buildDeterministicListingTenders(
    "Aktuell sind keine Ausschreibungen offen.\n\nHinweis zu den VHB-Formblaettern.",
    "https://www.bundesimmobilien.de/ausschreibungen",
    "bundesimmobilien.de",
  ),
  [],
  "an empty listing stays empty instead of throwing",
);

// The per-run cap bounds listing output for huge portals.
const cappedMarkdown = Array.from({ length: 60 }, (_, index) =>
  `- [Softwareentwicklung Paket ${index + 1}](https://vergabe.example.de/project/P${index + 1})`,
).join("\n");
assert.equal(
  buildDeterministicListingTenders(cappedMarkdown, "https://vergabe.example.de/liste", "example-portal").length,
  30,
  "listing output is capped per run",
);

// --- Deterministic detail fallback for relevant pages ---

const runDetailChecks = async (): Promise<void> => {
  const detailMarkdown = `# Vollstaendige Vorbeugende Instandhaltung

Auftraggeber: Stadtwerke Beispielstadt
Ort der Ausfuehrung: Beispielstadt
Bekanntmachungs-ID: CXS7YYGDY5207FZ2
Beschreibung der Leistung
Die Stadtwerke Beispielstadt suchen einen Dienstleister fuer die vollstaendige
vorbeugende Instandhaltung der technischen Anlagen.
Angebotsfrist: 31.12.2026, 14:00`;

  const detailTender = await extractDetailFromMarkdown(
    detailMarkdown,
    "https://portal.example.de/NetServer/notice/CXS7YYGDY5207FZ2",
    "example-netserver",
    true,
  );

  assert.ok(detailTender, "relevant detail pages produce a deterministic tender while the LLM is deactivated");
  assert.ok((detailTender?.title ?? "").includes("Vorbeugende Instandhaltung"), "the deterministic tender keeps the page title");
  assert.equal(detailTender?.sourceUrl, "https://portal.example.de/NetServer/notice/CXS7YYGDY5207FZ2");

  const unusableDetailTender = await extractDetailFromMarkdown(
    "Willkommen auf dem Vergabeportal. Hier finden Sie aktuelle Bekanntmachungen.",
    "https://portal.example.de/NetServer/notice/EMPTY1",
    "example-netserver",
    true,
  );
  assert.equal(unusableDetailTender, null, "pages without any usable title produce no tender");
};

void runDetailChecks()
  .then(() => console.log("Public deterministic fallback tests passed."))
  .catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
