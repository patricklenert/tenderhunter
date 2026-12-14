/**
 * Acceptance check for the isPopulatedTenderNotice fix: evaluates
 * shouldIncludeParsedDocumentText on the heads of every parsed document from
 * tenders stuck without a structure job (JSON dump produced via docker exec
 * psql, because the host cannot reach Postgres directly).
 */
import { readFileSync } from "node:fs";
import { shouldIncludeParsedDocumentText } from "../lib/pipeline";

type Doc = { tender_id: number; source_key: string; text: string };
const docs: Doc[] = JSON.parse(readFileSync("/tmp/opencode/stuck-docs.json", "utf8"));

const bySource = new Map<string, { total: number; accepted: number; ids: number[] }>();
let accepted = 0;
for (const doc of docs) {
  const hit = shouldIncludeParsedDocumentText(doc.text);
  const entry = bySource.get(doc.source_key) ?? { total: 0, accepted: 0, ids: [] };
  entry.total += 1;
  if (hit) {
    accepted += 1;
    entry.accepted += 1;
    entry.ids.push(doc.tender_id);
  }
  bySource.set(doc.source_key, entry);
}
console.log(`docs: ${docs.length}, now accepted: ${accepted}`);
for (const [source, entry] of [...bySource.entries()].sort((a, b) => b[1].total - a[1].total)) {
  console.log(`  ${source}: ${entry.accepted}/${entry.total}${entry.ids.length ? " tender_ids: " + entry.ids.slice(0, 12).join(",") + (entry.ids.length > 12 ? " …" : "") : ""}`);
}
