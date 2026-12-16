import { eq, and, lte, sql, inArray, notInArray, or, notExists, type SQLWrapper } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { db } from "@/lib/db";
import { apiJobs, jobs, jobAttempts, publicScrapeRuns, type Job } from "@/lib/schema";
import { settings } from "@/lib/config";
import { releaseOrphanedCatalogSync, releaseStaleCatalogSync } from "@/lib/catalog";
import {
  JOB_API_ANALYZE,
  JOB_BEMZ_IMPORT,
  JOB_DEDUPE_TENDERS,
  JOB_CACHE_DETAIL,
  JOB_CRAWL,
  JOB_DISCOVER_COMPANY,
  JOB_FETCH_DOCUMENTS,
  JOB_FETCH_US_DOCUMENTS,
  JOB_INSIGHT,
  JOB_NOTIFY,
  JOB_PARSE,
  JOB_PREVIEW_COMPANY_URL,
  JOB_QUALITY_AUDIT,
  JOB_SCORE,
  JOB_SCRAPE_PUBLIC,
  JOB_SCRAPE_US,
  JOB_SMALL_VENDOR_DEEP_DIVE,
  JOB_STRUCTURE,
  JOB_SYNC_MEILI,
  type JobType,
  type JsonValue,
} from "@/lib/types";

/** Jobs without a heartbeat for this long are considered stale. */
const STALE_JOB_THRESHOLD_MS = 15 * 60 * 1000;
const STALE_RUNTIME_GRACE_MS = 5 * 60 * 1000;
const MAX_ERROR_MESSAGE_LENGTH = 1_000;

const minutes = (value: number): number => value * 60 * 1_000;
// Let old periodic ingestion jobs eventually outrank manual jobs with priority 200.
const MAX_QUEUE_AGE_BOOST = 200;
const QUEUE_AGE_BOOST_PER_HOUR = 10;
const MAX_AGED_QUEUE_PRIORITY = 250;

type QueueGroupJob = { type: string; payload: unknown; groupKey: string | null };

const getPublicJobSource = (payload: unknown): string | null => {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const source = (payload as Record<string, unknown>).source;
  return typeof source === "string" && source.trim() ? source.trim() : null;
};

export const queueJobsConflict = (left: QueueGroupJob, right: QueueGroupJob): boolean => {
  const leftIsPublic = left.type === JOB_SCRAPE_PUBLIC;
  const rightIsPublic = right.type === JOB_SCRAPE_PUBLIC;

  if (leftIsPublic && rightIsPublic) {
    const leftSource = getPublicJobSource(left.payload);
    const rightSource = getPublicJobSource(right.payload);
    return leftSource === null || rightSource === null || leftSource === rightSource;
  }
  if (leftIsPublic || rightIsPublic) {
    const nonPublicJob = leftIsPublic ? right : left;
    return nonPublicJob.groupKey === "public-scrape";
  }

  // US scrapes replace attachment metadata that document workers annotate.
  const leftIsUsScrape = left.type === JOB_SCRAPE_US;
  const rightIsUsScrape = right.type === JOB_SCRAPE_US;
  if (leftIsUsScrape || rightIsUsScrape) {
    const otherJob = leftIsUsScrape ? right : left;
    return otherJob.type === JOB_SCRAPE_US || otherJob.type === JOB_FETCH_US_DOCUMENTS;
  }

  return left.groupKey !== null && left.groupKey === right.groupKey;
};

type QueueGroupSqlFields = { type: SQLWrapper; payload: SQLWrapper; groupKey: SQLWrapper };

const publicJobSourceSql = (payload: SQLWrapper) => sql`CASE
  WHEN jsonb_typeof(${payload} -> 'source') = 'string'
  THEN NULLIF(BTRIM(${payload} ->> 'source'), '')
  ELSE NULL
END`;

