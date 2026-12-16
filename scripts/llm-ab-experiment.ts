/**
 * Offline A/B experiment for the paid usage-billed budget model on weak tenders.
 * Measures LLM extraction of deadline / buyer / value against the stored
 * deterministic baseline and gates every call through lib/llm-spend.ts.
 *
 * Run in the worker container (needs DATABASE_URL and OPENROUTER_API_KEY):
 *   tsx scripts/llm-ab-experiment.ts [--limit 200] [--model inclusionai/ling-3.1-flash] [--out /tmp/llm-ab.json]
 */
import { sql } from "drizzle-orm";
import { closeDatabase, db } from "../lib/db";
import {
  addPaidSpend,
  estimateCostMicroEur,
  getPaidSpendCached,
  isWithinBudget,
  paidDailyBudgetMicroEur,
} from "../lib/llm-spend";

const MODEL = (() => {
  const index = process.argv.indexOf("--model");
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : "inclusionai/ling-3.1-flash";
})();
const LIMIT = (() => {
  const index = process.argv.indexOf("--limit");
  const parsed = index >= 0 ? Number(process.argv[index + 1]) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? Math.min(500, Math.floor(parsed)) : 200;
})();
const OUT_PATH = (() => {
  const index = process.argv.indexOf("--out");
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : "";
})();
const MAX_RAW_CHARS = 6000;
const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";

const SYSTEM_PROMPT = [
  "Du extrahierst drei Fakten aus einem deutschen Vergabetext.",
  "Antworte ausschliesslich mit einem JSON-Objekt mit den Schluesseln deadline, buyer, value.",
  "deadline: Angebotsfrist bzw. Frist fuer den Eingang der Angebote als ISO-Datum YYYY-MM-DD, nur wenn im Text genannt, sonst null.",
  "buyer: Auftraggeber/Vergabestelle als Name, nur wenn im Text genannt, sonst null.",
  "value: geschaetzter Auftragswert als Zahl in EUR ohne Tausenderpunkte, nur wenn im Text als Zahl genannt, sonst null.",
  "Keine Erklaerung, keine Erfindungen.",
].join(" ");

type Row = {
  id: number;
  title: string | null;
  deadline_at: Date | string | null;
  contract_value_max: number | string | null;
  client: string | null;
  raw_text: string | null;
};

type Extracted = {
  deadline: string | null;
  buyer: string | null;
  value: number | null;
};

const toDate = (value: Date | string | null): Date | null => {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
};

const localIsoDate = (date: Date): string =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Berlin", year: "numeric", month: "2-digit", day: "2-digit" }).format(date);

const normalizeGroundingText = (value: string): string => value
  .toLowerCase()
  .normalize("NFKC")
  .replace(/ä/g, "ae").replace(/ö/g, "oe").replace(/ü/g, "ue").replace(/ß/g, "ss")
  .replace(/[^a-z0-9]+/g, " ")
  .trim();

const DE_MONTHS = [
  "januar", "februar", "maerz", "april", "mai", "juni",
  "juli", "august", "september", "oktober", "november", "dezember",
];

const groundedDeadline = (isoDate: string, text: string): boolean => {
  const match = isoDate.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 2024 || year > 2032 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const padded = `${String(day).padStart(2, "0")}.${String(month).padStart(2, "0")}.${year}`;
  const unpadded = `${day}.${month}.${year}`;
  const shortYear = `${String(day).padStart(2, "0")}.${String(month).padStart(2, "0")}.${String(year).slice(2)}`;
  const monthName = DE_MONTHS[month - 1] ?? "";
  const haystack = text.toLowerCase();
  return haystack.includes(padded)
    || haystack.includes(unpadded)
    || haystack.includes(isoDate)
    || haystack.includes(shortYear)
    || (monthName.length > 0 && new RegExp(`\\b${day}\\.?\\s+${monthName}\\s+${year}\\b`, "i").test(text));
};

const groundedBuyer = (buyer: string, text: string): boolean => {
  const buyerNorm = normalizeGroundingText(buyer);
  if (buyerNorm.length < 3 || /^(unbekannt|unknown|null|none|keine angabe)$/.test(buyerNorm)) return false;
  const textNorm = normalizeGroundingText(text);
  if (textNorm.includes(buyerNorm)) return true;
  const tokens = buyerNorm.split(" ").filter((token) => token.length >= 4);
  if (tokens.length === 0) return false;
  const present = tokens.filter((token) => textNorm.includes(token)).length;
  return present / tokens.length >= 0.8;
};

const valueVariants = (value: number): string[] => {
  const variants = new Set<string>();
  const plain = String(value);
  variants.add(plain);
  if (Number.isInteger(value)) {
    variants.add(value.toLocaleString("de-DE"));
    variants.add(value.toLocaleString("en-US"));
    variants.add(String(value).replace(/\B(?=(\d{3})+(?!\d))/g, " "));
  } else {
    variants.add(value.toLocaleString("de-DE"));
    variants.add(value.toFixed(2).replace(".", ","));
    variants.add(value.toFixed(2));
  }
  return [...variants];
};

