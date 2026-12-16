import { sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { settings } from "@/lib/config";
import { sendEmail } from "@/lib/email";
import { getPublicSourceDisabledReason } from "@/lib/public-source-registry";
import {
  JOB_CACHE_DETAIL,
  JOB_FETCH_DOCUMENTS,
  JOB_PARSE,
  JOB_SCORE,
  JOB_SCRAPE_PUBLIC,
  JOB_STRUCTURE,
  JOB_SYNC_MEILI,
  type JsonValue,
} from "@/lib/types";

// Schwellenwerte der ersten Version: bekanntes Grundrauschen (einzelne Portal-
// Aussetzer, kleine Quellen) darf keinen Alarm auslösen.
const DOWNLOAD_FAILURE_MIN_COUNT = 20;
const DOWNLOAD_FAILURE_MIN_RATE = 0.3;
const ZERO_DOC_MIN_TENDERS = 30;
const ZERO_DOC_MIN_SHARE = 0.8;
const QUEUE_LATENCY_WARN_MS = 60 * 60_000;
const QUEUE_LATENCY_CRIT_MS = 180 * 60_000;
const FAILED_JOBS_WARN_COUNT = 20;
const MEILI_SYNC_MAX_RUNS = 40;
const MEILI_SYNC_MAX_MEDIAN_MS = 600_000;
const PENDING_CRITICAL_WARN_MS = 3 * 60 * 60_000;
const SOURCE_SUCCESS_WINDOW_MS = 48 * 60 * 60_000;

/** Tägliche Laufzeit des Audits (UTC), außerhalb der Scraping-Spitzen. */
export const QUALITY_AUDIT_UTC_HOUR = 5;
export const QUALITY_AUDIT_UTC_MINUTE = 30;

const LATENCY_JOB_TYPES = [JOB_FETCH_DOCUMENTS, JOB_PARSE, JOB_STRUCTURE, JOB_SCORE];
const PENDING_CRITICAL_JOB_TYPES = [
  JOB_FETCH_DOCUMENTS,
  JOB_PARSE,
  JOB_STRUCTURE,
  JOB_SCORE,
  JOB_CACHE_DETAIL,
  JOB_SCRAPE_PUBLIC,
];

export type QualityAuditSeverity = "warn" | "crit";

export type QualityAuditCode =
  | "download_failure_rate"
  | "source_zero_documents"
  | "queue_latency"
  | "failed_jobs"
  | "meili_sync_runs"
  | "meili_sync_duration"
  | "pending_critical_job"
  | "source_stale";

export type QualityAuditFinding = {
  severity: QualityAuditSeverity;
  code: QualityAuditCode;
  message: string;
  details: Record<string, string | number>;
};

export type QualityAuditMetrics = {
  generatedAt: Date;
  /** Downloads pro URL-Host (letzte 7 Tage, nur download_status failed/downloaded). */
  downloadHosts: { host: string; failed: number; downloaded: number }[];
  /** Neue Ausschreibungen pro Quelle (letzte 7 Tage) und Anteil ohne geparstes Dokument. */
  sourceDocs: { sourceKey: string; tenders: number; zeroDoc: number }[];
  /** Median-Wartezeit vom Anlegen bis zum Start pro Job-Typ (24 h). */
  queueLatency: { type: string; count: number; p50Ms: number }[];
  /** Endgültig fehlgeschlagene Jobs pro Typ (24 h). */
  failedJobs: { type: string; count: number }[];
  meiliSync: { runs: number; medianMs: number | null };
  /** Ältester wartender Job der Pipeline-Typen; null, wenn keiner wartet. */
  oldestPendingCritical: { type: string; ageMs: number } | null;
  /** Letzter erfolgreicher Lauf pro Quelle; Alter null = noch nie erfolgreich. */
  sourceRuns: {
    sourceKey: string;
    lastSuccessAgeMs: number | null;
    lastRunStatus: string | null;
    lastRunAgeMs: number | null;
  }[];
  disabledSourceKeys: string[];
};

const percent = (value: number): string => `${Math.round(value * 100)} %`;
const minutes = (ms: number): number => Math.round(ms / 60_000);
const hours = (ms: number): string => (ms / 3_600_000).toFixed(1).replace(".", ",");
const pad = (value: number): string => String(value).padStart(2, "0");

const formatAuditTimestamp = (at: Date): string =>
  `${pad(at.getUTCDate())}.${pad(at.getUTCMonth() + 1)}.${at.getUTCFullYear()} ${pad(at.getUTCHours())}:${pad(at.getUTCMinutes())} UTC`;

export const evaluateQualityAudit = (metrics: QualityAuditMetrics): QualityAuditFinding[] => {
  const findings: QualityAuditFinding[] = [];

  for (const row of metrics.downloadHosts) {
    const total = row.failed + row.downloaded;
    if (total === 0) continue;
    const rate = row.failed / total;
    if (row.failed >= DOWNLOAD_FAILURE_MIN_COUNT && rate >= DOWNLOAD_FAILURE_MIN_RATE) {
      findings.push({
        severity: "crit",
        code: "download_failure_rate",
        message: `Download-Ausfallrate ${percent(rate)} bei ${row.host}: ${row.failed} fehlgeschlagen, ${row.downloaded} geladen (letzte 7 Tage)`,
        details: { host: row.host, failed: row.failed, downloaded: row.downloaded, failure_rate: percent(rate) },
      });
    }
  }

  for (const row of metrics.sourceDocs) {
    if (row.tenders < ZERO_DOC_MIN_TENDERS || metrics.disabledSourceKeys.includes(row.sourceKey)) continue;
    const share = row.zeroDoc / row.tenders;
    if (share >= ZERO_DOC_MIN_SHARE) {
      findings.push({
        severity: "warn",
        code: "source_zero_documents",
        message: `Quelle ${row.sourceKey}: ${percent(share)} der ${row.tenders} neuen Ausschreibungen ohne geparstes Dokument (letzte 7 Tage)`,
        details: { source_key: row.sourceKey, tenders: row.tenders, zero_doc: row.zeroDoc, zero_doc_share: percent(share) },
      });
    }
  }

  for (const row of metrics.queueLatency) {
    const severity: QualityAuditSeverity | null = row.p50Ms > QUEUE_LATENCY_CRIT_MS
      ? "crit"
      : row.p50Ms > QUEUE_LATENCY_WARN_MS ? "warn" : null;
    if (!severity) continue;
    findings.push({
      severity,
      code: "queue_latency",
      message: `Wartezeit ${row.type}: Median ${minutes(row.p50Ms)} min vor dem Start (${row.count} Jobs, 24 h)`,
      details: { type: row.type, p50_ms: Math.round(row.p50Ms), jobs: row.count },
    });
  }

  for (const row of metrics.failedJobs) {
    if (row.count <= FAILED_JOBS_WARN_COUNT) continue;
    findings.push({
      severity: "warn",
      code: "failed_jobs",
      message: `${row.count} endgültig fehlgeschlagene Jobs (${row.type}) in 24 h`,
      details: { type: row.type, count: row.count },
    });
  }

  if (metrics.meiliSync.runs > MEILI_SYNC_MAX_RUNS) {
    findings.push({
      severity: "warn",
      code: "meili_sync_runs",
      message: `Meilisearch-Sync: ${metrics.meiliSync.runs} Läufe in 24 h`,
      details: { runs: metrics.meiliSync.runs },
    });
  }
  if ((metrics.meiliSync.medianMs ?? 0) > MEILI_SYNC_MAX_MEDIAN_MS) {
    findings.push({
      severity: "warn",
      code: "meili_sync_duration",
      message: `Meilisearch-Sync: Median-Laufzeit ${minutes(metrics.meiliSync.medianMs ?? 0)} min in 24 h`,
      details: { median_ms: Math.round(metrics.meiliSync.medianMs ?? 0) },
    });
  }

  if (metrics.oldestPendingCritical && metrics.oldestPendingCritical.ageMs > PENDING_CRITICAL_WARN_MS) {
    findings.push({
      severity: "warn",
      code: "pending_critical_job",
      message: `Ältester wartender Job (${metrics.oldestPendingCritical.type}) wartet seit ${hours(metrics.oldestPendingCritical.ageMs)} h`,
      details: { ...metrics.oldestPendingCritical },
    });
  }

  for (const row of metrics.sourceRuns) {
    if (metrics.disabledSourceKeys.includes(row.sourceKey)) continue;
    if (row.lastSuccessAgeMs !== null && row.lastSuccessAgeMs <= SOURCE_SUCCESS_WINDOW_MS) continue;
    const lastRun = row.lastRunAgeMs === null
      ? "kein Lauf bekannt"
      : `letzter Lauf ${row.lastRunStatus ?? "unbekannt"} vor ${hours(row.lastRunAgeMs)} h`;
    findings.push({
      severity: "warn",
      code: "source_stale",
      message: `Quelle ${row.sourceKey}: kein erfolgreicher Lauf seit 48 h (${lastRun})`,
      details: {
        source_key: row.sourceKey,
        last_success_age_ms: row.lastSuccessAgeMs === null ? "never" : Math.round(row.lastSuccessAgeMs),
      },
    });
  }

  const rank = { crit: 0, warn: 1 } as const;
  return findings.sort((a, b) => rank[a.severity] - rank[b.severity]);
};

/** Fällig, sobald die tägliche Laufzeit (UTC) erreicht ist und seitdem kein Audit lief. */
export const isQualityAuditDue = (now: Date, lastRunCreatedAt: Date | null): boolean => {
  const dueAt = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate(),
    QUALITY_AUDIT_UTC_HOUR,
    QUALITY_AUDIT_UTC_MINUTE,
  );
  return now.getTime() >= dueAt && (lastRunCreatedAt === null || lastRunCreatedAt.getTime() < dueAt);
};

