import { extractSmallVendorSignals } from "@/lib/small-vendor";

export interface BidStrategy {
  positioning: string;
  rules: string[];
  warnings: string[];
  formalChecks: string[];
}

/**
 * Deterministic proposal guidance derived from the tender's structured data.
 * Encodes the decision-maker psychology from the Maxim Abrams interview
 * (2026-12-14): prove understanding instead of suitability, prescribe one path
 * instead of asking questions or offering options, price the consulting role.
 */
export const buildBidStrategy = (title: string, structured: unknown): BidStrategy => {
  const signals = extractSmallVendorSignals(title, structured);
  const quality = signals.qualityWeightHint;
  const price = signals.priceWeightPct;
  const purePriceFight = !signals.isPriceDrivenCommodity
    && price !== null
    && price >= 90
    && (quality ?? 0) < 20;

  let positioning = "Projektgeschäft: Der Auftraggeber bewertet, wie gut Sie seine Anforderung verstehen, und will einen klaren Weg mit Methodik und Zusammenarbeit sehen.";
  if (signals.isPriceDrivenCommodity) {
    positioning = "Preisgetriebene Beschaffung (Hardware/Lizenzen/Infrastruktur/Managed Service): Hier entscheidet fast nur der Preis. Für einen Qualitätsanbieter ist das selten attraktiv.";
  } else if (quality !== null && quality >= 20) {
    positioning = `Projektgeschäft mit Qualitäts-/Konzeptwertung (${quality} %): Verständnis, Methodik, Projektmanagement und Zusammenarbeit entscheiden — nicht der niedrigste Preis.`;
  } else if (purePriceFight) {
    positioning = `Reiner Preiswettbewerb (${price} % Preis): Ein Qualitätskonzept bringt kaum Punkte. Nur bieten, wenn Sie einen klaren Preisvorteil haben.`;
  } else if (signals.isProjectBusiness) {
    positioning = "Projektgeschäft: Im Software-/KI-Projekt zählen Verständnis, Methodik und Zusammenarbeit — nicht der niedrigste Preis.";
  }

  const rules = [
    "Eigene Eignung nicht beweisen: Der Auftraggeber setzt voraus, dass Sie leisten können. Zeigen Sie stattdessen, dass Sie seine Anforderung besser verstehen als andere.",
    "Anforderungen in den Worten des Auftraggebers spiegeln und das Konzept daran entlang gliedern.",
    "Maximale Transparenz schaffen: Methodik, operative Prozesse, Projektmanagement und Zusammenarbeit konkret beschreiben — das gibt dem Entscheider Sicherheit.",
    "Genau einen Lösungsweg vorschlagen: keine Optionen, keine Fragen an den Auftraggeber. Begründen Sie, warum dieser Weg das Problem löst.",
    "Unklare Punkte selbst entscheiden: Formulieren Sie eine Annahme im Konzept, statt den Auftraggeber zu fragen — er weiß es oft selbst nicht besser.",
    "Beratungsleistung einplanen und bepreisen: das eigentliche Problem hinter der Ausschreibung adressieren und als Experte führen.",
    "Für Entscheider ohne tiefes Technikwissen schreiben: Nutzen und Ablauf verständlich erklären statt Fachjargon.",
  ];
  if (quality !== null && quality >= 20) {
    rules.push(`Die Qualitäts-/Konzeptwertung liegt bei ${quality} % — Investition in ein präzises, transparentes Konzept zahlt sich hier direkt aus.`);
  }

  const warnings: string[] = [];
  if (signals.isPriceDrivenCommodity) {
    warnings.push("Preisgetriebenes Geschäft: Qualität wird kaum bewertet — für Qualitätsanbieter unattraktiv.");
  } else if (purePriceFight) {
    warnings.push(`Preis dominiert (${price} %): Das Angebot wird fast ausschließlich über den Preis entschieden; ein Qualitätskonzept bringt kaum Punkte.`);
  } else if (price !== null && price >= 70) {
    warnings.push(`Preis hoch gewichtet (${price} %): Qualitätsvorteile wirken nur begrenzt — nur mit belastbarer Kalkulation bieten.`);
  }
  if (signals.contractValueMaxEur !== null && signals.contractValueMaxEur < 20_000) {
    warnings.push("Geschätztes Volumen unter 20.000 € — für Projektgeschäft ggf. zu klein; Aufwand und Referenzwert prüfen.");
  }

  const formalChecks = [
    "Formfehler-Check: Unterschriften, Häkchen, Pflichtformulare und Anlagen vollständig?",
    "Abgabeformat, Upload und Plattform vor Fristende prüfen und Eingangsbestätigung sichern.",
    "Preise, Summen und Loszuordnung rechnerisch kontrollieren.",
  ];
  if (signals.mandatoryDocumentCount > 0) {
    formalChecks.push(`${signals.mandatoryDocumentCount} Pflichtunterlage(n) vor der Abgabe einzeln abhaken.`);
  }

  return { positioning, rules, warnings, formalChecks };
};
