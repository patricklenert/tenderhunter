import assert from "node:assert/strict";
import { buildBidStrategy } from "@/lib/bid-strategy";
import type { StructuredData } from "@/lib/structurer";

const structured = (overrides: Partial<StructuredData> = {}): StructuredData => ({
  title: "Ausschreibung",
  summary: "",
  confidence: 0.9,
  hard_facts: { location: null, deadline: null, budget: null, buyer: null, contract_type: null },
  decision_relevant: { scope: [], requirements: [], mandatory_documents: [], award_criteria: [] },
  procurement: {
    contract_value: { min: null, max: null, currency: "EUR" },
    contract_duration: { months: null, renewal: false },
    award_criteria_detailed: [],
    participation_requirements: [],
    cpv_codes: [],
    procedure_type: "offen",
  },
  ...overrides,
});

let passed = 0;
const check = (name: string, fn: () => void): void => {
  fn();
  passed += 1;
  console.log(`  OK  ${name}`);
};

const qualityProject = buildBidStrategy(
  "Weiterentwicklung Webportal und API-Anbindung",
  structured({
    decision_relevant: {
      scope: ["Weiterentwicklung Webportal"],
      requirements: ["Schnittstellenkonzept"],
      mandatory_documents: ["Formblatt A", "Referenzliste"],
      award_criteria: [],
    },
    procurement: {
      contract_value: { min: 80_000, max: 150_000, currency: "EUR" },
      contract_duration: { months: 12, renewal: false },
      award_criteria_detailed: [
        { criterion: "Preis", weight: 30 },
        { criterion: "Qualität und Konzept", weight: 70 },
      ],
      participation_requirements: [],
      cpv_codes: ["72220000-6"],
      procedure_type: "Offenes Verfahren",
    },
  }),
);

check("Qualitätsgewichtetes Projektgeschäft wird als solches positioniert", () => {
  assert.ok(qualityProject.positioning.includes("Qualitäts-/Konzeptwertung (70 %)"));
  assert.ok(qualityProject.warnings.length === 0);
  assert.ok(qualityProject.rules.some((rule) => rule.includes("Anforderungen in den Worten des Auftraggebers")));
  assert.ok(qualityProject.rules.some((rule) => rule.includes("keine Optionen, keine Fragen")));
  assert.ok(qualityProject.rules.some((rule) => rule.includes("Annahme")));
  assert.ok(qualityProject.rules.some((rule) => rule.includes("Qualitäts-/Konzeptwertung liegt bei 70 %")));
  assert.ok(qualityProject.formalChecks.some((item) => item.includes("Formfehler-Check")));
  assert.ok(qualityProject.formalChecks.some((item) => item.includes("2 Pflichtunterlage")));
});

const purePrice = buildBidStrategy(
  "Weiterentwicklung Webanwendung",
  structured({
    decision_relevant: {
      scope: ["Weiterentwicklung Webanwendung"],
      requirements: [],
      mandatory_documents: [],
      award_criteria: [],
    },
    procurement: {
      contract_value: { min: 80_000, max: 150_000, currency: "EUR" },
      contract_duration: { months: 12, renewal: false },
      award_criteria_detailed: [{ criterion: "Preis", weight: 100 }],
      participation_requirements: [],
      cpv_codes: ["72220000-6"],
      procedure_type: "Offenes Verfahren",
    },
  }),
);

check("Reiner Preiswettbewerb wird gewarnt", () => {
  assert.ok(purePrice.positioning.includes("Preiswettbewerb"));
  assert.ok(purePrice.warnings.some((warning) => warning.includes("Preis dominiert (100 %)")));
  assert.ok(purePrice.rules.length >= 7);
});

const commodity = buildBidStrategy(
  "Lieferung von Netzwerk-Hardware und Softwarelizenzen",
  structured({
    decision_relevant: {
      scope: ["Lieferung von Netzwerk-Hardware", "Softwarelizenzen"],
      requirements: [],
      mandatory_documents: [],
      award_criteria: [],
    },
    procurement: {
      contract_value: { min: 15_000, max: 18_000, currency: "EUR" },
      contract_duration: { months: 3, renewal: false },
      award_criteria_detailed: [{ criterion: "Preis", weight: 100 }],
      participation_requirements: [],
      cpv_codes: ["32420000-3"],
      procedure_type: "Offenes Verfahren",
    },
  }),
);

check("Preisgetriebene Hardware-Beschaffung wird gewarnt und unter 20k markiert", () => {
  assert.ok(commodity.positioning.includes("Preisgetriebene Beschaffung"));
  assert.ok(commodity.warnings.some((warning) => warning.includes("Preisgetriebenes Geschäft")));
  assert.ok(commodity.warnings.some((warning) => warning.includes("unter 20.000 €")));
});

console.log(`\n${passed} Checks bestanden.\n`);