const collectDownloadHosts = () => db.execute(sql`
  SELECT lower(substring(url from '^[a-zA-Z]+://([^/?#]+)')) AS host,
         count(*) FILTER (WHERE download_status = 'failed') AS failed,
         count(*) FILTER (WHERE download_status = 'downloaded') AS downloaded
  FROM documents
  WHERE download_status IN ('failed', 'downloaded')
    AND updated_at > now() - interval '7 days'
    AND url ~ '^[a-zA-Z]+://'
  GROUP BY 1
`);

const collectSourceDocs = () => db.execute(sql`
  SELECT t.source_key,
         count(*) AS tenders,
         count(*) FILTER (WHERE NOT EXISTS (
           SELECT 1 FROM documents d WHERE d.tender_id = t.id AND d.parse_status = 'parsed'
         )) AS zero_doc
  FROM tenders t
  WHERE t.created_at > now() - interval '7 days' AND t.source_key IS NOT NULL
  GROUP BY t.source_key
`);

const collectQueueLatency = () => db.execute(sql`
  SELECT type,
         count(*) AS jobs,
         percentile_cont(0.5) WITHIN GROUP (ORDER BY queue_latency_ms) AS p50_ms
  FROM jobs
  WHERE started_at > now() - interval '24 hours'
    AND queue_latency_ms IS NOT NULL
    AND type IN (${sql.join(LATENCY_JOB_TYPES.map((type) => sql`${type}`), sql`, `)})
  GROUP BY type
`);

