/**
 * Before/after KPI report for the worker queue and data quality.
 * Read-only. Run inside a container that reaches the database:
 *   docker exec -w /app tenderhunter-worker node_modules/.bin/tsx scripts/queue-kpi-report.ts [--hours 24] [--doc-hours 168]
 */
import postgres from "postgres";

const connectionString = process.env.DATABASE_URL ?? "postgresql://tenderhunter:tenderhunter@localhost:5432/tenderhunter";
const arg = (name: string, fallback: number): number => {
  const index = process.argv.indexOf(name);
  const value = index >= 0 ? Number(process.argv[index + 1]) : NaN;
  return Number.isFinite(value) && value > 0 ? value : fallback;
};
const HOURS = arg("--hours", 24);
const DOC_HOURS = arg("--doc-hours", 168);

const pad = (value: string | number, width: number): string => String(value).padEnd(width);
const num = (value: unknown): number => (value === null || value === undefined ? Number.NaN : Number(value));
const fmt = (value: number, digits = 1): string => (Number.isFinite(value) ? value.toFixed(digits) : "-");

type Row = Record<string, unknown>;
type Cell = string | number;

const printTable = (title: string, columns: string[], rows: Cell[][]): void => {
  console.log(`\n== ${title}`);
  console.log(columns.map((column, index) => pad(column, index === 0 ? 34 : 12)).join(""));
  for (const row of rows) {
    console.log(row.map((cell, index) => pad(typeof cell === "number" ? fmt(cell) : String(cell ?? ""), index === 0 ? 34 : 12)).join(""));
  }
};

