import { randomUUID } from "node:crypto";
import { settings } from "@/lib/config";
import { processNextJob, cleanupExpiredTenders, cleanupExpiredUsTenders, recoverIncompleteTenderPipelines } from "@/lib/pipeline";
import { enqueueJob, getCappedJobTypes, getCriticalJobTypeOrder, isCriticalJobType, PUBLIC_CONTINUATION_PRIORITY, reapStaleJobs, sanitizeErrorMessage, type JobLane } from "@/lib/queue";
import { serializeSourceItems } from "@/lib/tender-sources";
import { buildPublicContinuationJobKey, shouldRetryFailedPublicFullRun, shouldSchedulePublicContinuation, shouldWaitForPublicContinuations } from "@/lib/public-pagination";
import { getPublicContinuationDelayMs, getPublicSourceDefinition } from "@/lib/public-source-registry";
import { isQualityAuditDue } from "@/lib/quality-audit";
import { JOB_BEMZ_IMPORT, JOB_CRAWL, JOB_DEDUPE_TENDERS, JOB_QUALITY_AUDIT, JOB_SCRAPE_PUBLIC, JOB_SCRAPE_US, type JsonValue } from "@/lib/types";
import { closeDatabase, db } from "@/lib/db";
import { jobs, publicScrapeRuns, publicSourceCursors } from "@/lib/schema";
import { eq, desc, and, or, isNotNull, sql } from "drizzle-orm";
import { isRecoverablePdfJsFlateRejection } from "@/lib/parser";

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const US_SCHEDULE_CHECK_MS = 60 * 1000;
const PUBLIC_SCHEDULE_CHECK_MS = 60 * 1000;
const QUALITY_AUDIT_SCHEDULE_CHECK_MS = 60 * 1000;
const BEMZ_SCHEDULE_CHECK_MS = 60 * 60 * 1000;
const BEMZ_IMPORT_INTERVAL_MS = 24 * 60 * 60 * 1000;
const DEDUPE_SCHEDULE_CHECK_MS = 60 * 1000;
const DEDUPE_INTERVAL_MS = 60 * 60 * 1000;

process.on("unhandledRejection", (reason: unknown) => {
  if (isRecoverablePdfJsFlateRejection(reason)) {
    const message = reason instanceof Error ? reason.message : String(reason);
    console.warn(`[worker] PDF.js FlateDecode-Fehler; Worker läuft weiter: ${sanitizeErrorMessage(message)}`);
    return;
  }
  throw reason;
});

const loadPublicContinuationCursors = async () => db
  .select({
    sourceKey: publicSourceCursors.sourceKey,
    cursorJson: publicSourceCursors.cursorJson,
    exhausted: publicSourceCursors.exhausted,
    continuationRequired: publicSourceCursors.continuationRequired,
    lastStatus: publicSourceCursors.lastStatus,
    lastError: publicSourceCursors.lastError,
  })
  .from(publicSourceCursors)
  .where(eq(publicSourceCursors.continuationRequired, true));

const args = new Set(process.argv.slice(2));
const runOnce = args.has("--once");
const batchArg = process.argv.slice(2).find((arg) => arg.startsWith("--batch="));
const parsedBatchLimit = batchArg ? Number.parseInt(batchArg.slice("--batch=".length), 10) : null;
const runBatchLimit = parsedBatchLimit === null
  ? null
  : Math.max(1, Math.min(Number.isNaN(parsedBatchLimit) ? 1 : parsedBatchLimit, 200));
const withPollingCrawl = args.has("--with-crawl");
const workerIdPrefix = `worker-${process.pid}-${randomUUID().slice(0, 8)}`;

