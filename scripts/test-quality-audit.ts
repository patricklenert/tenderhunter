import assert from "node:assert/strict";
import {
  buildQualityAuditMail,
  evaluateQualityAudit,
  formatQualityAuditReport,
  isQualityAuditDue,
  type QualityAuditMetrics,
} from "../lib/quality-audit";

const cleanMetrics = (overrides: Partial<QualityAuditMetrics> = {}): QualityAuditMetrics => ({
  generatedAt: new Date("2026-12-16T05:30:00Z"),
  downloadHosts: [{ host: "example.org", failed: 0, downloaded: 100 }],
  sourceDocs: [{ sourceKey: "ted", tenders: 100, zeroDoc: 0 }],
  queueLatency: [{ type: "fetch_documents", count: 10, p50Ms: 5_000 }],
  failedJobs: [{ type: "cache_detail", count: 2 }],
  meiliSync: { runs: 5, medianMs: 20_000 },
  oldestPendingCritical: null,
  sourceRuns: [{ sourceKey: "ted", lastSuccessAgeMs: 3_600_000, lastRunStatus: "success", lastRunAgeMs: 3_600_000 }],
  disabledSourceKeys: [],
  ...overrides,
});

const codes = (metrics: QualityAuditMetrics) => evaluateQualityAudit(metrics).map((finding) => finding.code);

// Saubere Metriken lösen nichts aus.
assert.deepEqual(evaluateQualityAudit(cleanMetrics()), [], "clean metrics produce no findings");

// eVergabe-Fall: 1.010 fehlgeschlagene, 60 geladene Downloads -> kritischer Fund.
const evergabe = evaluateQualityAudit(cleanMetrics({
  downloadHosts: [{ host: "www.evergabe.nrw.de", failed: 1_010, downloaded: 60 }],
}));
assert.equal(evergabe.length, 1);
assert.equal(evergabe[0].severity, "crit");
assert.equal(evergabe[0].code, "download_failure_rate");
assert.match(evergabe[0].message, /www\.evergabe\.nrw\.de/);
assert.equal(evergabe[0].details.failed, 1_010);

// Download-Schwellen: >= 20 Fehler UND >= 30 % Rate.
assert.deepEqual(codes(cleanMetrics({ downloadHosts: [{ host: "a", failed: 19, downloaded: 0 }] })), []);
assert.deepEqual(codes(cleanMetrics({ downloadHosts: [{ host: "a", failed: 20, downloaded: 100 }] })), []);
assert.deepEqual(codes(cleanMetrics({ downloadHosts: [{ host: "a", failed: 30, downloaded: 70 }] })), ["download_failure_rate"]);
assert.deepEqual(codes(cleanMetrics({ downloadHosts: [{ host: "a", failed: 20, downloaded: 40 }] })), ["download_failure_rate"]);

// Null-Dokumente pro Quelle: >= 30 Tender UND >= 80 % ohne geparstes Dokument; deaktivierte Quellen zählen nicht.
assert.deepEqual(codes(cleanMetrics({ sourceDocs: [{ sourceKey: "bund-rss", tenders: 29, zeroDoc: 29 }] })), []);
assert.deepEqual(codes(cleanMetrics({ sourceDocs: [{ sourceKey: "bund-rss", tenders: 30, zeroDoc: 23 }] })), []);
assert.deepEqual(codes(cleanMetrics({ sourceDocs: [{ sourceKey: "bund-rss", tenders: 30, zeroDoc: 24 }] })), ["source_zero_documents"]);
assert.deepEqual(codes(cleanMetrics({
  sourceDocs: [{ sourceKey: "evergabe", tenders: 50, zeroDoc: 50 }],
  disabledSourceKeys: ["evergabe"],
})), []);

// Queue-Latenz: > 60 min warn, > 180 min crit.
assert.deepEqual(codes(cleanMetrics({ queueLatency: [{ type: "fetch_documents", count: 1, p50Ms: 60 * 60_000 }] })), []);
assert.deepEqual(codes(cleanMetrics({ queueLatency: [{ type: "fetch_documents", count: 1, p50Ms: 60 * 60_000 + 1 }] })), ["queue_latency"]);
const latencyCrit = evaluateQualityAudit(cleanMetrics({ queueLatency: [{ type: "fetch_documents", count: 1, p50Ms: 180 * 60_000 + 1 }] }));
assert.equal(latencyCrit[0].severity, "crit");
assert.deepEqual(codes(cleanMetrics({ queueLatency: [{ type: "fetch_documents", count: 1, p50Ms: 180 * 60_000 }] })), ["queue_latency"]);