const collectFailedJobs = () => db.execute(sql`
  SELECT type, count(*) AS jobs
  FROM jobs
  WHERE status = 'failed' AND finished_at > now() - interval '24 hours'
  GROUP BY type
`);

const collectMeiliSync = () => db.execute(sql`
  SELECT count(*) AS runs,
         percentile_cont(0.5) WITHIN GROUP (ORDER BY duration_ms) FILTER (WHERE status = 'done') AS median_ms
  FROM jobs
  WHERE type = ${JOB_SYNC_MEILI} AND started_at > now() - interval '24 hours'
`);

// run_after liegt bei geplanten Jobs in der Zukunft; gezählt wird die Zeit, die
// der Job tatsächlich wartet, nicht sein Alter.
const collectOldestPendingCritical = () => db.execute(sql`
  SELECT type,
         EXTRACT(EPOCH FROM (now() - min(greatest(created_at, run_after)))) * 1000 AS age_ms
  FROM jobs
  WHERE status = 'pending'
    AND type IN (${sql.join(PENDING_CRITICAL_JOB_TYPES.map((type) => sql`${type}`), sql`, `)})
  GROUP BY type
  ORDER BY age_ms DESC
  LIMIT 1
`);

// public_scrape_runs trägt scope_source_key nur für Quellen-Jobs (Continuations,
// Detail-Läufe); Quellen, die nur im Full-Run laufen, stehen allein in
// public_source_runs. Erfolgreich ist ein Lauf, wenn der Quellen-Job 'success'
// ist oder die Quelle in einem Full-Run 'success'/'empty' lief.
const collectSourceRuns = () => db.execute(sql`
  WITH ok AS (
    SELECT scope_source_key AS source_key, finished_at
    FROM public_scrape_runs
    WHERE status = 'success' AND scope_source_key IS NOT NULL
    UNION
    SELECT source_key, finished_at
    FROM public_source_runs
    WHERE status IN ('success', 'empty')
  )
  SELECT keys.source_key,
         EXTRACT(EPOCH FROM (now() - max(ok.finished_at))) * 1000 AS last_success_age_ms,
         last.last_status,
         EXTRACT(EPOCH FROM (now() - last.last_finished_at)) * 1000 AS last_run_age_ms
  FROM (SELECT DISTINCT source_key FROM ok UNION SELECT DISTINCT source_key FROM public_source_runs) keys
  LEFT JOIN ok ON ok.source_key = keys.source_key
  LEFT JOIN LATERAL (
    -- DESC NULLS FIRST bedient den Index (source_key, finished_at) rückwärts;
    -- DESC NULLS LAST sortiert für Quellen mit Hunderttausenden Läufen alles.
    SELECT status AS last_status, COALESCE(finished_at, started_at) AS last_finished_at
    FROM public_source_runs s
    WHERE s.source_key = keys.source_key
    ORDER BY finished_at DESC NULLS FIRST
    LIMIT 1
  ) last ON TRUE
  GROUP BY keys.source_key, last.last_status, last.last_finished_at
`);