const shouldEnqueuePublicScrape = async (): Promise<boolean> => {
  // Only a pending/running FULL run blocks the next full scrape. Continuation
  // jobs carry payload.source and must never suppress full-run scheduling.
  const activeJobs = await db
    .select({ id: jobs.id, status: jobs.status })
    .from(jobs)
    .where(
      and(
        eq(jobs.type, JOB_SCRAPE_PUBLIC),
        or(eq(jobs.status, "pending"), eq(jobs.status, "running")),
        sql`${jobs.payload} ->> 'source' IS NULL`,
      )
    )
    .limit(1);

  if (activeJobs.length > 0) {
    console.log(`[scheduler] Oeffentliche Ausschreibungen: aktiver Full-Run existiert (${activeJobs[0].status}), ueberspringe.`);
    return false;
  }

  const lastRun = await db
    .select({ status: publicScrapeRuns.status, finishedAt: publicScrapeRuns.finishedAt })
    .from(publicScrapeRuns)
    .where(and(eq(publicScrapeRuns.isFullRun, true), isNotNull(publicScrapeRuns.finishedAt)))
    .orderBy(desc(publicScrapeRuns.finishedAt))
    .limit(1);

  const pendingContinuations = await db
    .select({ id: jobs.id })
    .from(jobs)
    .where(
      and(
        eq(jobs.type, JOB_SCRAPE_PUBLIC),
        or(eq(jobs.status, "pending"), eq(jobs.status, "running")),
        sql`${jobs.payload} ->> 'source' IS NOT NULL`,
      )
    )
    .limit(1);
  const latestFullRun = lastRun[0];
  const now = new Date();
  const retryFailedFullRun = latestFullRun?.status === "failed"
    && shouldRetryFailedPublicFullRun(latestFullRun.finishedAt, now);
  if (shouldWaitForPublicContinuations({
    hasActiveContinuations: pendingContinuations.length > 0,
    lastFullRunFinishedAt: latestFullRun?.finishedAt,
    intervalHours: settings.publicScrapeIntervalHours,
    retryFailedFullRun,
    now,
  })) {
    console.log("[scheduler] Oeffentliche Ausschreibungen: ausstehende Continuation-Jobs, Full-Run noch nicht fällig.");
    return false;
  }
  if (pendingContinuations.length > 0) {
    console.log("[scheduler] Oeffentliche Ausschreibungen: Full-Run fällig trotz ausstehender Continuation-Jobs.");
  }

  if (lastRun.length === 0 || !lastRun[0].finishedAt) {
    console.log("[scheduler] Oeffentliche Ausschreibungen: noch kein Job vorhanden, starte ersten Scrape.");
    return true;
  }

  if (lastRun[0].status === "failed") {
    if (!shouldRetryFailedPublicFullRun(lastRun[0].finishedAt)) {
      console.log("[scheduler] Öffentliche Ausschreibungen: Full-Run fehlgeschlagen, Retry-Cooldown aktiv.");
      return false;
    }
    // A failed full run can fail before its source cursors are persisted, or
    // leave only parked/permanent source cursors behind. Those cursors must
    // not prevent the full scrape from retrying after its cooldown.
    console.log("[scheduler] Oeffentliche Ausschreibungen: letzter Full-Run fehlgeschlagen, starte Recovery-Scrape.");
    return true;
  }

  if (lastRun[0].status === "partial") {
    const continuation = await loadPublicContinuationCursors();
    if (continuation.some((row) => !getPublicSourceDefinition(row.sourceKey)?.disabled && shouldSchedulePublicContinuation(
      row.cursorJson as Record<string, JsonValue>,
      row.exhausted,
      row.continuationRequired,
      row.lastStatus,
      row.lastError,
    ))) {
      console.log("[scheduler] Oeffentliche Ausschreibungen: nicht erschöpfte Quelle vorhanden, starte Recovery.");
      return true;
    }
  }

  const elapsed = Date.now() - lastRun[0].finishedAt.getTime();
  if (elapsed > settings.publicScrapeIntervalHours * 60 * 60 * 1000) {
    console.log(`[scheduler] Oeffentliche Ausschreibungen: letzter Scrape vor ${Math.round(elapsed / 3600000)}h, starte neuen.`);
    return true;
  }

  console.log(`[scheduler] Oeffentliche Ausschreibungen: letzter Scrape vor ${Math.round(elapsed / 3600000)}h, noch nicht noetig.`);
  return false;
};

