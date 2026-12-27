import "dotenv/config";
import postgres from "postgres";
import {
  isCanonicalPublicDescriptionMarkdown,
  normalizePublicClient,
  normalizePublicDisplayCandidate,
  normalizePublicProcedureCandidate,
  pickValidatedPublicLocation,
} from "../lib/public-content-quality";
import { buildTenderDescriptionMarkdown } from "../lib/tender-description";
import { syncTendersToMeili } from "../lib/meilisearch";
import { markCatalogDirty } from "../lib/catalog";

const connectionString = process.env.DATABASE_URL ?? "postgresql://tenderhunter:tenderhunter@localhost:5432/tenderhunter";

type JsonRecord = Record<string, unknown>;

const args = process.argv.slice(2);
const DRY_RUN = args.includes("--dry-run");
const SYNC_MEILI = args.includes("--sync-meili");
const ONLY_ID = (() => {
  const flag = args.find((arg) => arg.startsWith("--id="));
  return flag ? Number(flag.slice("--id=".length)) : null;
})();
const LIMIT = (() => {
  const flag = args.find((arg) => arg.startsWith("--limit="));
  const value = flag ? Number(flag.slice("--limit=".length)) : NaN;
  // Hartes Limit bewusst hoch: die qualified-Menge ist über 10k gewachsen,
  // ein zu kleiner Cap ließ still einen Rest ungescreent.
  return Number.isFinite(value) && value > 0 ? Math.min(value, 100000) : 50000;
})();
const BATCH_SIZE = (() => {
  const flag = args.find((arg) => arg.startsWith("--batch-size="));
  const value = flag ? Number(flag.slice("--batch-size=".length)) : NaN;
  return Number.isFinite(value) && value > 0 ? Math.min(value, 1000) : 200;
})();
const AFTER_ID = (() => {
  const flag = args.find((arg) => arg.startsWith("--after-id="));
  const value = flag ? Number(flag.slice("--after-id=".length)) : NaN;
  return Number.isFinite(value) && value >= 0 ? value : 0;
})();

const parseRecord = (value: unknown): JsonRecord | null => {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as JsonRecord;
  if (typeof value !== "string") return null;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as JsonRecord
      : null;
  } catch {
    return null;
  }
};

import { extractPublicPortalFacts } from "../lib/public-tender-scraper";

/**
 * Stored display fields that clean to empty under the shared display
 * validator are artifacts (glued portal text, `##` remnants, login walls).
 * They never surface (every reader validates), but they stay dirty at rest
 * and trip the public-quality audit. Repair = set them to "" so the
 * display pipeline falls through to its validated fallbacks. No values are
 * invented; valid stored values are never touched.
 */
const INVALID = (value: unknown): boolean =>
  typeof value === "string"
  && value.trim() !== ""
  && normalizePublicDisplayCandidate(value) === null;

/**
 * Vor dem Leeren eines Artefakt-Zusammenfassungsfeldes wird die vom Portal
 * selbst gelieferte Kurzfassung extrahiert (z. B. RIB "Brief Description"
 * unter dem englischen Seitenkopf). Nur wenn der Portaldump eine valide
 * Kurzfassung trägt, ersetzt sie den Artefaktwert — sonst "" (nichts wird
 * erfunden). Idempotent: die extrahierte Kurzfassung passiert den Validator.
 */
const repairSummaryKey = (record: JsonRecord, key: string): boolean => {
  const value = record[key];
  if (!INVALID(value)) return false;
  const extracted = typeof value === "string"
    ? extractPublicPortalFacts(value).summary
    : null;
  record[key] = extracted && normalizePublicDisplayCandidate(extracted) ? extracted : "";
  return true;
};

const repairRecord = (record: JsonRecord, keys: readonly string[]): boolean => {
  let changed = false;
  for (const key of keys) {
    if (key === "summary" || key === "description") {
      // Zusammenfassungs-Felder bekommen vor dem Leeren den Extraktionsversuch.
      if (repairSummaryKey(record, key)) changed = true;
    } else if (INVALID(record[key])) {
      record[key] = "";
      changed = true;
    }
  }
  return changed;
};

/**
 * Portal-Label-Glue in Standort-Werten ("Ort : Aurich", "Land : Deutschland")
 * wird mit dem gemeinsamen Location-Validator renormalisiert; unbrauchbare
 * Platzhalter ("Ort im betreffenden Land") fallen auf "" zurück. Bereits
 * saubere Werte bleiben byte-identisch (idempotent), gültige deutsche
 * Ortsnamen werden nie angetastet.
 */
