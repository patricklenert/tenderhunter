import fs from "node:fs";
import path from "node:path";
import { and, eq, gt, isNull, or } from "drizzle-orm";
import { db } from "../lib/db";
import { tenders } from "../lib/schema";
import { extractTedSubmissionLots, TED_SUBMISSION_FIELDS } from "../lib/api-v1/ted-eforms";

const args = process.argv.slice(2);
const argValue = (name: string): string | null => {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] ? args[index + 1] : null;
};
const limit = argValue("--limit") ? Number.parseInt(argValue("--limit")!, 10) : null;
const outPath = path.resolve(argValue("--out") ?? "/tmp/ted-submission-urls.json");
const batchSize = Math.min(Math.max(Number.parseInt(argValue("--batch") ?? "40", 10) || 40, 1), 60);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const TED_SEARCH_URL = "https://api.ted.europa.eu/v3/notices/search";
const fields = ["publication-number", ...TED_SUBMISSION_FIELDS];

interface TedNoticeResult {
  lots: Array<{ lotId: string | null; submissionUrl: string | null; documentsUrl: string | null }>;
  submissionUrls: string[];
  documentsUrls: string[];
}

async function fetchTedBatch(publicationNumbers: string[]): Promise<Map<string, TedNoticeResult>> {
  const query = `publication-number IN (${publicationNumbers.join(" ")})`;
  const body = JSON.stringify({
    query,
    limit: Math.min(publicationNumbers.length, 100),
    page: 1,
    fields,
    sortOrder: ["publication-date DESC"],
  });
  let lastError: unknown = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const response = await fetch(TED_SEARCH_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Accept": "application/json" },
        body,
        signal: AbortSignal.timeout(45_000),
      });
      if (!response.ok) throw new Error(`TED HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`);
      const payload = await response.json() as { notices?: Array<Record<string, unknown>> };
      const result = new Map<string, TedNoticeResult>();
      for (const notice of payload.notices ?? []) {
        const publicationNumber = String(notice["publication-number"] ?? "").trim();
        if (!publicationNumber) continue;
        result.set(publicationNumber, extractTedSubmissionLots(notice));
      }
      return result;
    } catch (error) {
      lastError = error;
      if (attempt < 3) await sleep(750 * attempt);
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

async function main(): Promise<void> {
  const now = new Date();
  let rows = await db
    .select({
      id: tenders.id,
      externalId: tenders.externalId,
      title: tenders.title,
      deadlineAt: tenders.deadlineAt,
    })
    .from(tenders)
    .where(and(
      eq(tenders.qualityStatus, "qualified"),
      or(eq(tenders.sourceKey, "ted"), and(isNull(tenders.sourceKey), eq(tenders.source, "TED"))),
      or(isNull(tenders.deadlineAt), gt(tenders.deadlineAt, now)),
    ))
    .orderBy(tenders.id);
  if (limit && Number.isFinite(limit) && limit > 0) rows = rows.slice(0, limit);

  const withExternalId = rows.filter((row) => row.externalId && /^\d+-\d+$/.test(row.externalId.trim()));
  const notices = new Map<string, TedNoticeResult>();
  const uniqueNumbers = [...new Set(withExternalId.map((row) => row.externalId!.trim()))];
  for (let index = 0; index < uniqueNumbers.length; index += batchSize) {
    const batch = uniqueNumbers.slice(index, index + batchSize);
    const result = await fetchTedBatch(batch);
    for (const [number, value] of result) notices.set(number, value);
    process.stdout.write(`[ted-dryrun] ${Math.min(index + batch.length, uniqueNumbers.length)}/${uniqueNumbers.length} notices abgefragt\n`);
    if (index + batchSize < uniqueNumbers.length) await sleep(250);
  }

  const tenderResults = withExternalId.map((row) => {
    const publicationNumber = row.externalId!.trim();
    const notice = notices.get(publicationNumber) ?? null;
    return {
      tenderId: row.id,
      publicationNumber,
      title: row.title,
      deadlineAt: row.deadlineAt?.toISOString() ?? null,
      found: notice !== null,
      lots: notice?.lots ?? [],
      submissionUrls: notice?.submissionUrls ?? [],
      documentsUrls: notice?.documentsUrls ?? [],
    };
  });

  const missing = withExternalId.filter((row) => !notices.has(row.externalId!.trim())).map((row) => ({
    tenderId: row.id,
    publicationNumber: row.externalId!.trim(),
  }));

  const output = {
    generatedAt: new Date().toISOString(),
    source: "ted",
    api: TED_SEARCH_URL,
    fields,
    dryRun: true,
    counts: {
      activeQualifiedTedTenders: rows.length,
      withValidPublicationNumber: withExternalId.length,
      uniquePublicationNumbers: uniqueNumbers.length,
      noticesReturned: notices.size,
      withSubmissionUrl: tenderResults.filter((item) => item.submissionUrls.length > 0).length,
      withDocumentsUrl: tenderResults.filter((item) => item.documentsUrls.length > 0).length,
      withMultipleLots: tenderResults.filter((item) => item.lots.length > 1).length,
      withoutSubmissionUrl: tenderResults.filter((item) => item.found && item.submissionUrls.length === 0).length,
      notFoundAtTed: missing.length,
    },
    tenders: tenderResults,
    missing,
  };

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, `${JSON.stringify(output, null, 2)}\n`, "utf8");
  console.log(JSON.stringify({ outPath, counts: output.counts }, null, 2));
}

main()
  .then(async () => {
    const { closeDatabase } = await import("../lib/db");
    await closeDatabase();
  })
  .catch(async (error) => {
    console.error("[ted-dryrun] fehlgeschlagen:", error instanceof Error ? error.message : error);
    try {
      const { closeDatabase } = await import("../lib/db");
      await closeDatabase();
    } catch {
      // ignore close errors
    }
    process.exit(1);
  });
