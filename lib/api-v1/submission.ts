export interface SubmissionLotInfo {
  lotId: string | null;
  submissionUrl: string | null;
  documentsUrl: string | null;
}

export interface SubmissionInfo {
  submissionUrls: string[];
  documentsUrls: string[];
  lots: SubmissionLotInfo[];
}

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

const asArray = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

function text(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed || null;
}

function httpUrl(value: unknown): string | null {
  const raw = text(value);
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.toString() : null;
  } catch {
    return null;
  }
}

function uniqueUrls(values: Array<string | null>): string[] {
  return [...new Set(values.filter((value): value is string => Boolean(value)))];
}

function addUrl(target: string[], value: unknown): void {
  const url = httpUrl(value);
  if (url && !target.includes(url)) target.push(url);
}

/**
 * Reads whatever the Tender Hunter metadata already carries:
 * - new eForms mapping (submission_lots, submission_urls, documents_urls)
 * - BEMZ promotion (submission_url, pdf_urls documents)
 * - legacy single fields.
 * Missing metadata yields empty arrays, never a guessed URL.
 */
export function extractSubmissionInfoFromMetadata(metadata: unknown): SubmissionInfo {
  const meta = asRecord(metadata);
  const submissionUrls: string[] = [];
  const documentsUrls: string[] = [];
  const lots: SubmissionLotInfo[] = [];

  addUrl(submissionUrls, meta.submission_url ?? meta.submissionUrl);
  addUrl(documentsUrls, meta.documents_url ?? meta.documentsUrl ?? meta.document_url);
  for (const key of ["submission_urls", "submissionUrls"]) {
    for (const value of asArray(meta[key])) addUrl(submissionUrls, value);
  }
  for (const key of ["documents_urls", "documentsUrls"]) {
    for (const value of asArray(meta[key])) addUrl(documentsUrls, value);
  }

  for (const key of ["submission_lots", "submissionLots"]) {
    for (const rawLot of asArray(meta[key])) {
      const lot = asRecord(rawLot);
      const submissionUrl = httpUrl(lot.submissionUrl ?? lot.submission_url);
      const documentsUrl = httpUrl(lot.documentsUrl ?? lot.documents_url);
      if (!submissionUrl && !documentsUrl) continue;
      lots.push({
        lotId: text(lot.lotId ?? lot.lot_id ?? lot.id),
        submissionUrl,
        documentsUrl,
      });
    }
  }

  return {
    submissionUrls: uniqueUrls([...submissionUrls, ...lots.map((lot) => lot.submissionUrl)]),
    documentsUrls: uniqueUrls([...documentsUrls, ...lots.map((lot) => lot.documentsUrl)]),
    lots,
  };
}

/** BEMZ domain JSON keeps submission/documents URLs per lot in domain_json.lots[]. */
export function extractSubmissionInfoFromBemzDomain(domainJson: unknown, fallbackSubmissionUrl?: unknown): SubmissionInfo {
  const domain = asRecord(domainJson);
  const lots: SubmissionLotInfo[] = [];

  for (const rawLot of asArray(domain.lots)) {
    const lot = asRecord(rawLot);
    const submissionTerms = asRecord(lot.submissionTerms);
    const submissionUrl = httpUrl(submissionTerms.submissionUrl);
    const documentUrls = asArray(lot.procurementDocuments)
      .map((item) => httpUrl(asRecord(item).url))
      .filter((value): value is string => Boolean(value));
    const documentsUrl = documentUrls[0] ?? null;
    if (!submissionUrl && !documentsUrl) continue;
    lots.push({
      lotId: text(lot.id ?? lot.lotId ?? lot.identifier),
      submissionUrl,
      documentsUrl,
    });
  }

  const fallback = httpUrl(fallbackSubmissionUrl);
  return {
    submissionUrls: uniqueUrls([...lots.map((lot) => lot.submissionUrl), fallback]),
    documentsUrls: uniqueUrls(lots.map((lot) => lot.documentsUrl)),
    lots,
  };
}