const renormalizeLocationRecord = (record: JsonRecord, keys: readonly string[]): boolean => {
  let changed = false;
  for (const key of keys) {
    const value = record[key];
    if (typeof value !== "string" || value.trim() === "") continue;
    const normalized = pickValidatedPublicLocation(value);
    if (normalized !== value) {
      record[key] = normalized;
      changed = true;
    }
  }
  return changed;
};

const NESTED_RECORDS = (record: JsonRecord, keys: readonly string[]): JsonRecord[] =>
  keys
    .map((key) => (record[key] && typeof record[key] === "object" && !Array.isArray(record[key]) ? record[key] as JsonRecord : null))
    .filter((value): value is JsonRecord => value !== null);

/**
 * Repairs stored descriptionMarkdown that no longer passes the canonical
 * gate: every `- **Label:** value` line is re-validated with the field's own
 * validator and invalid bullets are dropped. Valid lines (e.g. a real
 * Angebotsfrist) are preserved verbatim. When filtering leaves nothing
 * canonical behind, the markdown is rebuilt deterministically from the
 * remaining cleaned metadata facts — the builder skips empty facts, so no
 * values are invented. Idempotent: repaired output passes the canonical gate.
 */
const CANONICAL_BULLET = /^- \*\*([^*]+):\*\* (.+)$/u;
// Plain boolean wrapper: the exported type guard narrows `string` via its
// predicate and would collapse the markdown variable to `never` here.
const isCanonicalMarkdownValue = (value: string): boolean =>
  isCanonicalPublicDescriptionMarkdown(value) === true;
const repairDescriptionMarkdown = (metadata: JsonRecord): { changed: boolean; repaired: boolean } => {
  const stored = metadata.descriptionMarkdown;
  if (typeof stored !== "string") return { changed: false, repaired: false };
  const markdown: string = stored;
  if (markdown.trim() === "") return { changed: false, repaired: false };

  const labelValidator: Record<string, (value: string) => string | null> = {
    Auftraggeber: (value) => normalizePublicClient(value) || null,
    Verfahren: (value) => normalizePublicProcedureCandidate(value),
    Leistungsort: (value) => pickValidatedPublicLocation(value) || null,
  };
  // Bullet-Zeilen mit strengem Feld-Validator ("- **Leistungsort:** Ort : Halle
  // (Saale)") werden renormalisiert: der bereinigte Wert ersetzt den rohen
  // Portal-Label-Glue, invalide Werte fallen weg. Andere Bullets behalten die
  // Zeile nur, wenn ihr Wert valide ist — alte Semantik (Prosa fällt weg).
  const renormalized = markdown
    .split(/\r?\n/u)
    .map((line) => {
      const match = line.match(CANONICAL_BULLET);
      if (!match?.[1] || !match[2]) return null;
      const validate = labelValidator[match[1]] ?? normalizePublicDisplayCandidate;
      const normalized = validate(match[2].trim());
      if (!normalized) return null;
      // Auch Content-Bullets werden auf den normalisierten Wert umgeschrieben:
      // klebende Heading-Reste ("… 4200 m \#\#Erstellen …") und Entities werden
      // repariert statt erhalten. Ein sauberer Wert bleibt byte-identisch.
      return `- **${match[1]}:** ${normalized}`;
    })
    .filter((line): line is string => line !== null)
    .join("\n");

  // Bereits sauberes Markdown bleibt unverändert (idempotent); wird es durch
  // die Renormalisierung nur sauberer, ersetzt das Ergebnis den Stored-Wert.
  if (renormalized !== markdown && isCanonicalMarkdownValue(renormalized)) {
    metadata.descriptionMarkdown = renormalized;
    return { changed: true, repaired: true };
  }

  // Nicht-kanonisches Markdown: bleibt nach der Validierung nichts kanonisches,
  // baut der Builder deterministisch aus den Metadaten-Fakten neu — keine
  // Werte werden erfunden.
  let repaired = renormalized;
  if (!repaired || !isCanonicalMarkdownValue(repaired)) {
    repaired = buildTenderDescriptionMarkdown({
      client: metadata.client,
      procedure: metadata.procedure,
      location: metadata.location,
      reference: metadata.reference_number ?? metadata.referenceNumber,
      summary: metadata.summary,
      subject: metadata.subject,
    });
  }
  if (repaired === markdown) return { changed: false, repaired: false };
  metadata.descriptionMarkdown = repaired;
  return { changed: true, repaired: true };
};

