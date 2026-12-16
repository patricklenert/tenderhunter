import { sql } from "drizzle-orm";
import { db } from "@/lib/db";

const MIN_TITLE_LENGTH = 20;
const MAX_CREATED_DAYS_APART = 14;
const MIN_CLIENT_LENGTH = 8;
const MIN_REFERENCE_LENGTH = 5;
const DAY_MS = 24 * 60 * 60 * 1000;

export type CrossSourceDedupeCandidate = {
  id: number;
  sourceKey: string | null;
  externalId: string | null;
  title: string | null;
  client: string | null;
  deadlineAt: Date | null;
  cpvCodes: string[];
  identityKeys: string[];
  readinessStatus: string | null;
  parsedDocumentCount: number;
  rawTextLength: number;
  createdAt: Date;
};

export type CrossSourceDuplicateEvidence = {
  title: string;
  normalizedTitle: string;
  reasons: string[];
  clients: string[];
  deadlineDates: string[];
  cpvCodes: string[];
  identityKeys: string[];
};

export type CrossSourceDuplicateGroup = {
  canonicalId: number;
  duplicateIds: number[];
  evidence: CrossSourceDuplicateEvidence;
};

export type FindCrossSourceDuplicatesOptions = {
  minTitleLength?: number;
  maxCreatedDaysApart?: number;
};

export const normalizeDedupeTitle = (title: string | null | undefined): string =>
  (title ?? "").toLowerCase().replace(/[^a-z0-9äöüß]+/g, "");

export const normalizeDedupeClient = (client: string | null | undefined): string =>
  (client ?? "").toLowerCase().replace(/[^a-z0-9äöüß]+/g, " ").replace(/\s+/g, " ").trim();

export const clientsMatch = (left: string | null | undefined, right: string | null | undefined): boolean => {
  const a = normalizeDedupeClient(left);
  const b = normalizeDedupeClient(right);
  if (!a || !b) return false;
  if (a === b) return true;
  const shorter = a.length <= b.length ? a : b;
  const longer = a.length <= b.length ? b : a;
  if (shorter.length < MIN_CLIENT_LENGTH) return false;
  return ` ${longer} `.includes(` ${shorter} `);
};

export const normalizeCpvCodes = (codes: readonly unknown[]): string[] => {
  const normalized = new Set<string>();
  for (const code of codes) {
    if (typeof code !== "string" && typeof code !== "number") continue;
    const value = String(code).trim();
    const match = value.match(/^(\d{8})(?:-\d)?$/);
    if (match) normalized.add(match[1]);
    else if (/^\d{6}$/.test(value)) normalized.add(value);
  }
  return [...normalized];
};

const normalizeReference = (value: string | null | undefined): string | null => {
  if (!value) return null;
  const normalized = value.toLowerCase().replace(/[^a-z0-9]+/g, "");
  if (normalized.length < MIN_REFERENCE_LENGTH) return null;
  if (/^(?:lot|los)0*\d+$/.test(normalized)) return null;
  return normalized;
};