// Keep this candidate filter aligned with queueJobsConflict, used after the
// advisory lock to re-check against the latest running rows.
const queueGroupConflictSql = (running: QueueGroupSqlFields, candidate: QueueGroupSqlFields) => sql`(
  (
    ${running.type} = ${JOB_SCRAPE_PUBLIC}
    AND ${candidate.type} = ${JOB_SCRAPE_PUBLIC}
    AND (
      ${publicJobSourceSql(running.payload)} IS NULL
      OR ${publicJobSourceSql(candidate.payload)} IS NULL
      OR ${publicJobSourceSql(running.payload)} = ${publicJobSourceSql(candidate.payload)}
    )
  )
  OR (
    ${running.type} = ${JOB_SCRAPE_PUBLIC}
    AND ${candidate.type} <> ${JOB_SCRAPE_PUBLIC}
    AND ${candidate.groupKey} = 'public-scrape'
  )
  OR (
    ${running.type} <> ${JOB_SCRAPE_PUBLIC}
    AND ${candidate.type} = ${JOB_SCRAPE_PUBLIC}
    AND ${running.groupKey} = 'public-scrape'
  )
  OR (
    ${running.type} = ${JOB_SCRAPE_US}
    AND ${candidate.type} IN (${JOB_SCRAPE_US}, ${JOB_FETCH_US_DOCUMENTS})
  )
  OR (
    ${running.type} = ${JOB_FETCH_US_DOCUMENTS}
    AND ${candidate.type} = ${JOB_SCRAPE_US}
  )
  OR (
    ${running.type} <> ${JOB_SCRAPE_PUBLIC}
    AND ${candidate.type} <> ${JOB_SCRAPE_PUBLIC}
    AND ${running.groupKey} = ${candidate.groupKey}
  )
)`;

const runningJobs = alias(jobs, "running_job");

export const getEffectiveQueuePriority = (
  basePriority: number,
  createdAt: Date,
  now = Date.now(),
): number => {
  const ageHours = Math.max(0, (now - createdAt.getTime()) / (60 * 60 * 1_000));
  return Math.max(
    basePriority,
    Math.min(MAX_AGED_QUEUE_PRIORITY, basePriority + Math.min(MAX_QUEUE_AGE_BOOST, ageHours * QUEUE_AGE_BOOST_PER_HOUR)),
  );
};

/** Hard ceilings prevent one hung portal, browser, or model call from occupying a worker forever. */
const JOB_MAX_RUNTIME_MS: Partial<Record<JobType, number>> = {
  [JOB_CRAWL]: minutes(120),
  // Full public runs are sequential; 39 portal timeouts can consume 273 minutes,
  // so retain 87 minutes for tender persistence and continuation scheduling.
  [JOB_SCRAPE_PUBLIC]: minutes(360),
  [JOB_SCRAPE_US]: minutes(120),
  [JOB_FETCH_DOCUMENTS]: minutes(20),
  [JOB_FETCH_US_DOCUMENTS]: minutes(30),
  [JOB_PARSE]: minutes(30),
  [JOB_STRUCTURE]: minutes(20),
  [JOB_SCORE]: minutes(15),
  [JOB_INSIGHT]: minutes(20),
  [JOB_NOTIFY]: minutes(10),
  [JOB_CACHE_DETAIL]: minutes(20),
  [JOB_SYNC_MEILI]: minutes(45),
  [JOB_DISCOVER_COMPANY]: minutes(30),
  [JOB_PREVIEW_COMPANY_URL]: minutes(20),
  [JOB_API_ANALYZE]: minutes(30),
  [JOB_SMALL_VENDOR_DEEP_DIVE]: minutes(15),
  [JOB_QUALITY_AUDIT]: minutes(10),
  [JOB_BEMZ_IMPORT]: minutes(30),
  [JOB_DEDUPE_TENDERS]: minutes(15),
};

export const getJobMaxRuntimeMs = (jobType: string): number =>
  JOB_MAX_RUNTIME_MS[jobType as JobType] ?? minutes(30);

export const isJobRuntimeStale = (
  startedAt: Date | null | undefined,
  jobType: string,
  now = Date.now(),
  graceMs = 0,
): boolean => Boolean(
  startedAt && now - startedAt.getTime() > getJobMaxRuntimeMs(jobType) + graceMs,
);

export const shouldReapJobForRuntimeTimeout = (
  startedAt: Date | null | undefined,
  jobType: string,
  runtimeTimeoutEnforced: boolean,
  now = Date.now(),
  graceMs = 0,
): boolean => runtimeTimeoutEnforced && isJobRuntimeStale(startedAt, jobType, now, graceMs);

export const sanitizeErrorMessage = (message: string): string =>
  message.replace(/\u0000/g, "").slice(0, MAX_ERROR_MESSAGE_LENGTH);

export const getApiAnalysisStatusAfterFailure = (retries: number, maxRetries: number): "processing" | "failed" =>
  retries > maxRetries ? "failed" : "processing";

type QueueTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

const updateApiAnalysisStatusAfterFailure = async (
  tx: QueueTransaction,
  payload: unknown,
  retries: number,
  maxRetries: number,
  errorMessage: string,
): Promise<void> => {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return;
  const record = payload as Record<string, unknown>;
  const rawId = record.api_job_id ?? record.apiJobId;
  const apiJobId = typeof rawId === "number" || typeof rawId === "string" ? Number(rawId) : NaN;
  if (!Number.isSafeInteger(apiJobId) || apiJobId <= 0) return;

  const terminal = getApiAnalysisStatusAfterFailure(retries, maxRetries) === "failed";
  await tx.update(apiJobs).set({
    status: terminal ? "failed" : "processing",
    error: terminal ? errorMessage : null,
    updatedAt: new Date(),
  }).where(eq(apiJobs.id, apiJobId));
};

const ACTIVE_JOB_STATUSES = ["pending", "running"] as const;

// Keep public scrapes and catalog sync in the background lane so critical bursts cannot starve them.
export const CRITICAL_JOB_TYPES = [
  JOB_CRAWL,
  JOB_SCRAPE_US,
  JOB_FETCH_DOCUMENTS,
  JOB_FETCH_US_DOCUMENTS,
  JOB_PARSE,
  JOB_STRUCTURE,
  JOB_SCORE,
  JOB_CACHE_DETAIL,
] as const;

export type JobLane = "critical" | "background" | "all";

export type ClaimJobOptions = {
  lane?: JobLane;
  /** Rotate critical job types so older backlog in one type cannot starve others. */
  typeOrder?: readonly string[];
  /** Job types the caller must not claim now, e.g. because its process already runs its share of them. */
  skipTypes?: readonly string[];
  /** Set only when the claiming process will terminate if the runtime is exceeded. */
  enforceRuntimeTimeout?: boolean;
};

/**
 * Per-process in-flight limits: slow job types must not occupy every worker
 * slot while seconds-long jobs wait behind them (measured: five cache_detail
 * jobs held 5 of 8 slots and fetch_documents waited 251 min at p50).
 * Types not listed are unlimited.
 */
export const MAX_IN_FLIGHT_BY_TYPE: Record<string, number> = {
  cache_detail: 2,
  scrape_public_tenders: 2,
};

/** Capped job types the calling process already runs its limit of. */
export const getCappedJobTypes = (
  inFlightByType: ReadonlyMap<string, number>,
  caps: Readonly<Record<string, number>> = MAX_IN_FLIGHT_BY_TYPE,
): string[] =>
  Object.keys(caps).filter((type) => (inFlightByType.get(type) ?? 0) >= caps[type]);

export const isCriticalJobType = (jobType: string): boolean =>
  (CRITICAL_JOB_TYPES as readonly string[]).includes(jobType);

export const getCriticalJobTypeOrder = (
  lastJobType: string | null,
): readonly string[] | undefined => {
  if (lastJobType === null) return undefined;
  const lastJobTypeIndex = CRITICAL_JOB_TYPES.findIndex((jobType) => jobType === lastJobType);
  if (lastJobTypeIndex < 0) return undefined;
  return [
    ...CRITICAL_JOB_TYPES.slice(lastJobTypeIndex + 1),
    ...CRITICAL_JOB_TYPES.slice(0, lastJobTypeIndex + 1),
  ];
};

export const shouldReuseCompletedJob = (
  status: string | null | undefined,
  dedupeCompleted = true,
): boolean => dedupeCompleted && status === "done";

export const buildJobKey = (jobType: string, scope: string | number, suffix?: string): string =>
  `${jobType}:${scope}${suffix ? `:${suffix}` : ""}`;

export const buildTenderPipelineGroupKey = (tenderId: number): string => `tender-pipeline:${tenderId}`;

type EnqueueOptions = {
  maxRetries?: number;
  runAfter?: Date;
  jobKey?: string;
  groupKey?: string;
  priority?: number;
  /** Reuse only active jobs when false; useful for periodic work. */
  dedupeCompleted?: boolean;
};