const groundedValue = (value: number, text: string): boolean => {
  if (!Number.isFinite(value) || value <= 0) return false;
  const haystack = text.replace(/\s+/g, " ");
  return valueVariants(value).some((variant) => haystack.includes(variant));
};

const parseExtracted = (content: string): Extracted | null => {
  const match = content.match(/\{[\s\S]*\}/);
  if (!match) return null;
  try {
    const raw = JSON.parse(match[0]) as Record<string, unknown>;
    const deadlineRaw = typeof raw.deadline === "string" ? raw.deadline.trim() : "";
    const deadline = /^\d{4}-\d{2}-\d{2}$/.test(deadlineRaw) ? deadlineRaw : null;
    const buyer = typeof raw.buyer === "string" && raw.buyer.trim() ? raw.buyer.trim() : null;
    const valueRaw = raw.value;
    const value = typeof valueRaw === "number"
      ? valueRaw
      : typeof valueRaw === "string" && /^-?\d+(?:[.,]\d+)?$/.test(valueRaw.replace(/\s/g, ""))
        ? Number(valueRaw.replace(/\s/g, "").replace(",", "."))
        : null;
    return { deadline, buyer, value: Number.isFinite(value) ? value : null };
  } catch {
    return null;
  }
};

const callModel = async (
  apiKey: string,
  row: Row,
): Promise<{ extracted: Extracted | null; usage: { promptTokens: number; completionTokens: number }; error: string | null }> => {
  const response = await fetch(OPENROUTER_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      "HTTP-Referer": "https://tenderhunter.us",
      "X-Title": "TenderHunter LLM AB Experiment",
    },
    body: JSON.stringify({
      model: MODEL,
      reasoning: { enabled: false },
      temperature: 0,
      max_tokens: 400,
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: `Titel: ${row.title ?? ""}\n\nText:\n${(row.raw_text ?? "").slice(0, MAX_RAW_CHARS)}` },
      ],
    }),
    signal: AbortSignal.timeout(90_000),
  });
  const body = await response.json().catch(() => null) as Record<string, unknown> | null;
  if (!response.ok) {
    const message = body && typeof body.error === "object" && body.error && "message" in body.error
      ? String((body.error as { message: unknown }).message)
      : `HTTP ${response.status}`;
    return { extracted: null, usage: { promptTokens: 0, completionTokens: 0 }, error: message.slice(0, 200) };
  }
  const choices = (body?.choices as Array<Record<string, unknown>> | undefined) ?? [];
  const message = choices[0]?.message as Record<string, unknown> | undefined;
  const content = typeof message?.content === "string" ? message.content : "";
  const usageRaw = body?.usage as Record<string, unknown> | undefined;
  const usage = {
    promptTokens: Number(usageRaw?.prompt_tokens ?? 0) || 0,
    completionTokens: Number(usageRaw?.completion_tokens ?? 0) || 0,
  };
  return { extracted: parseExtracted(content), usage, error: null };
};