export const extractDedupeIdentityKeys = (input: {
  sourceKey?: string | null;
  externalId?: string | null;
  referenceNumber?: string | null;
  rawText?: string | null;
}): string[] => {
  const keys = new Set<string>();
  const externalId = input.externalId?.trim();
  if (input.sourceKey === "ted" && externalId && /^\d{5,}-20\d{2}$/.test(externalId)) {
    keys.add(`ted:${externalId}`);
  }
  const referenceNumber = normalizeReference(input.referenceNumber);
  if (referenceNumber) keys.add(`referenz:${referenceNumber}`);
  const rawText = input.rawText ?? "";
  const internalKennung = rawText.match(/Interne Kennung\s*:\s*([^\n]{1,160})/i)?.[1]
    ?.split(/\s+(?:Verfahrensart|5\.1\.|Art des Auftrags|Beschreibung|Kennung des Verfahrens|Zweck)\b/i)[0];
  const internal = normalizeReference(internalKennung);
  if (internal) keys.add(`referenz:${internal}`);
  const verfahren = rawText.match(
    /Kennung des Verfahrens\s*:\s*([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i,
  )?.[1];
  if (verfahren) keys.add(`verfahren:${verfahren.toLowerCase()}`);
  return [...keys];
};

const readinessRank = (status: string | null): number =>
  status === "ready" ? 2 : status === "partial" ? 1 : 0;

const compareCanonicalCandidates = (
  left: CrossSourceDedupeCandidate,
  right: CrossSourceDedupeCandidate,
): number => (
  readinessRank(right.readinessStatus) - readinessRank(left.readinessStatus)
  || right.parsedDocumentCount - left.parsedDocumentCount
  || right.rawTextLength - left.rawTextLength
  || left.id - right.id
);

const deadlineDateKey = (value: Date | null): string | null =>
  value && !Number.isNaN(value.getTime()) ? value.toISOString().slice(0, 10) : null;

type PairMatch = {
  reasons: string[];
  sharedClient: string | null;
  deadlineDate: string | null;
  sharedCpvCodes: string[];
  sharedIdentityKeys: string[];
};

const matchCandidates = (
  left: CrossSourceDedupeCandidate,
  right: CrossSourceDedupeCandidate,
): PairMatch | null => {
  const sameClient = clientsMatch(left.client, right.client);
  const leftDeadline = deadlineDateKey(left.deadlineAt);
  const rightDeadline = deadlineDateKey(right.deadlineAt);
  const sameDeadlineDate = leftDeadline !== null && leftDeadline === rightDeadline ? leftDeadline : null;
  const rightCpv = new Set(normalizeCpvCodes(right.cpvCodes));
  const sharedCpvCodes = normalizeCpvCodes(left.cpvCodes).filter((code) => rightCpv.has(code));
  const rightIdentities = new Set(right.identityKeys);
  const sharedIdentityKeys = left.identityKeys.filter((key) => rightIdentities.has(key));
  // Both sides carry a deterministic procedure reference that disagrees -> distinct lots/procedures.
  if (left.identityKeys.length > 0 && right.identityKeys.length > 0 && sharedIdentityKeys.length === 0) {
    return null;
  }

  const matchedByClient = sameClient && (sameDeadlineDate !== null || sharedCpvCodes.length > 0);
  const matchedByDeadlineCpv = sameDeadlineDate !== null && sharedCpvCodes.length > 0;
  const matchedByIdentity = sharedIdentityKeys.length > 0;
  if (!matchedByClient && !matchedByDeadlineCpv && !matchedByIdentity) return null;

  const reasons = ["gleicher Titel"];
  if (sameClient) reasons.push("gleicher Auftraggeber");
  if (sameDeadlineDate) reasons.push(`gleiche Angebotsfrist (${sameDeadlineDate})`);
  if (sharedCpvCodes.length > 0) reasons.push(`CPV-Überschneidung (${sharedCpvCodes.join(", ")})`);
  if (sharedIdentityKeys.length > 0) reasons.push(`gleiche Verfahrensreferenz (${sharedIdentityKeys.join(", ")})`);
  return {
    reasons,
    sharedClient: sameClient ? (left.client ?? right.client) : null,
    deadlineDate: sameDeadlineDate,
    sharedCpvCodes,
    sharedIdentityKeys,
  };
};

/** Pairwise check using the same rules as findCrossSourceDuplicates (title bucket must match). */
export const matchesCrossSourceDuplicate = (
  left: CrossSourceDedupeCandidate,
  right: CrossSourceDedupeCandidate,
  options: FindCrossSourceDuplicatesOptions = {},
): boolean => {
  const minTitleLength = options.minTitleLength ?? MIN_TITLE_LENGTH;
  const leftTitle = normalizeDedupeTitle(left.title);
  if (leftTitle.length < minTitleLength || normalizeDedupeTitle(right.title) !== leftTitle) return false;
  const maxCreatedDaysApart = options.maxCreatedDaysApart ?? MAX_CREATED_DAYS_APART;
  if (Math.abs(left.createdAt.getTime() - right.createdAt.getTime()) > maxCreatedDaysApart * DAY_MS) return false;
  return matchCandidates(left, right) !== null;
};

export const findCrossSourceDuplicates = (
  candidates: readonly CrossSourceDedupeCandidate[],
  options: FindCrossSourceDuplicatesOptions = {},
): CrossSourceDuplicateGroup[] => {
  const minTitleLength = options.minTitleLength ?? MIN_TITLE_LENGTH;
  const maxCreatedDaysApart = options.maxCreatedDaysApart ?? MAX_CREATED_DAYS_APART;
  const maxCreatedDiffMs = maxCreatedDaysApart * DAY_MS;

  const buckets = new Map<string, CrossSourceDedupeCandidate[]>();
  for (const candidate of candidates) {
    const titleKey = normalizeDedupeTitle(candidate.title);
    if (titleKey.length < minTitleLength) continue;
    const bucket = buckets.get(titleKey) ?? [];
    bucket.push(candidate);
    buckets.set(titleKey, bucket);
  }

  const groups: CrossSourceDuplicateGroup[] = [];
  for (const [titleKey, bucket] of buckets) {
    if (bucket.length < 2) continue;
    const parent = bucket.map((_, index) => index);
    const find = (index: number): number => {
      let root = index;
      while (parent[root] !== root) root = parent[root];
      while (parent[index] !== root) {
        const next = parent[index];
        parent[index] = root;
        index = next;
      }
      return root;
    };
    const union = (left: number, right: number) => {
      const leftRoot = find(left);
      const rightRoot = find(right);
      if (leftRoot !== rightRoot) parent[rightRoot] = leftRoot;
    };
    const pairs: Array<{ left: number; right: number; match: PairMatch }> = [];
    for (let i = 0; i < bucket.length; i += 1) {
      for (let j = i + 1; j < bucket.length; j += 1) {
        if (Math.abs(bucket[i].createdAt.getTime() - bucket[j].createdAt.getTime()) > maxCreatedDiffMs) continue;
        const match = matchCandidates(bucket[i], bucket[j]);
        if (!match) continue;
        pairs.push({ left: i, right: j, match });
        union(i, j);
      }
    }
    if (pairs.length === 0) continue;

    const components = new Map<number, number[]>();
    for (let index = 0; index < bucket.length; index += 1) {
      const root = find(index);
      const component = components.get(root) ?? [];
      component.push(index);
      components.set(root, component);
    }

    for (const component of components.values()) {
      if (component.length < 2) continue;
      // Split components that mix conflicting procedure identities into per-identity clusters;
      // identity-less members (e.g. RSS copies) cannot be assigned to a specific lot and stay separate.
      const identityClusters = new Map<number, number[]>();
      const clusterParent = new Map<number, number>();
      const keyOwner = new Map<string, number>();
      const findCluster = (index: number): number => {
        let root = index;
        while (clusterParent.get(root) !== root) root = clusterParent.get(root) as number;
        while (clusterParent.get(index) !== root) {
          const next = clusterParent.get(index) as number;
          clusterParent.set(index, root);
          index = next;
        }
        return root;
      };
      for (const index of component) {
        if (bucket[index].identityKeys.length === 0) continue;
        clusterParent.set(index, index);
        for (const key of bucket[index].identityKeys) {
          const owner = keyOwner.get(key);
          if (owner === undefined) {
            keyOwner.set(key, index);
          } else {
            const ownerRoot = findCluster(owner);
            const indexRoot = findCluster(index);
            if (ownerRoot !== indexRoot) clusterParent.set(indexRoot, ownerRoot);
          }
        }
      }
      for (const index of clusterParent.keys()) {
        const root = findCluster(index);
        const cluster = identityClusters.get(root) ?? [];
        cluster.push(index);
        identityClusters.set(root, cluster);
      }
      const subComponents = identityClusters.size > 1 ? [...identityClusters.values()] : [component];
      for (const subComponent of subComponents) {
        if (subComponent.length < 2) continue;
        const memberIndexes = new Set(subComponent);
        const members = subComponent.map((index) => bucket[index]).sort(compareCanonicalCandidates);
        const canonical = members[0];
        const reasons = new Set<string>();
        const clients = new Set<string>();
        const deadlineDates = new Set<string>();
        const cpvCodes = new Set<string>();
        const identityKeys = new Set<string>();
        let pairCount = 0;
        for (const pair of pairs) {
          if (!memberIndexes.has(pair.left) || !memberIndexes.has(pair.right)) continue;
          pairCount += 1;
          for (const reason of pair.match.reasons) reasons.add(reason);
          if (pair.match.sharedClient) clients.add(pair.match.sharedClient.trim());
          if (pair.match.deadlineDate) deadlineDates.add(pair.match.deadlineDate);
          for (const code of pair.match.sharedCpvCodes) cpvCodes.add(code);
          for (const key of pair.match.sharedIdentityKeys) identityKeys.add(key);
        }
        if (pairCount === 0) continue;
        groups.push({
          canonicalId: canonical.id,
          duplicateIds: members.slice(1).map((member) => member.id).sort((left, right) => left - right),
          evidence: {
            title: canonical.title ?? "",
            normalizedTitle: titleKey,
            reasons: [...reasons],
            clients: [...clients],
            deadlineDates: [...deadlineDates].sort(),
            cpvCodes: [...cpvCodes].sort(),
            identityKeys: [...identityKeys].sort(),
          },
        });
      }
    }
  }

  return groups.sort((left, right) => left.canonicalId - right.canonicalId);
};

type LoaderRow = {
  id: number;
  source_key: string | null;
  external_id: string | null;
  title: string | null;
  client_name: string | null;
  metadata_json: Record<string, unknown> | null;
  deadline_at: Date | string | null;
  created_at: Date | string;
  readiness_status: string | null;
  raw_text_length: number | string | null;
  parsed_document_count: number | string | null;
  structured_json: Record<string, unknown> | null;
  verfahren_snippet: string | null;
  interne_snippet: string | null;
};

const toDateOrNull = (value: Date | string | null | undefined): Date | null => {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
};

const readStructuredCpvCodes = (structuredJson: Record<string, unknown> | null): string[] => {
  const procurement = structuredJson?.procurement;
  if (!procurement || typeof procurement !== "object") return [];
  const rawCodes = (procurement as Record<string, unknown>).cpv_codes;
  return Array.isArray(rawCodes) ? normalizeCpvCodes(rawCodes) : [];
};

const pickClient = (metadataJson: Record<string, unknown> | null, clientName: string | null): string | null => {
  const metadataClient = metadataJson?.client;
  if (typeof metadataClient === "string" && metadataClient.trim()) return metadataClient.trim();
  if (clientName?.trim()) return clientName.trim();
  return null;
};

export const loadCrossSourceDedupeCandidates = async (
  options: { sinceDays?: number; now?: Date; includeUnqualified?: boolean } = {},
): Promise<CrossSourceDedupeCandidate[]> => {
  const sinceDays = options.sinceDays ?? 30;
  const now = options.now ?? new Date();
  const since = new Date(now.getTime() - sinceDays * DAY_MS);
  const qualityCondition = options.includeUnqualified
    ? sql`t.quality_status <> 'duplicate'`
    : sql`t.quality_status = 'qualified'`;
  const rows = await db.execute(sql`
    SELECT t.id,
           t.source_key,
           t.external_id,
           t.title,
           t.client_name,
           t.metadata_json,
           t.deadline_at,
           t.created_at,
           t.readiness_status,
           length(coalesce(t.raw_text, '')) AS raw_text_length,
           sd.json_blob AS structured_json,
           substring(t.raw_text from 'Kennung des Verfahrens[[:space:]]*:[[:space:]]*[0-9a-fA-F-]{36}') AS verfahren_snippet,
           substring(t.raw_text from 'Interne Kennung[[:space:]]*:[[:space:]]*[^\n]{0,160}') AS interne_snippet,
           (SELECT count(*)::int FROM documents d WHERE d.tender_id = t.id AND d.parse_status = 'parsed') AS parsed_document_count
    FROM tenders t
    LEFT JOIN structured_data sd ON sd.tender_id = t.id
    WHERE ${qualityCondition}
      AND t.duplicate_of_tender_id IS NULL
      AND t.created_at >= ${since.toISOString()}::timestamptz
    ORDER BY t.id
  `);

  return (rows as unknown as LoaderRow[]).map((row) => {
    const metadataJson = row.metadata_json && typeof row.metadata_json === "object" ? row.metadata_json : null;
    const referenceNumber = typeof metadataJson?.reference_number === "string"
      ? metadataJson.reference_number
      : null;
    const identityText = [row.verfahren_snippet, row.interne_snippet].filter(Boolean).join("\n");
    const createdAt = toDateOrNull(row.created_at) ?? new Date(0);
    return {
      id: row.id,
      sourceKey: row.source_key,
      externalId: row.external_id,
      title: row.title,
      client: pickClient(metadataJson, row.client_name),
      deadlineAt: toDateOrNull(row.deadline_at),
      cpvCodes: readStructuredCpvCodes(row.structured_json),
      identityKeys: extractDedupeIdentityKeys({
        sourceKey: row.source_key,
        externalId: row.external_id,
        referenceNumber,
        rawText: identityText,
      }),
      readinessStatus: row.readiness_status,
      parsedDocumentCount: Number(row.parsed_document_count ?? 0),
      rawTextLength: Number(row.raw_text_length ?? 0),
      createdAt,
    };
  });
};

export const applyTenderDuplicateGroup = async (
  canonicalId: number,
  duplicateIds: readonly number[],
  options: { keepExternalId?: boolean } = {},
): Promise<void> => {
  if (duplicateIds.length === 0) return;
  const keepExternalId = options.keepExternalId === true;
  const qualityReason = `Duplikat von Ausschreibung #${canonicalId}`;
  await db.transaction(async (tx) => {
    for (const duplicateId of duplicateIds) {
      await tx.execute(sql`
        DELETE FROM documents duplicate_documents
        USING documents canonical_documents
        WHERE duplicate_documents.tender_id = ${duplicateId}
          AND canonical_documents.tender_id = ${canonicalId}
          AND duplicate_documents.sha256 = canonical_documents.sha256
      `);
      await tx.execute(sql`
        UPDATE documents
        SET tender_id = ${canonicalId}, updated_at = NOW()
        WHERE tender_id = ${duplicateId}
      `);
      await tx.execute(sql`
        DELETE FROM structured_data duplicate_structured
        USING structured_data canonical_structured
        WHERE duplicate_structured.tender_id = ${duplicateId}
          AND canonical_structured.tender_id = ${canonicalId}
      `);
      await tx.execute(sql`
        UPDATE structured_data
        SET tender_id = ${canonicalId}, updated_at = NOW()
        WHERE tender_id = ${duplicateId}
      `);
      await tx.execute(sql`
        DELETE FROM scores duplicate_scores
        USING scores canonical_scores
        WHERE duplicate_scores.tender_id = ${duplicateId}
          AND canonical_scores.tender_id = ${canonicalId}
          AND duplicate_scores.company_id = canonical_scores.company_id
      `);
      await tx.execute(sql`
        UPDATE scores
        SET tender_id = ${canonicalId}, updated_at = NOW()
        WHERE tender_id = ${duplicateId}
      `);
      await tx.execute(sql`
        DELETE FROM insights duplicate_insights
        USING insights canonical_insights
        WHERE duplicate_insights.tender_id = ${duplicateId}
          AND canonical_insights.tender_id = ${canonicalId}
          AND duplicate_insights.company_id = canonical_insights.company_id
      `);
      await tx.execute(sql`
        UPDATE insights
        SET tender_id = ${canonicalId}, updated_at = NOW()
        WHERE tender_id = ${duplicateId}
      `);
      await tx.execute(sql`
        INSERT INTO tracked_tenders (tender_id, company_id, status, owner, deadline_at, notes, created_at, updated_at)
        SELECT ${canonicalId}, company_id, status, owner, deadline_at, notes, created_at, updated_at
        FROM tracked_tenders
        WHERE tender_id = ${duplicateId}
        ON CONFLICT (company_id, tender_id) DO NOTHING
      `);
      await tx.execute(sql`DELETE FROM tracked_tenders WHERE tender_id = ${duplicateId}`);
      await tx.execute(sql`
        UPDATE attribution_events SET tender_id = ${canonicalId} WHERE tender_id = ${duplicateId}
      `);
      await tx.execute(sql`
        UPDATE company_url_match_cache SET tender_id = ${canonicalId} WHERE tender_id = ${duplicateId}
      `);
      if (keepExternalId) {
        await tx.execute(sql`
          UPDATE tenders
          SET quality_status = 'duplicate',
              quality_reason = ${qualityReason},
              duplicate_of_tender_id = ${canonicalId},
              updated_at = NOW()
          WHERE id = ${duplicateId}
        `);
      } else {
        await tx.execute(sql`
          UPDATE tenders
          SET quality_status = 'duplicate',
              quality_reason = ${qualityReason},
              duplicate_of_tender_id = ${canonicalId},
              external_id = NULL,
              updated_at = NOW()
          WHERE id = ${duplicateId}
        `);
      }
    }
  });
};