// Keep analysis stages ahead of ingestion while ensuring a public backlog can
// still make progress ahead of lower-priority document fetches.
export const JOB_PRIORITIES: Partial<Record<JobType, number>> = {
  [JOB_CRAWL]: 40,
  [JOB_SCRAPE_PUBLIC]: 105,
  // Periodic source ingestion must not wait behind a large document backlog.
  [JOB_SCRAPE_US]: 115,
  [JOB_PARSE]: 140,
  [JOB_STRUCTURE]: 130,
  [JOB_SCORE]: 120,
  // Keep post-processing ahead of an aged document-fetch backlog so cache
  // work cannot remain pending indefinitely while ingestion catches up.
  [JOB_CACHE_DETAIL]: 120,
  [JOB_FETCH_DOCUMENTS]: 115,
  [JOB_FETCH_US_DOCUMENTS]: 95,
  [JOB_SYNC_MEILI]: 135,
  // Manual premium feature: run promptly, ahead of background ingestion.
  [JOB_SMALL_VENDOR_DEEP_DIVE]: 60,
  // Nightly audit: background work, never urgent.
  [JOB_QUALITY_AUDIT]: 90,
  // Daily BEMZ open-data import: lowest background priority.
  [JOB_BEMZ_IMPORT]: 20,
  // Cross-source duplicate detection runs hourly in the background lane.
  [JOB_DEDUPE_TENDERS]: 90,
};

// Continuations must drain, but they must not indefinitely starve the older
// document-fetch backlog created by the same public scrape.
export const PUBLIC_CONTINUATION_PRIORITY = 100;

export async function enqueueJob(
  jobType: JobType,
  payload: Record<string, JsonValue>,
  opts?: EnqueueOptions
): Promise<number> {
  const runAfter = opts?.runAfter ?? new Date();
  const maxRetries = opts?.maxRetries ?? settings.maxJobRetries;
  const dedupeCompleted = opts?.dedupeCompleted ?? true;

  const insertJob = async () => db
    .insert(jobs)
    .values({
      type: jobType,
      payload: payload,
      status: "pending",
      retries: 0,
      maxRetries,
      priority: opts?.priority ?? JOB_PRIORITIES[jobType] ?? 100,
      runAfter,
      jobKey: opts?.jobKey,
      groupKey: opts?.groupKey,
    })
    .onConflictDoNothing()
    .returning({ id: jobs.id });

  if (opts?.jobKey) {
    const active = await db
      .select({ id: jobs.id })
      .from(jobs)
      .where(and(eq(jobs.jobKey, opts.jobKey), inArray(jobs.status, ACTIVE_JOB_STATUSES)))
      .orderBy(sql`${jobs.id} DESC`)
      .limit(1);
    if (active.length > 0) return active[0].id;

    const latest = await db
      .select({ id: jobs.id, status: jobs.status })
      .from(jobs)
      .where(eq(jobs.jobKey, opts.jobKey))
      .orderBy(sql`${jobs.id} DESC`)
      .limit(1);
    // A completed job represents the unchanged work identified by this key.
    // Failed jobs intentionally fall through so a new retry row preserves the
    // old failure history without resetting it.
    if (shouldReuseCompletedJob(latest[0]?.status, dedupeCompleted)) return latest[0].id;
  }

  const result = await insertJob();

  if (result.length > 0) return result[0].id;

  if (!opts?.jobKey) {
    throw new Error(`Job ${jobType} konnte nicht eingereiht werden`);
  }

  const active = await db
    .select({ id: jobs.id })
    .from(jobs)
    .where(and(eq(jobs.jobKey, opts.jobKey), inArray(jobs.status, ACTIVE_JOB_STATUSES)))
    .limit(1);

  if (active.length === 0) {
    const completed = await db
      .select({ id: jobs.id })
      .from(jobs)
      .where(eq(jobs.jobKey, opts.jobKey))
      .orderBy(sql`${jobs.id} DESC`)
      .limit(1);
    if (completed.length > 0 && completed[0].id) {
      const status = await db
        .select({ status: jobs.status })
        .from(jobs)
        .where(eq(jobs.id, completed[0].id))
        .limit(1);
      if (shouldReuseCompletedJob(status[0]?.status, dedupeCompleted)) return completed[0].id;

      if (status[0]?.status === "done" && !dedupeCompleted) {
        const retriedInsert = await insertJob();
        if (retriedInsert.length > 0) return retriedInsert[0].id;

        const racedActive = await db
          .select({ id: jobs.id })
          .from(jobs)
          .where(and(eq(jobs.jobKey, opts.jobKey), inArray(jobs.status, ACTIVE_JOB_STATUSES)))
          .limit(1);
        if (racedActive.length > 0) return racedActive[0].id;
      }

      // This is only reachable when a concurrent insert raced with the retry
      // path. Re-queue the failed row without deleting or rewriting history.
      const retried = await db
        .update(jobs)
        .set({
          status: "pending",
          runAfter,
          lockedAt: null,
          lockedBy: null,
          heartbeatAt: null,
          runtimeTimeoutEnforced: false,
          finishedAt: null,
          durationMs: null,
          updatedAt: new Date(),
        })
        .where(and(eq(jobs.id, completed[0].id), eq(jobs.status, "failed")))
        .returning({ id: jobs.id });
      if (retried.length > 0) return retried[0].id;
    }
    throw new Error(`Job ${jobType} mit Key ${opts.jobKey} konnte nicht eingereiht werden`);
  }
  return active[0].id;
}