const enqueuePublicContinuationsIfNeeded = async (): Promise<void> => {
  try {
    // A full run owns the source cursors for all portals. Do not start a
    // continuation beside it, otherwise both jobs can advance the same cursor.
    const activeFullRuns = await db
      .select({ id: jobs.id })
      .from(jobs)
      .where(
        and(
          eq(jobs.type, JOB_SCRAPE_PUBLIC),
          or(eq(jobs.status, "pending"), eq(jobs.status, "running")),
          sql`${jobs.payload} ->> 'source' IS NULL`,
        ),
      )
      .limit(1);
    if (activeFullRuns.length > 0) return;

    const activeContinuationRows = await db
      .select({ sourceKey: sql<string>`${jobs.payload} ->> 'source'` })
      .from(jobs)
      .where(and(
        eq(jobs.type, JOB_SCRAPE_PUBLIC),
        or(eq(jobs.status, "pending"), eq(jobs.status, "running")),
        sql`${jobs.payload} ->> 'source' IS NOT NULL`,
      ));
    const activeContinuationSources = new Set(activeContinuationRows.map((row) => row.sourceKey));

    const cursors = await loadPublicContinuationCursors();

    for (const cursor of cursors.filter((row) => (
      !getPublicSourceDefinition(row.sourceKey)?.disabled && shouldSchedulePublicContinuation(
        row.cursorJson as Record<string, JsonValue>,
        row.exhausted,
        row.continuationRequired,
        row.lastStatus,
        row.lastError,
      ) && !activeContinuationSources.has(row.sourceKey)
    ))) {
      try {
        await enqueueJob(JOB_SCRAPE_PUBLIC, { source: cursor.sourceKey }, {
          jobKey: buildPublicContinuationJobKey(cursor.sourceKey),
          groupKey: "public-scrape",
          // Older document-fetch jobs must be allowed to drain between source
          // continuations; queue aging still lets this work make progress.
          priority: PUBLIC_CONTINUATION_PRIORITY,
          runAfter: new Date(Date.now() + getPublicContinuationDelayMs(cursor.sourceKey)),
          dedupeCompleted: false,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : "unbekannt";
        console.error(`[scheduler] Public-Continuation ${cursor.sourceKey} fehlgeschlagen: ${message}`);
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "unbekannt";
    console.error(`[scheduler] Continuation-Check fehlgeschlagen: ${message}`);
  }
};

const shouldEnqueueUsScrape = async (): Promise<boolean> => {
  const activeJobs = await db
    .select({ id: jobs.id, status: jobs.status })
    .from(jobs)
    .where(and(eq(jobs.type, JOB_SCRAPE_US), or(eq(jobs.status, "pending"), eq(jobs.status, "running"))))
    .limit(1);
  if (activeJobs.length > 0) return false;

  const lastJob = await db
    .select({ createdAt: jobs.createdAt, status: jobs.status, finishedAt: jobs.finishedAt })
    .from(jobs)
    .where(eq(jobs.type, JOB_SCRAPE_US))
    .orderBy(desc(jobs.createdAt))
    .limit(1);
  if (lastJob.length === 0) return true;

  const intervalMs = settings.usScrapeIntervalHours * 60 * 60 * 1000;
  if (lastJob[0].status === "failed") {
    // The queue already exhausted its bounded retries. Do not create a new
    // failed job every scheduler tick; retry again with the normal interval.
    return !lastJob[0].finishedAt || Date.now() - lastJob[0].finishedAt.getTime() > intervalMs;
  }
  return Date.now() - lastJob[0].createdAt.getTime() > intervalMs;
};

const enqueueUsScrapeIfDue = async (): Promise<void> => {
  try {
    if (await shouldEnqueueUsScrape()) {
      await enqueueJob(JOB_SCRAPE_US, {}, { jobKey: JOB_SCRAPE_US, dedupeCompleted: false });
      console.log("[scheduler] scrape_us_tenders job queued.");
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "unknown";
    console.error(`[scheduler] US scrape check failed: ${message}`);
  }
};

const shouldEnqueueQualityAudit = async (): Promise<boolean> => {
  const activeJobs = await db
    .select({ id: jobs.id })
    .from(jobs)
    .where(and(eq(jobs.type, JOB_QUALITY_AUDIT), or(eq(jobs.status, "pending"), eq(jobs.status, "running"))))
    .limit(1);
  if (activeJobs.length > 0) return false;

  const lastJob = await db
    .select({ createdAt: jobs.createdAt })
    .from(jobs)
    .where(eq(jobs.type, JOB_QUALITY_AUDIT))
    .orderBy(desc(jobs.createdAt))
    .limit(1);
  return isQualityAuditDue(new Date(), lastJob[0]?.createdAt ?? null);
};

const enqueueQualityAuditIfDue = async (): Promise<void> => {
  try {
    if (await shouldEnqueueQualityAudit()) {
      await enqueueJob(JOB_QUALITY_AUDIT, {}, { jobKey: JOB_QUALITY_AUDIT, dedupeCompleted: false });
      console.log("[scheduler] quality_audit Job eingereiht.");
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "unbekannt";
    console.error(`[scheduler] Quality-Audit-Check fehlgeschlagen: ${message}`);
  }
};

const shouldEnqueueDedupeTenders = async (): Promise<boolean> => {
  const activeJobs = await db
    .select({ id: jobs.id, status: jobs.status })
    .from(jobs)
    .where(and(eq(jobs.type, JOB_DEDUPE_TENDERS), or(eq(jobs.status, "pending"), eq(jobs.status, "running"))))
    .limit(1);
  if (activeJobs.length > 0) return false;

  const lastJob = await db
    .select({ createdAt: jobs.createdAt, status: jobs.status, finishedAt: jobs.finishedAt })
    .from(jobs)
    .where(eq(jobs.type, JOB_DEDUPE_TENDERS))
    .orderBy(desc(jobs.createdAt))
    .limit(1);
  if (lastJob.length === 0) return true;

  if (lastJob[0].status === "failed") {
    return !lastJob[0].finishedAt || Date.now() - lastJob[0].finishedAt.getTime() > DEDUPE_INTERVAL_MS;
  }
  return Date.now() - lastJob[0].createdAt.getTime() > DEDUPE_INTERVAL_MS;
};

const enqueueDedupeTendersIfDue = async (): Promise<void> => {
  try {
    if (await shouldEnqueueDedupeTenders()) {
      await enqueueJob(JOB_DEDUPE_TENDERS, {}, { jobKey: JOB_DEDUPE_TENDERS, dedupeCompleted: false });
      console.log("[scheduler] dedupe_tenders Job eingereiht.");
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "unbekannt";
    console.error(`[scheduler] Dedupe-Check fehlgeschlagen: ${message}`);
  }
};

const enqueuePublicScrapeIfDue = async (): Promise<void> => {
  try {
    if (await shouldEnqueuePublicScrape()) {
      await enqueueJob(JOB_SCRAPE_PUBLIC, {}, { jobKey: JOB_SCRAPE_PUBLIC, groupKey: "public-scrape", dedupeCompleted: false });
      console.log("[scheduler] scrape_public_tenders Job eingereiht.");
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "unbekannt";
    console.error(`[scheduler] Public-Scrape Check fehlgeschlagen: ${message}`);
  }
};

const shouldEnqueueBemzImport = async (): Promise<boolean> => {
  const activeJobs = await db
    .select({ id: jobs.id, status: jobs.status })
    .from(jobs)
    .where(and(eq(jobs.type, JOB_BEMZ_IMPORT), or(eq(jobs.status, "pending"), eq(jobs.status, "running"))))
    .limit(1);
  if (activeJobs.length > 0) return false;

  const lastJob = await db
    .select({ createdAt: jobs.createdAt, status: jobs.status, finishedAt: jobs.finishedAt })
    .from(jobs)
    .where(eq(jobs.type, JOB_BEMZ_IMPORT))
    .orderBy(desc(jobs.createdAt))
    .limit(1);
  if (lastJob.length === 0) return true;
  if (lastJob[0].status === "failed") {
    return !lastJob[0].finishedAt || Date.now() - lastJob[0].finishedAt.getTime() > BEMZ_IMPORT_INTERVAL_MS;
  }
  return Date.now() - lastJob[0].createdAt.getTime() > BEMZ_IMPORT_INTERVAL_MS;
};

const enqueueBemzImportIfDue = async (): Promise<void> => {
  try {
    if (await shouldEnqueueBemzImport()) {
      await enqueueJob(JOB_BEMZ_IMPORT, {}, { jobKey: JOB_BEMZ_IMPORT, dedupeCompleted: false });
      console.log("[scheduler] bemz_import Job eingereiht.");
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "unbekannt";
    console.error(`[scheduler] BEMZ-Import Check fehlgeschlagen: ${message}`);
  }
};

const initialize = async (): Promise<void> => {
  // Reap stale jobs on startup (e.g. after a crash or deploy)
  try {
    const reaped = await reapStaleJobs();
    if (reaped > 0) {
      console.log(`[reaper] ${reaped} stale Job(s) beim Start bereinigt.`);
    }
  } catch (error) {
    console.warn("[reaper] Fehler beim Aufräumen stale Jobs:", error);
  }

  try {
    await enqueueUsScrapeIfDue();
  } catch (error) {
    const message = sanitizeErrorMessage(error instanceof Error ? error.message : "Unbekannter Fehler");
    console.warn(`[scheduler] US-Scrape-Check beim Start fehlgeschlagen: ${message}`);
  }
  await enqueueQualityAuditIfDue();
  await enqueuePublicContinuationsIfNeeded();
  try {
    await enqueueBemzImportIfDue();
  } catch (error) {
    const message = sanitizeErrorMessage(error instanceof Error ? error.message : "Unbekannter Fehler");
    console.warn(`[scheduler] BEMZ-Import-Check beim Start fehlgeschlagen: ${message}`);
  }

  // Cleanup expired tenders on startup
  try {
    const { deleted } = await cleanupExpiredTenders();
    if (deleted > 0) {
      console.log(`[cleanup] ${deleted} abgelaufene Ausschreibungen entfernt.`);
    }
  } catch (error) {
    console.warn("[cleanup] Fehler beim Aufräumen abgelaufener Ausschreibungen:", error);
  }

  try {
    const { deleted } = await cleanupExpiredUsTenders();
    if (deleted > 0) {
      console.log(`[cleanup] ${deleted} expired U.S. opportunities removed.`);
    }
  } catch (error) {
    console.warn("[cleanup] U.S. opportunity cleanup failed:", error);
  }

  if (withPollingCrawl && settings.defaultSources.length > 0) {
    await enqueueJob(JOB_CRAWL, {
      sources: serializeSourceItems(settings.defaultSources),
    }, { jobKey: JOB_CRAWL, dedupeCompleted: false });
  }

  try {
    if (await shouldEnqueuePublicScrape()) {
      await enqueueJob(JOB_SCRAPE_PUBLIC, {}, { jobKey: JOB_SCRAPE_PUBLIC, groupKey: "public-scrape", dedupeCompleted: false });
      console.log("[scheduler] scrape_public_tenders Job eingereiht.");
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "unbekannt";
    console.error(`[scheduler] Fehler beim Public-Scrape Check: ${message}`);
  }

};

const REAPER_INTERVAL_MS = 30_000;
const TENDER_RECOVERY_INTERVAL_MS = 5 * 60_000;

const startReaper = (): NodeJS.Timeout => {
  return setInterval(async () => {
    try {
      const reaped = await reapStaleJobs();
      if (reaped > 0) {
        console.log(`[reaper] ${reaped} stale Job(s) bereinigt.`);
      }
    } catch (error) {
      console.warn("[reaper] Fehler:", error);
    }
  }, REAPER_INTERVAL_MS);
};

const startTenderRecovery = (): NodeJS.Timeout => {
  let running = false;
  return setInterval(async () => {
    if (running) return;
    running = true;
    try {
      const recovered = await recoverIncompleteTenderPipelines();
      if (recovered > 0) {
        console.log(`[recovery] ${recovered} unvollständige Tender-Pipeline(s) geprüft.`);
      }
    } catch (error) {
      console.warn("[recovery] Tender-Pipeline-Scan fehlgeschlagen:", error);
    } finally {
      running = false;
    }
  }, TENDER_RECOVERY_INTERVAL_MS);
};

let shutdownRequested = false;

const requestWorkerShutdown = (signal: NodeJS.Signals): void => {
  if (shutdownRequested) return;
  shutdownRequested = true;
  console.log(`[worker] ${signal} empfangen; keine neuen Jobs mehr starten, laufende Jobs werden abgeschlossen.`);
};

process.on("SIGTERM", () => requestWorkerShutdown("SIGTERM"));
process.on("SIGINT", () => requestWorkerShutdown("SIGINT"));

const runWorkerLoop = async (workerId: string, inFlightByType: Map<string, number>): Promise<void> => {
  console.log(`Worker ${workerId} gestartet. Polling alle ${settings.workerPollSeconds}s.`);
  let lastUsScheduleCheckAt = Date.now();
  let lastPublicScheduleCheckAt = Date.now();
  let lastQualityAuditScheduleCheckAt = Date.now();
  let lastBemzScheduleCheckAt = Date.now();
  let lastDedupeScheduleCheckAt = Date.now();
  let criticalStreak = 0;
  let lastCriticalType: string | null = null;
  const criticalBurst = 5;
  while (!shutdownRequested) {
    if (Date.now() - lastUsScheduleCheckAt >= US_SCHEDULE_CHECK_MS) {
      lastUsScheduleCheckAt = Date.now();
      try {
        await enqueueUsScrapeIfDue();
      } catch (error) {
        const message = sanitizeErrorMessage(error instanceof Error ? error.message : "Unbekannter Fehler");
        console.warn(`[scheduler] US-Scrape-Check fehlgeschlagen: ${message}`);
      }
    }

    if (Date.now() - lastPublicScheduleCheckAt >= PUBLIC_SCHEDULE_CHECK_MS) {
      lastPublicScheduleCheckAt = Date.now();
      await enqueuePublicContinuationsIfNeeded();
      try {
        await enqueuePublicScrapeIfDue();
      } catch (error) {
        const message = sanitizeErrorMessage(error instanceof Error ? error.message : "Unbekannter Fehler");
        console.warn(`[scheduler] Public-Scrape-Check fehlgeschlagen: ${message}`);
      }
    }

    if (Date.now() - lastQualityAuditScheduleCheckAt >= QUALITY_AUDIT_SCHEDULE_CHECK_MS) {
      lastQualityAuditScheduleCheckAt = Date.now();
      await enqueueQualityAuditIfDue();
    }

    if (Date.now() - lastBemzScheduleCheckAt >= BEMZ_SCHEDULE_CHECK_MS) {
      lastBemzScheduleCheckAt = Date.now();
      await enqueueBemzImportIfDue();
    }

    if (Date.now() - lastDedupeScheduleCheckAt >= DEDUPE_SCHEDULE_CHECK_MS) {
      lastDedupeScheduleCheckAt = Date.now();
      try {
        await enqueueDedupeTendersIfDue();
      } catch (error) {
        const message = sanitizeErrorMessage(error instanceof Error ? error.message : "Unbekannter Fehler");
        console.warn(`[scheduler] Dedupe-Check fehlgeschlagen: ${message}`);
      }
    }

    if (shutdownRequested) break;

    const lane: JobLane = criticalStreak < criticalBurst ? "critical" : "background";
    let result: Awaited<ReturnType<typeof processNextJob>>;
    try {
      result = await processNextJob(workerId, {
        lane,
        typeOrder: getCriticalJobTypeOrder(lastCriticalType),
        skipTypes: getCappedJobTypes(inFlightByType),
        terminateOnTimeout: true,
        onJobClaimed: (jobType) => {
          inFlightByType.set(jobType, (inFlightByType.get(jobType) ?? 0) + 1);
        },
        onJobSettled: (jobType) => {
          const remaining = (inFlightByType.get(jobType) ?? 0) - 1;
          if (remaining > 0) inFlightByType.set(jobType, remaining);
          else inFlightByType.delete(jobType);
        },
      });
    } catch (error) {
      const message = sanitizeErrorMessage(error instanceof Error ? error.message : "Unbekannter Fehler");
      console.error(`[worker] Job-Verarbeitung konnte nicht abgeschlossen werden: ${message}`);
      await sleep(1_000);
      continue;
    }
    if (result) {
      if (isCriticalJobType(result.job_type)) {
        criticalStreak = lane === "critical" ? criticalStreak + 1 : 0;
        lastCriticalType = result.job_type;
      } else {
        criticalStreak = 0;
      }
      console.log(JSON.stringify(result));
      continue;
    }
    await sleep(settings.workerPollSeconds * 1_000);
  }
};

const run = async (): Promise<void> => {
  await initialize();
  if (runOnce || runBatchLimit !== null) {
    const limit = runBatchLimit ?? 1;
    const workerId = `${workerIdPrefix}-${runBatchLimit === null ? "once" : "batch"}`;
    for (let index = 0; index < limit; index += 1) {
      const result = await processNextJob(workerId, { lane: "all", terminateOnTimeout: true });
      if (!result) {
        if (index === 0) {
          console.log("Keine Jobs verfuegbar.");
        }
        break;
      }
      console.log(JSON.stringify(result));
    }
    return;
  }

  const reaperHandle = startReaper();
  const recoveryHandle = startTenderRecovery();
  const inFlightByType = new Map<string, number>();
  try {
    await Promise.all(
      Array.from({ length: settings.workerConcurrency }, (_, index) =>
        runWorkerLoop(`${workerIdPrefix}-${index + 1}`, inFlightByType),
      ),
    );
  } finally {
    clearInterval(reaperHandle);
    clearInterval(recoveryHandle);
  }
};

run()
  .catch((error: unknown) => {
    const message = error instanceof Error ? error.message : "Unbekannter Fehler";
    console.error(`Worker-Fehler: ${message}`);
    process.exitCode = 1;
  })
  .finally(async () => {
    try {
      await closeDatabase();
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unbekannter Fehler";
      console.error(`Worker-Datenbank konnte nicht geschlossen werden: ${message}`);
      process.exitCode = 1;
    }
    // Nach dem Shutdown-Drain (SIGTERM) oder einem Fehler endet die
    // Worker-Lebenszeit. Verbliebene Handles halten den Event-Loop sonst
    // unbegrenzt am Leben (z. B. eine CDP-WebSocket zum Browser oder die
    // tsx/esbuild-Service-Pipes): Der Prozess wuerde als Zombie weiterlaufen,
    // keine Jobs mehr verarbeiten und Deploys blockieren (compose wartet auf
    // das Container-Ende). Erzwinge daher das Exit, das der Supervisor
    // (docker compose up / runWorkerProcess) erwartet.
    console.log(`[worker] Shutdown abgeschlossen; Exit-Code ${process.exitCode ?? 0}.`);
    process.exit(process.exitCode ?? 0);
  });