// Fehlgeschlagene Jobs: > 20 warn.
assert.deepEqual(codes(cleanMetrics({ failedJobs: [{ type: "cache_detail", count: 20 }] })), []);
assert.deepEqual(codes(cleanMetrics({ failedJobs: [{ type: "cache_detail", count: 21 }] })), ["failed_jobs"]);

// Meilisearch-Sync: > 40 Läufe oder Median > 600 s.
assert.deepEqual(codes(cleanMetrics({ meiliSync: { runs: 40, medianMs: 600_000 } })), []);
assert.deepEqual(codes(cleanMetrics({ meiliSync: { runs: 41, medianMs: 600_000 } })), ["meili_sync_runs"]);
assert.deepEqual(codes(cleanMetrics({ meiliSync: { runs: 40, medianMs: 600_001 } })), ["meili_sync_duration"]);

// Ältester wartender kritischer Job: > 3 h warn.
assert.deepEqual(codes(cleanMetrics({ oldestPendingCritical: { type: "fetch_documents", ageMs: 3 * 3_600_000 } })), []);
assert.deepEqual(codes(cleanMetrics({ oldestPendingCritical: { type: "fetch_documents", ageMs: 3 * 3_600_000 + 1 } })), ["pending_critical_job"]);

// Quellen ohne Erfolgslauf seit 48 h; deaktivierte Quellen zählen nicht.
assert.deepEqual(codes(cleanMetrics({ sourceRuns: [{ sourceKey: "ted", lastSuccessAgeMs: 48 * 3_600_000, lastRunStatus: "success", lastRunAgeMs: 48 * 3_600_000 }] })), []);
assert.deepEqual(codes(cleanMetrics({ sourceRuns: [{ sourceKey: "ted", lastSuccessAgeMs: 48 * 3_600_000 + 1, lastRunStatus: "failed", lastRunAgeMs: 48 * 3_600_000 + 1 }] })), ["source_stale"]);
assert.deepEqual(codes(cleanMetrics({ sourceRuns: [{ sourceKey: "ted", lastSuccessAgeMs: null, lastRunStatus: null, lastRunAgeMs: null }] })), ["source_stale"]);
assert.deepEqual(codes(cleanMetrics({
  sourceRuns: [{ sourceKey: "dtvp", lastSuccessAgeMs: null, lastRunStatus: "partial", lastRunAgeMs: 1_000 }],
  disabledSourceKeys: ["dtvp"],
})), []);

// Kritische Funde stehen vor Warnungen.
const sorted = evaluateQualityAudit(cleanMetrics({
  failedJobs: [{ type: "cache_detail", count: 50 }],
  downloadHosts: [{ host: "www.evergabe.nrw.de", failed: 1_010, downloaded: 60 }],
}));
assert.deepEqual(sorted.map((finding) => finding.severity), ["crit", "warn"]);

// Tägliche Fälligkeit ab 05:30 UTC, höchstens einmal pro UTC-Tag.
const beforeDue = new Date("2026-12-16T05:29:59Z");
const atDue = new Date("2026-12-16T05:30:00Z");
assert.equal(isQualityAuditDue(beforeDue, null), false);
assert.equal(isQualityAuditDue(atDue, null), true);
assert.equal(isQualityAuditDue(new Date("2026-12-16T09:00:00Z"), new Date("2026-12-16T05:31:00Z")), false);
assert.equal(isQualityAuditDue(new Date("2026-12-16T09:00:00Z"), new Date("2026-12-16T05:29:00Z")), true);
assert.equal(isQualityAuditDue(new Date("2026-12-16T09:00:00Z"), new Date("2026-12-15T05:31:00Z")), true);

// Report und Mail enthalten den Fund und escapen HTML.
const report = formatQualityAuditReport(cleanMetrics().generatedAt, evergabe);
assert.match(report, /1 kritisch, 0 Warnung\(en\)/);
assert.match(report, /KRITISCH/);
const mail = buildQualityAuditMail(cleanMetrics().generatedAt, [{ ...evergabe[0], message: "<script>x</script>" }]);
assert.match(mail.subject, /1 kritisch, 0 Warnung\(en\)/);
assert.ok(!mail.html.includes("<script>"));
assert.match(mail.html, /&lt;script&gt;/);

console.log("Quality audit tests passed.");
