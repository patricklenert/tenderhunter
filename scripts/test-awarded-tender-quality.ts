import assert from "node:assert/strict";
import { assessTenderQuality, withCanonicalTenderDeadline } from "@/lib/tender-quality";
import type { StructuredData } from "@/lib/structurer";

const structured: StructuredData = {
  title: "IT Security Awareness",
  summary: "Lernplattform für IT Security Awareness und virtuelle Schulungen.",
  confidence: 0.9,
  hard_facts: { deadline: "31.12.2099", budget: null, location: "Berlin", buyer: "DWI", contract_type: "dienstleistung" },
  decision_relevant: { scope: ["Lernplattform und virtuelle Schulungen"], requirements: [], award_criteria: [], mandatory_documents: [] },
  procurement: { contract_value: { min: null, max: null, currency: "EUR" }, contract_duration: { months: null, renewal: false }, award_criteria_detailed: [], participation_requirements: [], cpv_codes: [], procedure_type: "offen" },
};

const awarded = assessTenderQuality(
  "DWI_2026_004: IT Security Awareness",
  "https://evergabe.nrw.de/example",
  "Bekanntmachung vergebener Aufträge nach UVgO § 30 Abs. 1. Auftrag vergeben an SoSafe SE.",
  structured,
);
assert.equal(awarded.status, "rejected");
assert.match(awarded.reason, /vergebener Auftrag/i);

const active = assessTenderQuality(
  "IT Security Awareness",
  "https://evergabe.nrw.de/example",
  "Öffentliche Ausschreibung für eine Lernplattform. Angebotsfrist 31.12.2099. Vergabeunterlagen und Leistungsbeschreibung liegen vor.",
  structured,
);
assert.equal(active.status, "qualified");

const staleExtraction: StructuredData = {
  ...structured,
  hard_facts: { ...structured.hard_facts, deadline: "22.10.2026" },
};
const canonicalDeadline = withCanonicalTenderDeadline(
  staleExtraction,
  new Date("2026-11-12T08:00:00.000Z"),
);
assert.equal(canonicalDeadline.hard_facts.deadline, "12.11.2026");
// assessTenderQuality rejects expired deadlines relative to "now"; use a
// far-future deadline so this assertion does not become a time bomb.
assert.equal(assessTenderQuality(
  "Rahmenvereinbarung über strategische KI-Unterstützungsleistungen",
  "https://www.dtvp.de/Satellite/notice/example",
  "Öffentliche Ausschreibung mit Angebotsfrist und Vergabeunterlagen zur Entwicklung von KI-Anwendungen.",
  {
    ...canonicalDeadline,
    hard_facts: { ...canonicalDeadline.hard_facts, deadline: "31.12.2099" },
  },
).status, "qualified");

// Quality-Gate-Regression 2026-12-23: redaktionelle Kurzbeschreibungen
// (it-ausschreibung.de) tragen keine formalen Vergabe-Schlagworte, aber die
// Strukturierung liefert Hard Facts (Frist + Ort). Die Signals-Branch muss
// extractedSignals ab 2 als Ausnahme werten (wie die Navigations-Branch).
const editorialStructured: StructuredData = {
  title: "Software zur Abbildung von Rechtsnormen und Verwaltungsentscheidungen",
  summary: "Ein Rahmenvertrag soll der Landesverwaltung die Nutzung einer Software ermöglichen, die Rechtsnormen in maschinenverarbeitbare Prüf- und Entscheidungsregeln übersetzt.",
  confidence: 0.04,
  hard_facts: { deadline: "29.01.2027", budget: null, location: "Thüringen", buyer: null, contract_type: null },
  decision_relevant: { scope: [], requirements: [], award_criteria: [], mandatory_documents: [] },
  procurement: { contract_value: { min: null, max: null, currency: "EUR" }, contract_duration: { months: null, renewal: false }, award_criteria_detailed: [], participation_requirements: [], cpv_codes: [], procedure_type: "offen" },
};
assert.equal(assessTenderQuality(
  "Software zur Abbildung von Rechtsnormen und Verwaltungsentscheidungen",
  "https://www.it-ausschreibung.de/ausschreibung/146026/software",
  "Ein Rahmenvertrag soll der Landesverwaltung die Nutzung einer Software ermöglichen, die Rechtsnormen in maschinenverarbeitbare Prüf- und Entscheidungsregeln übersetzt. Zur Lizenzierung kommen Softwarepflege und fachlicher Support.",
  editorialStructured,
).status, "qualified", "Hard Facts (Frist + Ort) müssen die fehlenden formalen Schlagworte ausgleichen");

// Ohne Hard Facts bleibt derselbe Text rejected (Junk-Schutz intakt).
assert.equal(assessTenderQuality(
  "Software zur Abbildung von Rechtsnormen und Verwaltungsentscheidungen",
  "https://www.it-ausschreibung.de/ausschreibung/146026/software",
  "Ein Rahmenvertrag soll der Landesverwaltung die Nutzung einer Software ermöglichen, die Rechtsnormen in maschinenverarbeitbare Prüf- und Entscheidungsregeln übersetzt.",
  { ...editorialStructured, hard_facts: { ...editorialStructured.hard_facts, deadline: null, location: null } },
).status, "rejected");

console.log("Awarded tender quality tests passed.");