export const collectQualityAuditMetrics = async (): Promise<QualityAuditMetrics> => {
  const generatedAt = new Date();
  const [downloadHosts, sourceDocs, queueLatency, failedJobs, meiliSync, oldestPending, sourceRunRows] = await Promise.all([
    collectDownloadHosts(),
    collectSourceDocs(),
    collectQueueLatency(),
    collectFailedJobs(),
    collectMeiliSync(),
    collectOldestPendingCritical(),
    collectSourceRuns(),
  ]);

  const nullableNumber = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value));
  const sourceRuns = sourceRunRows.map((row) => ({
    sourceKey: String(row.source_key),
    lastSuccessAgeMs: nullableNumber(row.last_success_age_ms),
    lastRunStatus: row.last_status === null ? null : String(row.last_status),
    lastRunAgeMs: nullableNumber(row.last_run_age_ms),
  }));
  const sourceKeys = new Set([
    ...sourceDocs.map((row) => String(row.source_key)),
    ...sourceRuns.map((row) => row.sourceKey),
  ]);

  return {
    generatedAt,
    downloadHosts: downloadHosts.map((row) => ({
      host: String(row.host),
      failed: Number(row.failed),
      downloaded: Number(row.downloaded),
    })),
    sourceDocs: sourceDocs.map((row) => ({
      sourceKey: String(row.source_key),
      tenders: Number(row.tenders),
      zeroDoc: Number(row.zero_doc),
    })),
    queueLatency: queueLatency.map((row) => ({
      type: String(row.type),
      count: Number(row.jobs),
      p50Ms: Number(row.p50_ms),
    })),
    failedJobs: failedJobs.map((row) => ({ type: String(row.type), count: Number(row.jobs) })),
    meiliSync: {
      runs: Number(meiliSync[0]?.runs ?? 0),
      medianMs: nullableNumber(meiliSync[0]?.median_ms),
    },
    oldestPendingCritical: oldestPending[0]
      ? { type: String(oldestPending[0].type), ageMs: Number(oldestPending[0].age_ms) }
      : null,
    sourceRuns,
    disabledSourceKeys: [...sourceKeys].filter((key) => getPublicSourceDisabledReason(key) !== null),
  };
};

export const formatQualityAuditReport = (generatedAt: Date, findings: QualityAuditFinding[]): string => {
  const crit = findings.filter((finding) => finding.severity === "crit").length;
  return [
    `[quality-audit] Qualitäts-Audit ${formatAuditTimestamp(generatedAt)}: ${crit} kritisch, ${findings.length - crit} Warnung(en)`,
    ...findings.map((finding) => `  [${finding.severity === "crit" ? "KRITISCH" : "WARNUNG"}] (${finding.code}) ${finding.message}`),
  ].join("\n");
};

