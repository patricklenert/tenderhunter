/** eForms fields requested from the TED Search API v3 for submission/documents URLs. */
export const TED_SUBMISSION_FIELDS = [
  "submission-url-lot",
  "document-url-lot",
  "BT-137-Lot",
] as const;

export interface TedSubmissionLot {
  lotId: string | null;
  submissionUrl: string | null;
  documentsUrl: string | null;
}

export interface TedSubmissionInfo {
  lots: TedSubmissionLot[];
  submissionUrls: string[];
  documentsUrls: string[];
}

function stringArray(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (!Array.isArray(value)) return [];
  return value.map((item) => (typeof item === "string" ? item.trim() : ""));
}

function httpUrl(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.toString() : null;
  } catch {
    return null;
  }
}

function uniqueUrls(values: Array<string | null>): string[] {
  return [...new Set(values.filter((value): value is string => Boolean(value)))];
}

/**
 * BT-18 (submission-url-lot) and BT-15 (document-url-lot) are published per
 * lot. TED returns parallel arrays; BT-137-Lot carries the matching lot ids.
 * Every lot keeps its own URLs, even when several lots share the same platform URL.
 */
export function extractTedSubmissionLots(notice: Record<string, unknown>): TedSubmissionInfo {
  const submissionRaw = stringArray(notice["submission-url-lot"] ?? notice["BT-18-Lot"]);
  const documentsRaw = stringArray(notice["document-url-lot"] ?? notice["BT-15-Lot"]);
  const lotIdsRaw = stringArray(notice["BT-137-Lot"] ?? notice["identifier-lot"] ?? notice["tender-lot-identifier"]);
  const count = Math.max(submissionRaw.length, documentsRaw.length, lotIdsRaw.length);
  const lots: TedSubmissionLot[] = [];

  for (let index = 0; index < count; index += 1) {
    const lotId = (lotIdsRaw[index] ?? "").trim() || null;
    const submissionUrl = httpUrl(submissionRaw[index] ?? "") ?? null;
    const documentsUrl = httpUrl(documentsRaw[index] ?? "") ?? null;
    if (!lotId && !submissionUrl && !documentsUrl) continue;
    lots.push({ lotId, submissionUrl, documentsUrl });
  }

  return {
    lots,
    submissionUrls: uniqueUrls(lots.map((lot) => lot.submissionUrl)),
    documentsUrls: uniqueUrls(lots.map((lot) => lot.documentsUrl)),
  };
}
