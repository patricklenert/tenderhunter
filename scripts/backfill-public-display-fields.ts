import "dotenv/config";
import postgres from "postgres";
import {
  isCanonicalPublicDescriptionMarkdown,
  normalizePublicDisplayCandidate,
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
  return Number.isFinite(value) && value > 0 ? Math.min(value, 10000) : 10000;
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

const repairRecord = (record: JsonRecord, keys: readonly string[]): boolean => {
  let changed = false;
  for (const key of keys) {
    if (INVALID(record[key])) {
      record[key] = "";
      changed = true;
    }
  }
  return changed;
};

const NESTED_RECORDS = (record: JsonRecord, keys: readonly string[]): JsonRecord[] =>
  keys
    .map((key) => (record[key] && typeof record[key] === "object" && !Array.isArray(record[key]) ? record[key] as JsonRecord : null))
    .filter((value): value is JsonRecord => value !== null);

const repairRow = (metadata: JsonRecord, blob: JsonRecord): { changed: boolean; fields: string[] } => {
  const fields: string[] = [];
  const metadataKeys = ["client", "buyer", "subject", "scope", "description", "summary", "location", "city"];
  const hardFactKeys = ["buyer", "location", "city"];
  for (const record of [metadata, ...NESTED_RECORDS(metadata, ["hard_facts", "hardFacts", "structured", "portal_facts", "portalFacts"])]) {
    if (repairRecord(record, metadataKeys)) fields.push("metadata");
  }
  for (const record of [metadata, ...NESTED_RECORDS(metadata, ["hard_facts", "hardFacts"])]) {
    if (repairRecord(record, hardFactKeys)) fields.push("metadata.hard_facts");
  }
  for (const record of [blob, ...NESTED_RECORDS(blob, ["hard_facts"])]) {
    if (repairRecord(record, ["summary", "description", "location", "buyer", "city"])) fields.push("structured");
  }
  // Stored descriptionMarkdown that no longer passes the canonical gate (e.g.
  // bullets whose values the hardened validator now rejects) is rebuilt
  // deterministically from the remaining cleaned facts. Empty bullets are
  // skipped by the builder; rows with no valid facts end up without markdown,
  // which the display pipeline already treats as "no description markdown".
  const markdown = typeof metadata.descriptionMarkdown === "string" ? metadata.descriptionMarkdown : "";
  if (markdown.trim() !== "" && !isCanonicalPublicDescriptionMarkdown(markdown)) {
    const rebuilt = buildTenderDescriptionMarkdown({
      client: metadata.client,
      procedure: metadata.procedure,
      location: metadata.location,
      reference: metadata.reference_number ?? metadata.referenceNumber,
      summary: metadata.summary,
      subject: metadata.subject,
    });
    if (rebuilt !== markdown) {
      metadata.descriptionMarkdown = rebuilt;
      fields.push("metadata.descriptionMarkdown");
    }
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
            update tenders set metadata_json = ${JSON.stringify(metadata)}::jsonb where id = ${cursor}
          `;
          if (blob && JSON.stringify(blob) !== blobBefore) {
            await sql`
              update structured_data set json_blob = ${JSON.stringify(blob)}::jsonb, updated_at = now() where tender_id = ${cursor}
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
