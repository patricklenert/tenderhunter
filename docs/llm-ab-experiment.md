# LLM-A/B-Experiment (Usage-basiertes Budget-Modell) — 2026-12-16

## Ziel

Offline messen, ob ein günstiges, per Usage abgerechnetes Modell bei schwachen
Tendern fehlende Felder (Angebotsfrist, Auftraggeber, Auftragswert) zuverlässig
aus dem vorhandenen `raw_text` ergänzt — gated über das Tagesbudget in
`lib/llm-spend.ts`.

## Aufbau

- Skript: `scripts/llm-ab-experiment.ts`
- Modell: `inclusionai/ling-3.1-flash` (OpenRouter, `reasoning: { enabled: false }`)
  Preis laut `PAID_MODEL_PRICING_EUR_PER_1M`: 0,069 €/1M Input, 0,207 €/1M Output.
- Stichprobe: 200 `qualified` Tender mit `raw_text >= 800` Zeichen, bei denen
  `deadline_at IS NULL` oder `metadata_json.client` leer/`Unbekannt` ist
  (213 Kandidaten insgesamt).
- Eingabe: Titel + erste 6000 Zeichen `raw_text`; Output-JSON `{deadline, buyer, value}`.
- Validierung: Deadline-Datum (ISO) muss im Text in üblichen Schreibweisen
  vorkommen und im Zeitraum 2024–2032 liegen; Auftraggeber muss im Text
  belegbar sein (≥80 % der Namenstokens); Wert muss als Zahlenvariante im Text
  vorkommen.
- Budget: `LLM_PAID_DAILY_BUDGET_EUR=0.10`; jeder Call prüft `isWithinBudget`,
  jeder Call wird per `addPaidSpend` in `llm_spend_days` verbucht.

## Ergebnis (200 Tender, 200 Calls, 198 gültiges JSON, 0 API-Fehler)

| Feld | Baseline fehlt | LLM gültig ergänzt | Quote fehlend | Baseline vorhanden | Baseline/LLM deckungsgleich |
|---|---:|---:|---:|---:|---:|
| Angebotsfrist | 144 | 108 | **75,0 %** | 54 | 0 abweichende Daten (LLM liefert bei 52 null) |
| Auftraggeber | 72 | 30 | **41,7 %** | 126 | 78 gleich; 48 abweichend, überwiegend bereinigte/echte Namen statt Quellen-Präfix |
| Auftragswert | 190 | 6 | **3,2 %** | 8 | 1 von 2 vorhandenen passend |

- Gesamtkosten: **0,02365 €** für 200 Tender (≈ 0,00012 €/Tender), 320.536
  Prompt- + 7.461 Completion-Tokens; Budget deutlich eingehalten (`paid_calls` 200).
- Stichprobe der 108 ergänzten Fristen: 12/12 Treffer zeigen im Quelltext
  explizit `Angebotsfrist`/`Angebots-/Teilnahmefrist`/`bis zum <Datum>`.
- Laufzeit sequentiell: ca. 2 s/Call.

## Entscheidung

**Nicht produktiv geschaltet.** Begründung:

1. Gewinn ist nur für Frist (75 %) und Auftraggeber (42 %) klar; die
   Wert-Extraktion trägt praktisch nichts bei (3,2 %) und wird verworfen.
2. Die produktiven LLM-Pfade sind im Projekt bewusst deaktiviert
   (`OPENROUTER_API_KEY` ist in `.env`/Compose nicht an App/Worker gebunden,
   `lib/llm.ts` etc. hart deaktiviert). Eine Aktivierung würde diese Entscheidung
   und den Betrieb umgehen; sie erfordert bewusste Freigabe + Key-Hinterlegung.
3. Wenn freigegeben: nur `deadline` + `buyer` für Tender mit fehlender Frist
   oder fehlendem Auftraggeber, Modell `inclusionai/ling-3.1-flash` mit
   `reasoning: { enabled: false }`, Budget-Gate `lib/llm-spend.ts`; erwartete
   Zusatzkosten ~0,02–0,03 € pro 200 Tender.

Reproduktion (Worker-Container, Key in Env):

```bash
node_modules/.bin/tsx scripts/llm-ab-experiment.ts --limit 200 --out /tmp/llm-ab-result.json
```