const main = async (): Promise<void> => {
  const apiKey = process.env.OPENROUTER_API_KEY ?? "";
  if (!apiKey) throw new Error("OPENROUTER_API_KEY ist nicht gesetzt.");
  const budget = paidDailyBudgetMicroEur();

  const rows = await db.execute(sql`
    SELECT id, title, deadline_at, contract_value_max, metadata_json->>'client' AS client, raw_text
    FROM tenders
    WHERE quality_status = 'qualified'
      AND length(coalesce(raw_text, '')) >= 800
      AND (
        deadline_at IS NULL
        OR coalesce(metadata_json->>'client', '') = ''
        OR metadata_json->>'client' = 'Unbekannt'
      )
    ORDER BY id DESC
    LIMIT ${LIMIT}
  `) as unknown as Row[];

  console.log(`[llm-ab] Modell: ${MODEL}, Tender: ${rows.length}, Budget: ${(budget / 1_000_000).toFixed(2)} EUR/Tag`);

  const counts = {
    deadline: { missing: 0, filledValid: 0, present: 0, agree: 0, disagree: 0 },
    buyer: { missing: 0, filledValid: 0, present: 0, agree: 0, disagree: 0 },
    value: { missing: 0, filledValid: 0, present: 0, agree: 0, disagree: 0 },
  };
  const totals = { calls: 0, validJson: 0, errors: 0, budgetStopped: false, invalidOutput: 0 };
  let spentMicroEur = await getPaidSpendCached();
  let experimentCostMicroEur = 0;
  let promptTokens = 0;
  let completionTokens = 0;
  const items: Array<Record<string, unknown>> = [];

  for (let index = 0; index < rows.length; index += 1) {
    if (!isWithinBudget(spentMicroEur, budget)) {
      totals.budgetStopped = true;
      console.warn(`[llm-ab] Tagesbudget erreicht nach ${index} Tendern; breche ab.`);
      break;
    }
    const row = rows[index];
    const text = row.raw_text ?? "";
    let result: Awaited<ReturnType<typeof callModel>>;
    try {
      result = await callModel(apiKey, row);
    } catch (error) {
      result = {
        extracted: null,
        usage: { promptTokens: 0, completionTokens: 0 },
        error: error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200),
      };
    }
    totals.calls += 1;
    const cost = estimateCostMicroEur(MODEL, result.usage);
    if (result.usage.promptTokens > 0 || result.usage.completionTokens > 0) {
      spentMicroEur = await addPaidSpend(MODEL, result.usage);
    } else {
      spentMicroEur += cost;
    }
    experimentCostMicroEur += cost;
    promptTokens += result.usage.promptTokens;
    completionTokens += result.usage.completionTokens;

    if (result.error) {
      totals.errors += 1;
      items.push({ id: row.id, error: result.error });
    } else if (!result.extracted) {
      totals.invalidOutput += 1;
      items.push({ id: row.id, error: "kein gueltiges JSON" });
    } else {
      totals.validJson += 1;
      const extracted = result.extracted;
      const baselineDeadline = toDate(row.deadline_at);
      const baselineDeadlineIso = baselineDeadline ? localIsoDate(baselineDeadline) : null;
      const baselineBuyer = (row.client ?? "").trim() || null;
      const baselineValue = row.contract_value_max === null || row.contract_value_max === undefined
        ? null
        : Number(row.contract_value_max);

      const validDeadline = extracted.deadline && groundedDeadline(extracted.deadline, text) ? extracted.deadline : null;
      const validBuyer = extracted.buyer && groundedBuyer(extracted.buyer, text) ? extracted.buyer : null;
      const validValue = extracted.value !== null && groundedValue(extracted.value, text) ? extracted.value : null;
      items.push({
        id: row.id,
        baseline: { deadline: baselineDeadlineIso, buyer: baselineBuyer, value: baselineValue },
        llm: extracted,
        valid: { deadline: validDeadline, buyer: validBuyer, value: validValue },
      });

      if (!baselineDeadlineIso) {
        counts.deadline.missing += 1;
        if (validDeadline) counts.deadline.filledValid += 1;
      } else {
        counts.deadline.present += 1;
        if (validDeadline === baselineDeadlineIso) counts.deadline.agree += 1;
        else counts.deadline.disagree += 1;
      }
      if (!baselineBuyer || /^unbekannt$/i.test(baselineBuyer)) {
        counts.buyer.missing += 1;
        if (validBuyer) counts.buyer.filledValid += 1;
      } else {
        counts.buyer.present += 1;
        const baseNorm = normalizeGroundingText(baselineBuyer);
        const llmNorm = normalizeGroundingText(validBuyer ?? "");
        if (llmNorm && (llmNorm.includes(baseNorm) || baseNorm.includes(llmNorm))) counts.buyer.agree += 1;
        else counts.buyer.disagree += 1;
      }
      if (baselineValue === null || !Number.isFinite(baselineValue)) {
        counts.value.missing += 1;
        if (validValue !== null) counts.value.filledValid += 1;
      } else {
        counts.value.present += 1;
        if (validValue !== null && Math.abs(validValue - baselineValue) / Math.max(baselineValue, 1) <= 0.01) counts.value.agree += 1;
        else counts.value.disagree += 1;
      }
    }

    if ((index + 1) % 25 === 0 || index + 1 === rows.length) {
      console.log(`[llm-ab] ${index + 1}/${rows.length} verarbeitet, Kosten bisher ${(experimentCostMicroEur / 1_000_000).toFixed(4)} EUR`);
    }
  }

  const rate = (part: number, total: number): string => total > 0 ? `${((part / total) * 100).toFixed(1)} %` : "n/a";
  const summary = {
    model: MODEL,
    requested: LIMIT,
    sample: rows.length,
    calls: totals.calls,
    validJson: totals.validJson,
    errors: totals.errors,
    invalidOutput: totals.invalidOutput,
    budgetStopped: totals.budgetStopped,
    promptTokens,
    completionTokens,
    costEur: Number((experimentCostMicroEur / 1_000_000).toFixed(5)),
    fields: {
      deadline: {
        ...counts.deadline,
        fillRateMissing: rate(counts.deadline.filledValid, counts.deadline.missing),
        agreementWhenPresent: rate(counts.deadline.agree, counts.deadline.present),
      },
      buyer: {
        ...counts.buyer,
        fillRateMissing: rate(counts.buyer.filledValid, counts.buyer.missing),
        agreementWhenPresent: rate(counts.buyer.agree, counts.buyer.present),
      },
      value: {
        ...counts.value,
        fillRateMissing: rate(counts.value.filledValid, counts.value.missing),
        agreementWhenPresent: rate(counts.value.agree, counts.value.present),
      },
    },
  };
  console.log(JSON.stringify(summary, null, 2));
  if (OUT_PATH) {
    const { writeFileSync } = await import("node:fs");
    writeFileSync(OUT_PATH, JSON.stringify({ summary, items }, null, 2));
    console.log(`[llm-ab] Detailergebnis geschrieben: ${OUT_PATH}`);
  }
};

main()
  .catch((error) => {
    console.error("[llm-ab] Fehlgeschlagen:", error);
    process.exitCode = 1;
  })
  .finally(() => closeDatabase());