const escapeHtml = (value: string): string => value
  .replace(/&/g, "&amp;")
  .replace(/</g, "&lt;")
  .replace(/>/g, "&gt;")
  .replace(/"/g, "&quot;");

export const buildQualityAuditMail = (generatedAt: Date, findings: QualityAuditFinding[]): { subject: string; html: string } => {
  const crit = findings.filter((finding) => finding.severity === "crit").length;
  const cell = "padding: 8px; border-bottom: 1px solid #e2e8f0;";
  const rows = findings.map((finding) => `\
<tr>
  <td style="${cell} white-space: nowrap; font-weight: 700; color: ${finding.severity === "crit" ? "#b91c1c" : "#b45309"};">${finding.severity === "crit" ? "KRITISCH" : "Warnung"}</td>
  <td style="${cell} color: #334155;">${escapeHtml(finding.message)}</td>
</tr>`).join("\n");
  return {
    subject: `TenderHunter Qualitäts-Audit: ${crit} kritisch, ${findings.length - crit} Warnung(en)`,
    html: `
      <div style="font-family: system-ui, sans-serif; max-width: 720px; margin: 0 auto; padding: 32px;">
        <h1 style="color: #0d5c80;">Qualitäts-Audit TenderHunter</h1>
        <p style="color: #334155; font-size: 16px; line-height: 1.7;">
          ${findings.length} Auffälligkeit(en) vom ${formatAuditTimestamp(generatedAt)}: ${crit} kritisch, ${findings.length - crit} Warnung(en).
        </p>
        <table style="border-collapse: collapse; width: 100%; font-size: 15px;">${rows}</table>
        <p style="color: #64748b; font-size: 14px; margin-top: 24px;">
          Automatisch erzeugt vom nächtlichen Qualitäts-Audit (Job quality_audit). Details: <code>docker exec -w /app tenderhunter-worker node_modules/.bin/tsx scripts/quality-audit.ts --json</code>
        </p>
      </div>
    `,
  };
};

export type QualityAuditSummary = {
  findings: number;
  crit: number;
  warn: number;
  notified: boolean;
};

/** Sendet eine Report-Mail; false ohne konfigurierten Empfänger oder bei Mailfehler. */
export const sendQualityAuditNotification = async (generatedAt: Date, findings: QualityAuditFinding[]): Promise<boolean> => {
  const recipients = settings.qualityAuditAlertEmails;
  if (recipients.length === 0) return false;
  return sendEmail({ to: recipients.join(", "), ...buildQualityAuditMail(generatedAt, findings) });
};

/** Wirft wegen Auffälligkeiten nie; ohne Empfänger oder bei Mailfehler bleibt der Report im Log. */
export const runQualityAudit = async ({ notify = false }: { notify?: boolean } = {}): Promise<Record<string, JsonValue>> => {
  const metrics = await collectQualityAuditMetrics();
  const findings = evaluateQualityAudit(metrics);
  const crit = findings.filter((finding) => finding.severity === "crit").length;
  const summary: QualityAuditSummary = { findings: findings.length, crit, warn: findings.length - crit, notified: false };
  if (findings.length === 0) {
    console.log(`[quality-audit] ${formatAuditTimestamp(metrics.generatedAt)}: keine Auffälligkeiten.`);
    return summary;
  }

  const report = formatQualityAuditReport(metrics.generatedAt, findings);
  if (notify) summary.notified = await sendQualityAuditNotification(metrics.generatedAt, findings);
  if (summary.notified) {
    console.log(`[quality-audit] Report per E-Mail gesendet:\n${report}`);
  } else if (notify && settings.qualityAuditAlertEmails.length === 0) {
    console.warn(`[quality-audit] Kein Empfänger konfiguriert (QUALITY_AUDIT_ALERT_EMAIL), Report nur im Log:\n${report}`);
  } else if (notify) {
    console.warn(`[quality-audit] E-Mail fehlgeschlagen, Report im Log:\n${report}`);
  } else {
    console.warn(report);
  }
  return summary;
};