const repairRow = (metadata: JsonRecord, blob: JsonRecord): { changed: boolean; fields: string[] } => {
  const fields: string[] = [];
  const metadataKeys = ["client", "buyer", "subject", "scope", "description", "summary", "location", "city"];
  const hardFactKeys = ["buyer", "location", "city"];
  const locationKeys = ["location", "city"];
  for (const record of [metadata, ...NESTED_RECORDS(metadata, ["hard_facts", "hardFacts", "structured", "portal_facts", "portalFacts"])]) {
    if (repairRecord(record, metadataKeys)) fields.push("metadata");
  }
  for (const record of [metadata, ...NESTED_RECORDS(metadata, ["hard_facts", "hardFacts"])]) {
    if (repairRecord(record, hardFactKeys)) fields.push("metadata.hard_facts");
    if (renormalizeLocationRecord(record, locationKeys)) fields.push("metadata.location");
  }
  for (const record of [blob, ...NESTED_RECORDS(blob, ["hard_facts"])]) {
    if (repairRecord(record, ["summary", "description", "location", "buyer", "city"])) fields.push("structured");
    if (renormalizeLocationRecord(record, locationKeys)) fields.push("structured.location");
  }
  // Stored descriptionMarkdown that no longer passes the canonical gate (e.g.
  // bullets whose values the hardened validator now rejects) is repaired:
  // invalid bullets are dropped, valid ones preserved, otherwise rebuilt.
  if (repairDescriptionMarkdown(metadata).changed) {
    fields.push("metadata.descriptionMarkdown");
  }
  return { changed: fields.length > 0, fields: [...new Set(fields)] };
};

async function main(): Promise<void> {
  const sql = postgres(connectionString, { max: 2 });
  try {
    let cursor = AFTER_ID;
    let scanned = 0;
    let changedRows = 0;
    let failed = 0;
    const byField: Record<string, number> = {};
    const dryPrefix = DRY_RUN ? "[backfill-public-display-fields] DRY-RUN " : "";

    while (scanned < LIMIT) {
      const rows = await sql<JsonRecord[]>`
        select t.id, t.metadata_json as metadata, s.json_blob as blob
        from tenders t
        left join structured_data s on s.tender_id = t.id
        where t.id > ${cursor}
          and t.quality_status = 'qualified'
        order by t.id
        limit ${BATCH_SIZE}
      `;
      if (rows.length === 0) break;

      for (const row of rows) {
        cursor = Number(row.id);
        scanned += 1;
        if (ONLY_ID !== null && ONLY_ID !== cursor) continue;
        const metadata = parseRecord(row.metadata);
        const blob = parseRecord(row.blob);
        if (!metadata && !blob) continue;
        const metadataBefore = JSON.stringify(metadata ?? {});
        const blobBefore = JSON.stringify(blob ?? {});
        const result = repairRow(metadata ?? {}, blob ?? {});
        if (!result.changed) continue;
        changedRows += 1;
        for (const field of result.fields) byField[field] = (byField[field] ?? 0) + 1;
        console.log(`${dryPrefix}[backfill-public-display-fields] #${cursor} repaired=${result.fields.join(",")}`);
        if (DRY_RUN) continue;
        try {
          await sql`
            update tenders set metadata_json = ${sql.json(metadata as never)} where id = ${cursor}
          `;
          if (blob && JSON.stringify(blob) !== blobBefore) {
            await sql`
              update structured_data set json_blob = ${sql.json(blob as never)}, updated_at = now() where tender_id = ${cursor}
            `;
          }
        } catch (error) {
          failed += 1;
          console.error(`[backfill-public-display-fields] #${cursor} Fehler: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      if (rows.length < BATCH_SIZE) break;
    }

    const summary = {
      scanned,
      changed: changedRows,
      failed,
      byField,
      dryRun: DRY_RUN,
    };
    console.log(JSON.stringify(summary));

    if (!DRY_RUN && changedRows > 0 && failed === 0) {
      await markCatalogDirty();
      if (SYNC_MEILI) {
        console.log("[backfill-public-display-fields] starte Meilisearch-Sync …");
        await syncTendersToMeili();
      }
    }
    if (failed > 0) process.exitCode = 1;
  } finally {
    await sql.end({ timeout: 5 });
  }
}

main().catch((error) => {
  console.error("[backfill-public-display-fields] fehlgeschlagen:", error);
  process.exitCode = 1;
});