export async function claimNextJob(workerId: string, options: ClaimJobOptions = {}): Promise<Job | null> {
  return await db.transaction(async (tx) => {
    const selectNext = async (lane: JobLane) => {
      const conditions = [
        eq(jobs.status, "pending"),
        lte(jobs.runAfter, new Date()),
      ];
      if (lane === "critical") {
        conditions.push(inArray(jobs.type, [...CRITICAL_JOB_TYPES]));
      } else if (lane === "background") {
        conditions.push(notInArray(jobs.type, [...CRITICAL_JOB_TYPES]));
      }
      if (options.skipTypes?.length) {
        conditions.push(notInArray(jobs.type, [...options.skipTypes]));
      }

      const runningJobConflicts = tx
        .select({ id: runningJobs.id })
        .from(runningJobs)
        .where(and(
          eq(runningJobs.status, "running"),
          queueGroupConflictSql(
            { type: runningJobs.type, payload: runningJobs.payload, groupKey: runningJobs.groupKey },
            { type: jobs.type, payload: jobs.payload, groupKey: jobs.groupKey },
          ),
        ));
      conditions.push(notExists(runningJobConflicts));

      const typeOrder = options.typeOrder?.length
        ? sql`CASE ${jobs.type} ${sql.join(
            options.typeOrder.map((type, index) => sql`WHEN ${type} THEN ${index}`),
            sql` `,
          )} ELSE ${options.typeOrder.length} END ASC`
        : undefined;

      return tx
        .select()
        .from(jobs)
        .where(and(...conditions))
        .orderBy(
          ...(typeOrder ? [typeOrder] : []),
          sql`(
            GREATEST(
              ${jobs.priority},
              LEAST(${MAX_AGED_QUEUE_PRIORITY},
                ${jobs.priority} + LEAST(${MAX_QUEUE_AGE_BOOST}, GREATEST(0, EXTRACT(EPOCH FROM (NOW() - ${jobs.createdAt})) / 3600) * ${QUEUE_AGE_BOOST_PER_HOUR})
              )
            )
          ) DESC`,
          jobs.createdAt,
          jobs.id,
        )
        .limit(25)
        .for("update", { skipLocked: true });
    };

    const requestedLane = options.lane ?? "all";
    let rows = await selectNext(requestedLane);
    if (rows.length === 0 && requestedLane !== "all") {
      rows = await selectNext("all");
    }

    if (rows.length === 0) return null;

    let job: Job | undefined;
    for (const candidate of rows) {
      // Share short-lived advisory locks across public cursors and US jobs that
      // write the same attachment metadata; the database recheck still allows
      // independent sources and distinct US tenders to run concurrently.
      const effectiveGroup = candidate.type === JOB_SCRAPE_PUBLIC || candidate.groupKey === "public-scrape"
        ? "public-scrape"
        : candidate.type === JOB_SCRAPE_US || candidate.type === JOB_FETCH_US_DOCUMENTS
          ? "us-tender-ingest"
          : candidate.groupKey;
      if (effectiveGroup) {
        // The advisory lock and second check close races between claims.
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${effectiveGroup}, 0))`);
        const running = await tx
          .select({ id: runningJobs.id, type: runningJobs.type, payload: runningJobs.payload, groupKey: runningJobs.groupKey })
          .from(runningJobs)
          .where(eq(runningJobs.status, "running"));
        if (running.some((runningJob) => queueJobsConflict(runningJob, candidate))) continue;
      }
      job = candidate;
      break;
    }

    if (!job) return null;

    await tx
      .update(jobs)
      .set({
        status: "running",
        lockedAt: new Date(),
        lockedBy: workerId,
        startedAt: new Date(),
        heartbeatAt: new Date(),
        runtimeTimeoutEnforced: options.enforceRuntimeTimeout ?? false,
        finishedAt: null,
        durationMs: null,
        queueLatencyMs: sql`GREATEST(0, EXTRACT(EPOCH FROM (NOW() - ${jobs.createdAt})) * 1000)::integer`,
        updatedAt: new Date(),
      })
      .where(eq(jobs.id, job.id));

    await tx.insert(jobAttempts).values({
      jobId: job.id,
      attemptNumber: job.retries + 1,
      workerId,
      status: "running",
    });

    const now = new Date();
    return {
      ...job,
      status: "running" as const,
      lockedAt: now,
      lockedBy: workerId,
      startedAt: now,
      heartbeatAt: now,
      finishedAt: null,
      durationMs: null,
      queueLatencyMs: Math.max(0, now.getTime() - job.createdAt.getTime()),
    };
  });
}

export async function heartbeatJob(jobId: number, workerId: string): Promise<void> {
  const now = new Date();
  await db
    .update(jobs)
    .set({ heartbeatAt: now, lockedAt: now, updatedAt: now })
    .where(and(eq(jobs.id, jobId), eq(jobs.status, "running"), eq(jobs.lockedBy, workerId)));
}

export async function markDone(jobId: number, workerId: string): Promise<void> {
  await db.transaction(async (tx) => {
    const finishedAt = new Date();
    const updated = await tx
      .update(jobs)
      .set({
        status: "done",
        updatedAt: finishedAt,
        lockedAt: null,
        lockedBy: null,
        heartbeatAt: null,
        runtimeTimeoutEnforced: false,
        finishedAt,
        durationMs: sql`GREATEST(0, EXTRACT(EPOCH FROM (NOW() - ${jobs.startedAt})) * 1000)::integer`,
      })
      .where(and(eq(jobs.id, jobId), eq(jobs.status, "running"), eq(jobs.lockedBy, workerId)))
      .returning({ id: jobs.id });

    // A stale handler may finish after the job has already been reaped and
    // claimed again. In that case it must not close the newer attempt.
    if (updated.length === 0) return;

    await tx
      .update(jobAttempts)
      .set({ status: "done", finishedAt })
      .where(and(
        eq(jobAttempts.jobId, jobId),
        eq(jobAttempts.status, "running"),
        eq(jobAttempts.workerId, workerId),
      ));
  });
}

export async function markFailed(jobId: number, workerId: string, errorMessage: string): Promise<void> {
  await db.transaction(async (tx) => {
    const row = await tx
      .select({
        retries: jobs.retries,
        maxRetries: jobs.maxRetries,
        startedAt: jobs.startedAt,
        type: jobs.type,
        payload: jobs.payload,
      })
      .from(jobs)
      .where(and(eq(jobs.id, jobId), eq(jobs.status, "running"), eq(jobs.lockedBy, workerId)))
      .limit(1)
      .for("update");

    if (row.length === 0) return;

    const { retries, maxRetries } = row[0];
    const newRetries = retries + 1;
    const safeErrorMessage = sanitizeErrorMessage(errorMessage);

    // A public scrape creates one run row per handler attempt. Close the
    // current attempt on every failure, including retryable failures; the
    // next handler attempt will create a fresh running row.
    if (row[0].type === JOB_SCRAPE_PUBLIC) {
      await tx.update(publicScrapeRuns).set({
        status: "failed",
        errorMessage: safeErrorMessage,
        finishedAt: new Date(),
        updatedAt: new Date(),
      }).where(and(eq(publicScrapeRuns.jobId, jobId), eq(publicScrapeRuns.status, "running")));
    }

    if (newRetries > maxRetries) {
      await tx
        .update(jobs)
        .set({
          status: "failed",
          retries: newRetries,
          lastError: safeErrorMessage,
           updatedAt: new Date(),
           lockedAt: null,
           lockedBy: null,
           heartbeatAt: null,
           runtimeTimeoutEnforced: false,
           finishedAt: new Date(),
           durationMs: sql`GREATEST(0, EXTRACT(EPOCH FROM (NOW() - ${jobs.startedAt})) * 1000)::integer`,
         })
         .where(eq(jobs.id, jobId));
        await tx.update(jobAttempts).set({ status: "failed", errorMessage: safeErrorMessage, finishedAt: new Date() }).where(and(
          eq(jobAttempts.jobId, jobId),
          eq(jobAttempts.status, "running"),
           eq(jobAttempts.workerId, workerId),
         ));
        if (row[0].type === JOB_API_ANALYZE) {
          await updateApiAnalysisStatusAfterFailure(tx, row[0].payload, newRetries, maxRetries, safeErrorMessage);
        }
        return;
    }

    const backoffSeconds = Math.min(300, 30 * 2 ** (newRetries - 1));
    const runAfter = new Date(Date.now() + backoffSeconds * 1000);

    await tx
      .update(jobs)
      .set({
        status: "pending",
        retries: newRetries,
        runAfter,
        lastError: safeErrorMessage,
         updatedAt: new Date(),
         lockedAt: null,
         lockedBy: null,
         heartbeatAt: null,
         runtimeTimeoutEnforced: false,
         finishedAt: null,
         durationMs: null,
       })
       .where(eq(jobs.id, jobId));
      await tx.update(jobAttempts).set({ status: "retrying", errorMessage: safeErrorMessage, finishedAt: new Date() }).where(and(
        eq(jobAttempts.jobId, jobId),
        eq(jobAttempts.status, "running"),
        eq(jobAttempts.workerId, workerId),
      ));
    if (row[0].type === JOB_API_ANALYZE) {
      await updateApiAnalysisStatusAfterFailure(tx, row[0].payload, newRetries, maxRetries, safeErrorMessage);
    }
  });
}

/**
 * Resets jobs stuck in "running" back to "pending" so they can be retried.
 * Increments retries — jobs that exceed maxRetries are marked "failed" permanently.
 * Call this periodically (e.g. every worker poll cycle).
 * Returns the number of jobs reaped.
 */
export async function reapStaleJobs(): Promise<number> {
  const now = Date.now();
  const staleThreshold = new Date(now - STALE_JOB_THRESHOLD_MS);

  // Heartbeats detect dead processes. Runtime ceilings apply only to claims
  // whose caller will terminate the process after its local watchdog fires.
  const runningJobs = await db
    .select({
      id: jobs.id,
      type: jobs.type,
      retries: jobs.retries,
      maxRetries: jobs.maxRetries,
      startedAt: jobs.startedAt,
      heartbeatAt: jobs.heartbeatAt,
      lockedAt: jobs.lockedAt,
      lockedBy: jobs.lockedBy,
      runtimeTimeoutEnforced: jobs.runtimeTimeoutEnforced,
      payload: jobs.payload,
    })
    .from(jobs)
    .where(eq(jobs.status, "running"));

  const staleJobs = runningJobs.filter((job) => {
    const lastHeartbeat = job.heartbeatAt ?? job.lockedAt;
    return shouldReapJobForRuntimeTimeout(
      job.startedAt,
      job.type,
      job.runtimeTimeoutEnforced,
      now,
      STALE_RUNTIME_GRACE_MS,
    )
      || !lastHeartbeat
      || lastHeartbeat.getTime() <= staleThreshold.getTime();
  });

  let reaped = 0;

  for (const job of staleJobs) {
    const newRetries = job.retries + 1;
    const runtimeStale = shouldReapJobForRuntimeTimeout(
      job.startedAt,
      job.type,
      job.runtimeTimeoutEnforced,
      now,
      STALE_RUNTIME_GRACE_MS,
    );
    const staleCondition = and(
      eq(jobs.id, job.id),
      eq(jobs.status, "running"),
      or(
        sql`COALESCE(${jobs.heartbeatAt}, ${jobs.lockedAt}) IS NULL`,
        sql`COALESCE(${jobs.heartbeatAt}, ${jobs.lockedAt}) <= ${staleThreshold.toISOString()}::timestamptz`,
        job.runtimeTimeoutEnforced && job.startedAt
          ? lte(jobs.startedAt, new Date(now - getJobMaxRuntimeMs(job.type) - STALE_RUNTIME_GRACE_MS))
          : sql`false`,
      ),
    );
    const reason = runtimeStale ? "job runtime exceeded" : "stale worker lock";
    const runError = newRetries > job.maxRetries
      ? `${reason}; max retries exceeded`
      : `${reason}; retry scheduled`;
    const reapedJob = await db.transaction(async (tx) => {
      let updated: Array<{ id: number }>;

      if (newRetries > job.maxRetries) {
        // Too many retries — mark as permanently failed
        updated = await tx
          .update(jobs)
          .set({
            status: "failed",
            retries: newRetries,
            lastError: sql`COALESCE(${jobs.lastError}, '') || ' [reaped: stale lock - max retries exceeded]'`,
            updatedAt: new Date(),
            lockedAt: null,
            lockedBy: null,
            heartbeatAt: null,
            runtimeTimeoutEnforced: false,
            finishedAt: new Date(),
            durationMs: sql`GREATEST(0, EXTRACT(EPOCH FROM (NOW() - ${jobs.startedAt})) * 1000)::integer`,
          })
          .where(staleCondition)
          .returning({ id: jobs.id });
      } else {
        // Retry with backoff
        const backoffSeconds = Math.min(300, 30 * 2 ** (newRetries - 1));
        updated = await tx
          .update(jobs)
          .set({
            status: "pending",
            retries: newRetries,
            runAfter: new Date(Date.now() + backoffSeconds * 1000),
            lastError: sql`COALESCE(${jobs.lastError}, '') || ' [reaped: stale lock]'`,
            updatedAt: new Date(),
            lockedAt: null,
            lockedBy: null,
            heartbeatAt: null,
            runtimeTimeoutEnforced: false,
            startedAt: null,
            finishedAt: null,
            durationMs: null,
          })
          .where(staleCondition)
          .returning({ id: jobs.id });
      }

      // Keep the job transition and its attempt/run bookkeeping atomic. A new
      // worker may otherwise claim the reset row before the old attempt is
      // closed, causing the new attempt to be marked retrying as well.
      if (updated.length === 0) return false;
      const attemptWhere = job.lockedBy
        ? and(
          eq(jobAttempts.jobId, job.id),
          eq(jobAttempts.status, "running"),
          eq(jobAttempts.workerId, job.lockedBy),
        )
        : and(eq(jobAttempts.jobId, job.id), eq(jobAttempts.status, "running"));
      await tx.update(jobAttempts).set({
        status: newRetries > job.maxRetries ? "failed" : "retrying",
        errorMessage: runError,
        finishedAt: new Date(),
      }).where(attemptWhere);
      await tx.update(publicScrapeRuns).set({
        status: "failed",
        errorMessage: runError,
        finishedAt: new Date(),
        updatedAt: new Date(),
      }).where(and(eq(publicScrapeRuns.jobId, job.id), eq(publicScrapeRuns.status, "running")));
      if (job.type === JOB_API_ANALYZE) {
        await updateApiAnalysisStatusAfterFailure(tx, job.payload, newRetries, job.maxRetries, runError);
      }
      return true;
    });
    if (reapedJob) reaped++;
  }

  // A worker crash or an older queue implementation can leave an attempt in
  // "running" after its job has already transitioned to another state. Such
  // attempts must not stay open forever in monitoring or attempt history.
  const orphanedAttempts = await db.execute(sql`
    UPDATE job_attempts AS attempt
    SET
      status = CASE
        WHEN job.status = 'done' THEN 'done'
        WHEN job.status = 'pending' THEN 'retrying'
        ELSE 'failed'
      END,
      error_message = CASE
        WHEN job.status = 'done' THEN NULL
        ELSE COALESCE(attempt.error_message, 'Job ist nicht mehr aktiv; verwaister Versuch geschlossen.')
      END,
      finished_at = NOW()
    FROM jobs AS job
    WHERE attempt.job_id = job.id
      AND attempt.status = 'running'
      AND job.status <> 'running'
    RETURNING attempt.id
  `);
  if (orphanedAttempts.length > 0) {
    console.warn(`[reaper] ${orphanedAttempts.length} verwaiste Job-Versuch(e) geschlossen.`);
  }

  const releasedOrphanedCatalogSync = await releaseOrphanedCatalogSync();
  const releasedStaleCatalogSync = await releaseStaleCatalogSync();
  if (releasedOrphanedCatalogSync || releasedStaleCatalogSync) {
    console.warn("[reaper] Verwaisten Meilisearch-Katalog-Lock freigegeben.");
  }

  return reaped;
}