async function main(): Promise<void> {
  const client = postgres(connectionString, { max: 1, transform: { column: { from: (name: string) => name } } });

  try {
    const windowSql = new Date(Date.now() - HOURS * 3_600_000);
    const docWindowSql = new Date(Date.now() - DOC_HOURS * 3_600_000);

    // 1. Slot budget per job type
    const budget = await client<Row[]>`
      SELECT type, count(*)::int AS jobs,
        round((sum(duration_ms) / 3600000.0)::numeric, 2) AS slot_hours,
        percentile_cont(0.5) WITHIN GROUP (ORDER BY duration_ms / 1000.0) AS p50_s,
        percentile_cont(0.9) WITHIN GROUP (ORDER BY duration_ms / 1000.0) AS p90_s,
        percentile_cont(0.5) WITHIN GROUP (ORDER BY queue_latency_ms / 60000.0) AS p50_wait_min,
        percentile_cont(0.9) WITHIN GROUP (ORDER BY queue_latency_ms / 60000.0) AS p90_wait_min
      FROM jobs
      WHERE status = 'done' AND finished_at > ${windowSql} AND duration_ms IS NOT NULL
      GROUP BY type ORDER BY slot_hours DESC`;
    printTable(`Slot budget, finished jobs of the last ${HOURS} h (8 slots = ${8 * HOURS} slot-h)`,
      ["type", "jobs", "slot_hours", "p50_s", "p90_s", "p50_wait_min", "p90_wait_min"],
      budget.map((row) => [String(row.type ?? ""), num(row.jobs), num(row.slot_hours), num(row.p50_s), num(row.p90_s), num(row.p50_wait_min), num(row.p90_wait_min)]));
    const totalSlotHours = budget.reduce((sum, row) => sum + (num(row.slot_hours) || 0), 0);
    console.log(`   total slot-h: ${totalSlotHours.toFixed(1)} of ${8 * HOURS} (${((totalSlotHours / (8 * HOURS)) * 100).toFixed(0)} %)`);

    // 2. Max concurrency per slow type (event sweep over started/finished intervals)
    const concurrencyRows: Cell[][] = [];
    for (const type of ["cache_detail", "scrape_public_tenders", "sync_meilisearch", "fetch_documents"]) {
      const rows = await client<Row[]>`
        SELECT coalesce(max(peak), 0)::int AS peak FROM (
          SELECT sum(delta) OVER (ORDER BY t, delta) AS peak FROM (
            SELECT started_at AS t, 1 AS delta FROM jobs
            WHERE type = ${type} AND started_at > ${windowSql}
            UNION ALL
            SELECT finished_at AS t, -1 AS delta FROM jobs
            WHERE type = ${type} AND started_at > ${windowSql} AND finished_at IS NOT NULL
          ) events
        ) sweep`;
      concurrencyRows.push([type, num(rows[0]?.peak)]);
    }
    printTable("Max concurrency per type (same window)", ["type", "max_parallel"], concurrencyRows);

    // 3. TED batch latency per stage
    const tedStages = await client<Row[]>`
      SELECT j.type, count(*)::int AS jobs,
        percentile_cont(0.5) WITHIN GROUP (ORDER BY j.queue_latency_ms / 60000.0) AS p50_wait_min,
        percentile_cont(0.9) WITHIN GROUP (ORDER BY j.queue_latency_ms / 60000.0) AS p90_wait_min,
        percentile_cont(0.5) WITHIN GROUP (ORDER BY j.duration_ms / 1000.0) AS p50_run_s
      FROM jobs j
      WHERE j.status = 'done' AND j.finished_at > ${windowSql} AND j.queue_latency_ms IS NOT NULL
        AND j.payload->>'tender_id' IN (SELECT id::text FROM tenders WHERE source_key = 'ted' AND created_at > ${windowSql})
      GROUP BY j.type ORDER BY 3 DESC`;
    printTable("TED tenders created in the window: queue wait per stage", ["stage", "jobs", "p50_wait_min", "p90_wait_min", "p50_run_s"],
      tedStages.map((row) => [String(row.type ?? ""), num(row.jobs), num(row.p50_wait_min), num(row.p90_wait_min), num(row.p50_run_s)]));
    const e2e = await client<Row[]>`
      SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM (s.finished_at - t.created_at)) / 60) AS p50_min,
        percentile_cont(0.9) WITHIN GROUP (ORDER BY extract(epoch FROM (s.finished_at - t.created_at)) / 60) AS p90_min,
        count(*)::int AS n
      FROM tenders t
      JOIN LATERAL (
        SELECT min(finished_at) AS finished_at FROM jobs s
        WHERE s.type = 'score_tender' AND s.status = 'done' AND s.payload->>'tender_id' = t.id::text
      ) s ON true
      WHERE t.source_key = 'ted' AND t.created_at > ${windowSql}`;
    printTable("TED end-to-end created -> scored", ["metric", "p50_min", "p90_min", "n"], [["ted", num(e2e[0]?.p50_min), num(e2e[0]?.p90_min), num(e2e[0]?.n)]]);

    // 4. Meilisearch sync
    const meili = await client<Row[]>`
      SELECT count(*)::int AS runs,
        percentile_cont(0.5) WITHIN GROUP (ORDER BY duration_ms / 1000.0) AS p50_s,
        percentile_cont(0.9) WITHIN GROUP (ORDER BY duration_ms / 1000.0) AS p90_s,
        round((sum(duration_ms) / 3600000.0)::numeric, 2) AS slot_hours,
        count(*) FILTER (WHERE duration_ms < 120000)::int AS under_2min
      FROM jobs WHERE type = 'sync_meilisearch' AND status = 'done' AND finished_at > ${windowSql}`;
    printTable("Meilisearch sync", ["metric", "runs", "p50_s", "p90_s", "slot_hours", "under_2min"],
      [["sync_meilisearch", num(meili[0]?.runs), num(meili[0]?.p50_s), num(meili[0]?.p90_s), num(meili[0]?.slot_hours), num(meili[0]?.under_2min)]]);

    // 5. Document download failures per host
    const hosts = await client<Row[]>`
      SELECT regexp_replace(split_part(url, '/', 3), '^www\.', '') AS host,
        count(*) FILTER (WHERE download_status = 'failed')::int AS failed,
        count(*) FILTER (WHERE download_status = 'downloaded')::int AS downloaded,
        count(*) FILTER (WHERE download_status = 'failed' AND error_message LIKE '%404%')::int AS http_404
      FROM documents
      WHERE updated_at > ${docWindowSql} AND url LIKE 'http%'
      GROUP BY 1 HAVING count(*) FILTER (WHERE download_status = 'failed') >= 10
      ORDER BY failed DESC LIMIT 12`;
    printTable(`Document downloads per host, documents touched in the last ${DOC_HOURS / 24} d (hosts with >= 10 failures)`,
      ["host", "failed", "downloaded", "http_404"],
      hosts.map((row) => [String(row.host ?? ""), num(row.failed), num(row.downloaded), num(row.http_404)]));
    const docTotals = await client<Row[]>`
      SELECT count(*) FILTER (WHERE download_status = 'failed')::int AS failed,
        count(*) FILTER (WHERE download_status = 'downloaded')::int AS downloaded,
        count(*) FILTER (WHERE download_status = 'downloaded' AND parse_status = 'parsed')::int AS parsed
      FROM documents WHERE updated_at > ${docWindowSql}`;
    printTable("Document totals (same window)", ["metric", "failed", "downloaded", "parsed"],
      [["documents", num(docTotals[0]?.failed), num(docTotals[0]?.downloaded), num(docTotals[0]?.parsed)]]);
    // All-time stock: the eVergabe redirect-404 family the link-resolution fix targets
    const family = await client<Row[]>`
      SELECT count(*)::int AS failed_404,
        count(DISTINCT d.tender_id)::int AS tenders,
        count(*) FILTER (WHERE t.deadline_at IS NULL OR t.deadline_at > now())::int AS unexpired
      FROM documents d JOIN tenders t ON t.id = d.tender_id
      WHERE d.download_status = 'failed' AND d.error_message LIKE '%404%'
        AND d.url ~ '/(VMPCenter|VMPSatellite|Vergabe|Satellite)/(public|notice)/'`;
    printTable("eVergabe redirect family, all time (link-resolution bug)", ["metric", "failed_404", "tenders", "unexpired"],
      [["documents", num(family[0]?.failed_404), num(family[0]?.tenders), num(family[0]?.unexpired)]]);

    // 6. Failed jobs per type
    const failedJobs = await client<Row[]>`
      SELECT type, count(*)::int AS failed FROM jobs
      WHERE status = 'failed' AND finished_at > ${windowSql} GROUP BY type ORDER BY failed DESC`;
    printTable("Failed jobs per type (window)", ["type", "failed"], failedJobs.map((row) => [String(row.type ?? ""), num(row.failed)]));

    // 7. New tenders per source with readiness
    const sources = await client<Row[]>`
      SELECT coalesce(t.source_key, t.source) AS source, count(*)::int AS tenders,
        count(*) FILTER (WHERE t.quality_status = 'qualified')::int AS qualified,
        count(*) FILTER (WHERE t.readiness_status IN ('ready', 'partial'))::int AS scorable,
        count(*) FILTER (WHERE NOT EXISTS (SELECT 1 FROM documents d WHERE d.tender_id = t.id AND d.parse_status = 'parsed'))::int AS zero_docs,
        count(*) FILTER (WHERE t.duplicate_of_tender_id IS NOT NULL)::int AS duplicates
      FROM tenders t WHERE t.created_at > ${windowSql}
      GROUP BY 1 ORDER BY tenders DESC LIMIT 14`;
    printTable("Tenders created in the window, by source", ["source", "tenders", "qualified", "scorable", "zero_docs", "duplicates"],
      sources.map((row) => [String(row.source ?? ""), num(row.tenders), num(row.qualified), num(row.scorable), num(row.zero_docs), num(row.duplicates)]));

    // 8. Duplicate title groups (qualified tenders, last 4 days)
    const dup = await client<Row[]>`
      SELECT count(*)::int AS groups, coalesce(sum(n), 0)::int AS tenders FROM (
        SELECT count(*) AS n FROM tenders
        WHERE quality_status = 'qualified' AND created_at > now() - interval '4 days'
        GROUP BY lower(regexp_replace(title, '\s+', ' ', 'g'))
        HAVING count(*) > 1
      ) g`;
    printTable("Qualified tenders (last 4 days) sharing an identical normalised title", ["metric", "groups", "tenders"],
      [["title groups", num(dup[0]?.groups), num(dup[0]?.tenders)]]);

    // 9. BEMZ open-data layer (only once the table exists)
    const bemzExists = await client<Row[]>`SELECT to_regclass('public.bemz_notices') IS NOT NULL AS present`;
    if (num(bemzExists[0]?.present) === 1) {
      const bemz = await client<Row[]>`
        SELECT (SELECT count(*) FROM bemz_notices)::int AS notices,
          (SELECT count(*) FROM bemz_notices WHERE domain_json IS NOT NULL)::int AS detailed,
          (SELECT count(*) FROM bemz_notices WHERE publication_date > (now() - interval '1 day')::date)::int AS last_day,
          (SELECT count(*) FROM tenders WHERE source_key = 'bemz')::int AS bemz_tenders`;
      printTable("BEMZ open data", ["metric", "notices", "detailed", "last_day", "bemz_tenders"],
        [["bemz_notices", num(bemz[0]?.notices), num(bemz[0]?.detailed), num(bemz[0]?.last_day), num(bemz[0]?.bemz_tenders)]]);
    }

    // 10. Queue right now
    const nowRows = await client<Row[]>`
      SELECT (SELECT count(*) FROM jobs WHERE status = 'pending')::int AS pending,
        (SELECT count(*) FROM jobs WHERE status = 'running')::int AS running,
        (SELECT extract(epoch FROM (now() - min(created_at))) / 60 FROM jobs WHERE status = 'pending') AS oldest_pending_min`;
    printTable("Queue right now", ["metric", "pending", "running", "oldest_pending_min"],
      [["jobs", num(nowRows[0]?.pending), num(nowRows[0]?.running), num(nowRows[0]?.oldest_pending_min)]]);
  } finally {
    await client.end();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
