/**
 * Bekanntmachungsservice (BEMZ) Open-Data API on oeffentlichevergabe.de — keyless data layer.
 *
 * Day export: GET https://oeffentlichevergabe.de/api/notice-exports?pubDay=YYYY-MM-DD&format=csv.zip
 *   ZIP of RFC-4180 CSV tables joined by (noticeIdentifier, noticeVersion) and lotIdentifier.
 *   Only elapsed days (Europe/Berlin) from 2022-12-01 are available; otherwise HTTP 400.
 *   Only formType = "competition" notices are imported into bemz_notices.
 * Detail: GET https://oeffentlichevergabe.de/api/notices/{noticeIdentifier}?format=domain
 *   Domain JSON. Offer deadlines exist only here (lots[].submissionTerms.deadlineReceiptTenders
 *   or deadlineReceiptRequests for two-stage procedures); the CSV export has no deadline.
 *
 * `land` is the German federal state (Bundesland) derived from NUTS level-1 prefix, PLZ or city.
 * `portalUrl` is the public notice page on oeffentlichevergabe.de; the platform link to submit
 * offers is `submissionUrl`. Daily-job state (last imported pubDay) lives in bemz_state (id = 1).
 */
import { desc, eq, isNull, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { deriveBundesland } from "@/lib/bundesland";
import { normalizeCpvCode } from "@/lib/cpv-codes";
import { isEvergabePortalPageUrl, DOCUMENT_EXTENSION_PATTERN } from "@/lib/resource-url";
import { normalizeOeffentlicheVergabeTitle } from "@/lib/public-tender-scraper";
import { bemzNotices, bemzState, type BemzNoticeRow, type NewBemzNotice } from "@/lib/schema";

export const BEMZ_EARLIEST_PUB_DAY = "2022-12-01";
export const BEMZ_MAX_IMPORT_DAYS = 14;
export const BEMZ_DETAIL_DELAY_MS = 300;

const BEMZ_PUBLIC_BASE_URL = "https://oeffentlichevergabe.de";
const BEMZ_EXPORT_URL = `${BEMZ_PUBLIC_BASE_URL}/api/notice-exports`;
const BEMZ_NOTICE_URL = `${BEMZ_PUBLIC_BASE_URL}/api/notices`;
const BEMZ_USER_AGENT = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36";
const BEMZ_EXPORT_TIMEOUT_MS = 60_000;
const BEMZ_DETAIL_TIMEOUT_MS = 30_000;
const BEMZ_DEFAULT_HYDRATE_LIMIT = 50;
const BEMZ_MAX_HYDRATE_LIMIT = 1_000;

export const normalizeBemzTitle = (value: string): string => normalizeOeffentlicheVergabeTitle(value);

export const bemzNoticeUrl = (noticeIdentifier: string): string => (
  noticeIdentifier ? `${BEMZ_PUBLIC_BASE_URL}/ui/de/notices/${encodeURIComponent(noticeIdentifier)}` : ""
);

const NUTS1_BUNDESLAND: Record<string, string> = {
  DE1: "Baden-Württemberg",
  DE2: "Bayern",
  DE3: "Berlin",
  DE4: "Brandenburg",
  DE5: "Bremen",
  DE6: "Hamburg",
  DE7: "Hessen",
  DE8: "Mecklenburg-Vorpommern",
  DE9: "Niedersachsen",
  DEA: "Nordrhein-Westfalen",
  DEB: "Rheinland-Pfalz",
  DEC: "Saarland",
  DED: "Sachsen",
  DEE: "Sachsen-Anhalt",
  DEF: "Schleswig-Holstein",
  DEG: "Thüringen",
};

const deriveBemzLand = (subdivision: string, postCode: string, city: string): string | null => {
  const nuts = subdivision.trim().toUpperCase();
  const fromNuts = nuts.length >= 3 ? NUTS1_BUNDESLAND[nuts.slice(0, 3)] : undefined;
  if (fromNuts) return fromNuts;
  return deriveBundesland(`${postCode} ${city}`.trim());
};

const cleanBemzCity = (value: string): string => {
  const city = value.trim().replace(/^\d{5}\s+/, "").trim();
  return /^\d{5}$/.test(city) ? "" : city;
};

// --- CSV parsing (RFC 4180, BOM, delimiter detection) ---

const detectCsvDelimiter = (input: string): string => {
  const counts: Record<string, number> = { ",": 0, ";": 0, "\t": 0 };
  let inQuotes = false;
  for (let index = 0; index < input.length; index += 1) {
    const character = input[index];
    if (character === '"') {
      if (inQuotes && input[index + 1] === '"') index += 1;
      else inQuotes = !inQuotes;
    } else if (!inQuotes) {
      if (character === "\n" || character === "\r") break;
      if (Object.prototype.hasOwnProperty.call(counts, character)) counts[character] += 1;
    }
  }
  return Object.entries(counts).sort((left, right) => right[1] - left[1])[0][0];
};

/** Parses RFC-4180 CSV (quoted fields, "" escapes, embedded newlines, BOM, `,` / `;` / tab). */
export function parseCsv(text: string): string[][] {
  const input = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  if (!input.trim()) return [];
  const delimiter = detectCsvDelimiter(input);
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  const finishRow = () => {
    row.push(field);
    field = "";
    if (row.length > 1 || row[0] !== "") rows.push(row);
    row = [];
  };
  for (let index = 0; index < input.length; index += 1) {
    const character = input[index];
    if (inQuotes) {
      if (character === '"') {
        if (input[index + 1] === '"') {
          field += '"';
          index += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += character;
      }
    } else if (character === '"' && field.length === 0) {
      inQuotes = true;
    } else if (character === delimiter) {
      row.push(field);
      field = "";
    } else if (character === "\r" || character === "\n") {
      if (character === "\r" && input[index + 1] === "\n") index += 1;
      finishRow();
    } else {
      field += character;
    }
  }
  if (field.length > 0 || row.length > 0) finishRow();
  return rows;
}

const parseCsvRecords = (text: string): Array<Record<string, string>> => {
  const rows = parseCsv(text);
  if (rows.length === 0) return [];
  const header = rows[0].map((column) => column.trim());
  return rows.slice(1).map((row) => {
    const record: Record<string, string> = {};
    header.forEach((column, index) => {
      record[column] = row[index] ?? "";
    });
    return record;
  });
};

// --- Day export parsing and join ---

export interface BemzLot {
  lotIdentifier: string;
  title: string;
  description: string;
  buyerName: string;
  buyerCity: string;
  buyerPostCode: string;
  land: string | null;
  cpvCodes: string[];
  estimatedValue: number | null;
  currency: string | null;
  procedureType: string | null;
  mainNature: string | null;
  placeCity: string | null;
  placePostCode: string | null;
  publicOpeningDate: string | null;
  durationStartDate: string | null;
  durationEndDate: string | null;
}

export interface BemzNotice {
  noticeIdentifier: string;
  noticeVersion: string;
  procedureIdentifier: string;
  formType: string;
  noticeType: string;
  publicationDate: string | null;
  legalBasis: string | null;
  title: string;
  description: string;
  buyerName: string;
  buyerCity: string;
  buyerPostCode: string;
  land: string | null;
  cpvCodes: string[];
  estimatedValue: number | null;
  currency: string | null;
  portalUrl: string;
  lots: BemzLot[];
}

export type BemzExportResult =
  | { available: true; pubDay: string; notices: BemzNotice[]; skippedNonCompetition: number }
  | { available: false; pubDay: string; reason: string };

type CsvRow = Record<string, string>;
type ZipEntry = { entryName: string; isDirectory?: boolean; getData: () => Buffer };
type ZipArchive = new (input: Buffer | string) => { getEntries: () => ZipEntry[] };

const cell = (value: string | undefined): string => (typeof value === "string" ? value.trim() : "");

const cleanMultiline = (value: string): string => value.replace(/\r\n?/g, "\n").trim();

const parseAmount = (value: string | undefined): number | null => {
  const text = cell(value);
  if (!text) return null;
  const amount = Number(text.replace(",", "."));
  return Number.isFinite(amount) ? amount : null;
};

const groupRows = (rows: CsvRow[], keyOf: (row: CsvRow) => string): Map<string, CsvRow[]> => {
  const grouped = new Map<string, CsvRow[]>();
  for (const row of rows) {
    const key = keyOf(row);
    const list = grouped.get(key);
    if (list) list.push(row);
    else grouped.set(key, [row]);
  }
  return grouped;
};

const collectCpvCodes = (rows: CsvRow[]): string[] => {
  const codes: string[] = [];
  for (const row of rows) {
    const type = cell(row.classificationType);
    if (type && type !== "cpv") continue;
    const candidates = [row.mainClassificationCode, ...cell(row.additionalClassificationCodes).split(",")];
    for (const candidate of candidates) {
      const code = normalizeCpvCode(cell(candidate));
      if (code && !codes.includes(code)) codes.push(code);
    }
  }
  return codes;
};

const pickBuyerOrganisation = (rows: CsvRow[]): CsvRow | undefined => (
  rows.find((row) => cell(row.organisationRole) === "buyer") ?? rows[0]
);

const joinBemzTables = (table: (fileName: string) => CsvRow[]): { notices: BemzNotice[]; skippedNonCompetition: number } => {
  const noticeRows = table("notice.csv");
  const purposes = groupRows(table("purpose.csv"), (row) => `${cell(row.noticeIdentifier)}\u0000${cell(row.noticeVersion)}`);
  const organisations = groupRows(table("organisation.csv"), (row) => `${cell(row.noticeIdentifier)}\u0000${cell(row.noticeVersion)}`);
  const classifications = groupRows(table("classification.csv"), (row) => `${cell(row.noticeIdentifier)}\u0000${cell(row.noticeVersion)}`);
  const places = groupRows(table("placeOfPerformance.csv"), (row) => `${cell(row.noticeIdentifier)}\u0000${cell(row.noticeVersion)}`);
  const lotsByNotice = groupRows(table("lot.csv"), (row) => `${cell(row.noticeIdentifier)}\u0000${cell(row.noticeVersion)}`);
  const procedures = new Map<string, CsvRow>();
  for (const row of table("procedure.csv")) {
    const key = `${cell(row.noticeIdentifier)}\u0000${cell(row.noticeVersion)}`;
    if (!procedures.has(key)) procedures.set(key, row);
  }
  const submissionTerms = groupRows(table("submissionTerms.csv"), (row) => `${cell(row.noticeIdentifier)}\u0000${cell(row.noticeVersion)}`);
  const durations = groupRows(table("duration.csv"), (row) => `${cell(row.noticeIdentifier)}\u0000${cell(row.noticeVersion)}`);

  const notices: BemzNotice[] = [];
  let skippedNonCompetition = 0;

  for (const noticeRow of noticeRows) {
    const formType = cell(noticeRow.formType);
    if (formType !== "competition") {
      skippedNonCompetition += 1;
      continue;
    }
    const noticeIdentifier = cell(noticeRow.noticeIdentifier);
    if (!noticeIdentifier) continue;
    const noticeVersion = cell(noticeRow.noticeVersion);
    const key = `${noticeIdentifier}\u0000${noticeVersion}`;
    const noticePurpose = (purposes.get(key) ?? []).find((row) => !cell(row.lotIdentifier));
    const noticeClassification = (classifications.get(key) ?? []).filter((row) => !cell(row.lotIdentifier));
    const noticeCpvCodes = collectCpvCodes(noticeClassification);
    const noticePlaces = (places.get(key) ?? []).filter((row) => !cell(row.lotIdentifier));
    const buyerRow = pickBuyerOrganisation(organisations.get(key) ?? []);
    const procedureType = cell(procedures.get(key)?.procedureType) || null;

    const noticeTitle = cleanMultiline(cell(noticePurpose?.title));
    const noticeDescription = cleanMultiline(noticePurpose?.description ?? "");
    const noticeValue = parseAmount(noticePurpose?.estimatedValue);
    const noticeCurrency = cell(noticePurpose?.estimatedValueCurrency) || null;

    const rawLotIds = (lotsByNotice.get(key) ?? []).map((row) => cell(row.lotIdentifier)).filter(Boolean);
    const lotIds = Array.from(new Set(rawLotIds));
    const effectiveLotIds = lotIds.length > 0 ? lotIds : [""];
    const purposeRows = purposes.get(key) ?? [];
    const placeRows = places.get(key) ?? [];
    const classificationRows = classifications.get(key) ?? [];
    const submissionRows = submissionTerms.get(key) ?? [];
    const durationRows = durations.get(key) ?? [];

    const lots: BemzLot[] = effectiveLotIds.map((lotIdentifier) => {
      const lotPurpose = purposeRows.find((row) => cell(row.lotIdentifier) === lotIdentifier) ?? noticePurpose;
      const lotPlaces = placeRows.filter((row) => cell(row.lotIdentifier) === lotIdentifier);
      const placeCandidates = [...lotPlaces, ...noticePlaces];
      const placeCity = placeCandidates.map((row) => cell(row.placePerformanceCity)).find(Boolean) ?? "";
      const placePostCode = placeCandidates.map((row) => cell(row.placePerformancePostCode)).find(Boolean) ?? "";
      const placeSubdivision = placeCandidates.map((row) => cell(row.placePerformanceCountrySubdivision)).find(Boolean) ?? "";
      const lotCpvCodes = collectCpvCodes(classificationRows.filter((row) => cell(row.lotIdentifier) === lotIdentifier));
      const cpvCodes = lotCpvCodes.length > 0 ? lotCpvCodes : noticeCpvCodes;
      const buyerCity = cleanBemzCity(cell(buyerRow?.organisationCity)) || placeCity;
      const buyerPostCode = cell(buyerRow?.organisationPostCode) || placePostCode;
      const land = deriveBemzLand(cell(buyerRow?.organisationCountrySubdivision), buyerPostCode, buyerCity)
        ?? deriveBemzLand(placeSubdivision, placePostCode, placeCity);
      const lotValue = parseAmount(lotPurpose?.estimatedValue);
      const estimatedValue = lotValue ?? (effectiveLotIds.length === 1 ? noticeValue : null);
      const currency = cell(lotPurpose?.estimatedValueCurrency)
        || (estimatedValue !== null ? noticeCurrency : null);
      const lotSubmission = submissionRows.find((row) => cell(row.lotIdentifier) === lotIdentifier)
        ?? submissionRows.find((row) => !cell(row.lotIdentifier));
      const duration = durationRows.find((row) => cell(row.lotIdentifier) === lotIdentifier);
      return {
        lotIdentifier,
        title: cleanMultiline(cell(lotPurpose?.title)) || noticeTitle,
        description: cleanMultiline(lotPurpose?.description ?? "") || noticeDescription,
        buyerName: cell(buyerRow?.organisationName),
        buyerCity,
        buyerPostCode,
        land,
        cpvCodes,
        estimatedValue,
        currency,
        procedureType,
        mainNature: cell(lotPurpose?.mainNature) || null,
        placeCity: placeCity || null,
        placePostCode: placePostCode || null,
        publicOpeningDate: cell(lotSubmission?.publicOpeningDate) || null,
        durationStartDate: cell(duration?.durationStartDate) || null,
        durationEndDate: cell(duration?.durationEndDate) || null,
      };
    });

    const allLotCpvCodes = Array.from(new Set(lots.flatMap((lot) => lot.cpvCodes)));
    const cpvCodes = noticeCpvCodes.length > 0 ? noticeCpvCodes : allLotCpvCodes;
    const firstLot = lots[0];
    const buyerCity = cleanBemzCity(cell(buyerRow?.organisationCity)) || firstLot?.buyerCity || "";
    const buyerPostCode = cell(buyerRow?.organisationPostCode) || firstLot?.buyerPostCode || "";
    notices.push({
      noticeIdentifier,
      noticeVersion,
      procedureIdentifier: cell(noticeRow.procedureIdentifier),
      formType,
      noticeType: cell(noticeRow.noticeType),
      publicationDate: cell(noticeRow.publicationDate) || null,
      legalBasis: cell(noticeRow.procedureLegalBasis) || null,
      title: noticeTitle || firstLot?.title || "",
      description: noticeDescription || firstLot?.description || "",
      buyerName: cell(buyerRow?.organisationName) || firstLot?.buyerName || "",
      buyerCity,
      buyerPostCode,
      land: firstLot?.land ?? deriveBemzLand(cell(buyerRow?.organisationCountrySubdivision), buyerPostCode, buyerCity),
      cpvCodes,
      estimatedValue: noticeValue,
      currency: noticeCurrency,
      portalUrl: bemzNoticeUrl(noticeIdentifier),
      lots,
    });
  }

  return { notices, skippedNonCompetition };
};

/** Parses an already downloaded `format=csv.zip` day export buffer. Non-competition notices are skipped. */
export function parseBemzExportZip(zipBuffer: Buffer): { notices: BemzNotice[]; skippedNonCompetition: number } {
  if (zipBuffer.length === 0) return { notices: [], skippedNonCompetition: 0 };
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const AdmZip: ZipArchive = require("adm-zip");
  const archive = new AdmZip(zipBuffer);
  const files = new Map<string, string>();
  for (const entry of archive.getEntries()) {
    if (entry.isDirectory) continue;
    const name = entry.entryName.split("/").pop()?.toLowerCase() ?? "";
    if (name.endsWith(".csv")) files.set(name, entry.getData().toString("utf8"));
  }
  if (!files.has("notice.csv")) return { notices: [], skippedNonCompetition: 0 };
  return joinBemzTables((fileName) => {
    const content = files.get(fileName.toLowerCase());
    return content ? parseCsvRecords(content) : [];
  });
}

/** Downloads and parses one elapsed day export. HTTP 400 resolves to `{ available: false, reason }`. */
export async function fetchBemzDayExport(pubDay: string): Promise<BemzExportResult> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(pubDay)) {
    throw new Error(`Ungueltiger BEMZ-pubDay: ${pubDay}`);
  }
  const url = `${BEMZ_EXPORT_URL}?pubDay=${encodeURIComponent(pubDay)}&format=csv.zip`;
  const response = await fetch(url, {
    headers: { "User-Agent": BEMZ_USER_AGENT, Accept: "application/zip, */*" },
    signal: AbortSignal.timeout(BEMZ_EXPORT_TIMEOUT_MS),
  });
  if (response.status === 400) {
    const reason = (await response.text().catch(() => "")).trim() || "HTTP 400";
    return { available: false, pubDay, reason };
  }
  if (!response.ok) {
    throw new Error(`BEMZ-Export ${pubDay}: HTTP ${response.status}`);
  }
  const buffer = Buffer.from(await response.arrayBuffer());
  return { available: true, pubDay, ...parseBemzExportZip(buffer) };
}

// --- Detail domain JSON ---

export type BemzNoticeDomain = Record<string, unknown>;

type JsonRecord = Record<string, unknown>;

const asRecord = (value: unknown): JsonRecord | null => (
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : null
);
const asArray = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const asText = (value: unknown): string => (typeof value === "string" ? value : typeof value === "number" ? String(value) : "");

const codeOf = (value: unknown): string => {
  if (typeof value === "string") return value.trim();
  const record = asRecord(value);
  return record ? asText(record.value).trim() : "";
};

const localizedTexts = (value: unknown): string[] => {
  if (typeof value === "string") {
    const text = value.trim();
    return text ? [text] : [];
  }
  if (Array.isArray(value)) {
    const entries = value.flatMap((item) => {
      if (typeof item === "string") return item.trim() ? [{ value: item.trim(), language: "" }] : [];
      const record = asRecord(item);
      const text = asText(record?.value).trim();
      if (!text) return [];
      return [{ value: text, language: asText(record?.languageId ?? record?.language ?? record?.languageCode) }];
    });
    const german = entries.filter((entry) => /^de/i.test(entry.language));
    return (german.length > 0 ? german : entries).map((entry) => entry.value);
  }
  const record = asRecord(value);
  return record ? localizedTexts(record.value) : [];
};

const firstLocalized = (value: unknown): string => localizedTexts(value)[0] ?? "";

const joinLocalized = (value: unknown): string => localizedTexts(value).join("\n\n").trim();

const parseDomainValue = (raw: unknown): { value: number | null; currency: string | null } => {
  if (typeof raw === "number" && Number.isFinite(raw)) return { value: raw, currency: null };
  const record = asRecord(raw);
  if (!record) return { value: null, currency: null };
  const numeric = typeof record.value === "number" ? record.value : Number.parseFloat(asText(record.value));
  return {
    value: Number.isFinite(numeric) ? numeric : null,
    currency: asText(record.currencyID ?? record.currency).trim() || null,
  };
};

const parseIsoTimestamp = (value: unknown): number | null => {
  const text = asText(value).trim();
  if (!text) return null;
  const parsed = Date.parse(text);
  return Number.isNaN(parsed) ? null : parsed;
};

export interface BemzDerivedFields {
  title: string;
  description: string;
  buyerName: string;
  buyerCity: string;
  land: string | null;
  cpvCodes: string[];
  deadlineAt: string | null;
  submissionUrl: string | null;
  portalUrl: string;
  documents: string[];
  value: number | null;
  currency: string | null;
  procedureType: string | null;
  tedPublication: JsonRecord | null;
  contact: string;
  duration: string | null;
  lotDescription: string | null;
}

/** Pure derivation of notice-level fields from a `format=domain` detail JSON. */
export function deriveBemzNoticeFields(domain: BemzNoticeDomain): BemzDerivedFields {
  const noticeIdentifier = asText(domain.noticeIdentifier).trim();
  const purpose = asRecord(domain.purpose);
  const lots = asArray(domain.lots).map(asRecord).filter((lot): lot is JsonRecord => lot !== null);

  const organisations = asArray(domain.organisation)
    .map(asRecord)
    .filter((organisation): organisation is JsonRecord => organisation !== null);
  const buyerRefs = asArray(domain.buyers)
    .map((buyer) => asText(asRecord(buyer)?.organisationReference).trim())
    .filter(Boolean);
  let buyerOrganisation = buyerRefs.length > 0
    ? organisations.find((organisation) => buyerRefs.includes(asText(organisation.partyIdentification)))
    : undefined;
  if (!buyerOrganisation) {
    const roles = asRecord(domain.organisationRoles);
    if (roles) {
      const buyerParty = Object.entries(roles).find(([, roleValue]) => (
        asArray(asRecord(roleValue)?.roles).some((role) => codeOf(role) === "buyer")
      ))?.[0];
      if (buyerParty) {
        buyerOrganisation = organisations.find((organisation) => asText(organisation.partyIdentification) === buyerParty);
      }
    }
  }
  if (!buyerOrganisation) buyerOrganisation = organisations[0];

  const address = asRecord(buyerOrganisation?.address);
  const rawCity = asText(address?.city);
  let buyerCity = cleanBemzCity(rawCity);
  const buyerPostCode = asText(address?.postCode).trim() || (/^\d{5}$/.test(rawCity.trim()) ? rawCity.trim() : "");
  const placeRecords = asArray(domain.placeOfPerformance).map(asRecord).filter((place): place is JsonRecord => place !== null);
  const placeCity = placeRecords.map((place) => cleanBemzCity(asText(place.placePerformanceCity))).find(Boolean) ?? "";
  if (!buyerCity) buyerCity = placeCity;
  let land = deriveBemzLand(codeOf(address?.countrySubdivision), buyerPostCode, buyerCity);
  if (!land) {
    for (const place of placeRecords) {
      land = deriveBemzLand(
        codeOf(place.placePerformanceCountrySubdivision),
        asText(place.placePerformancePostCode).trim(),
        cleanBemzCity(asText(place.placePerformanceCity)),
      );
      if (land) break;
    }
  }
  if (!land) land = deriveBemzLand("", buyerPostCode, buyerCity);

  let title = firstLocalized(purpose?.title);
  let description = joinLocalized(purpose?.description);
  if (!title) title = firstLocalized(asRecord(lots[0]?.purpose)?.title);
  if (!description) description = joinLocalized(asRecord(lots[0]?.purpose)?.description);

  const cpvCodes: string[] = [];
  const addCpv = (raw: unknown) => {
    const code = normalizeCpvCode(asText(raw));
    if (code && !cpvCodes.includes(code)) cpvCodes.push(code);
  };
  const addClassification = (value: unknown) => {
    const classification = asRecord(value);
    if (!classification) return;
    addCpv(codeOf(classification.mainClassificationCode));
    for (const extra of asArray(classification.additionalClassificationCode)) addCpv(codeOf(extra));
  };
  addClassification(domain.classification);
  for (const lot of lots) addClassification(lot.classification);

  let earliestDeadline: number | null = null;
  let submissionUrl: string | null = null;
  let fallbackToolUrl: string | null = null;
  const documents: string[] = [];
  const addDocument = (raw: unknown) => {
    const url = asText(raw).trim();
    if (!/^https?:\/\//i.test(url) || documents.includes(url)) return;
    // evergabe tenderdetails/tenderdocuments pages are portal pages, never
    // files: they answer HTTP 400 to downloads and created an endless
    // retry treadmill on these resources.
    if (isEvergabePortalPageUrl(url)) return;
    // procurementDocuments links are portal landing pages by construction
    // (0/7834 Zeilen tragen eine Datei-URL): Login-Walls, die den Download
    // immer scheitern lassen und den Tender auf blocked stranden. Nur
    // dateiähnliche URLs gelten als Dokumente.
    if (!DOCUMENT_EXTENSION_PATTERN.test(url)) return;
    documents.push(url);
  };
  for (const lot of lots) {
    const submissionTerms = asRecord(lot.submissionTerms);
    if (submissionTerms) {
      for (const deadlineKey of ["deadlineReceiptTenders", "deadlineReceiptRequests"]) {
        const timestamp = parseIsoTimestamp(submissionTerms[deadlineKey]);
        if (timestamp !== null && (earliestDeadline === null || timestamp < earliestDeadline)) earliestDeadline = timestamp;
      }
      const lotSubmissionUrl = asText(submissionTerms.submissionUrl).trim();
      if (!submissionUrl && /^https?:\/\//i.test(lotSubmissionUrl)) submissionUrl = lotSubmissionUrl;
    }
    const toolUrl = asText(asRecord(lot.communication)?.toolAtypicalUrl).trim();
    if (!fallbackToolUrl && /^https?:\/\//i.test(toolUrl)) fallbackToolUrl = toolUrl;
    for (const document of asArray(lot.procurementDocuments)) addDocument(asRecord(document)?.url);
  }

  let { value, currency } = parseDomainValue(purpose?.estimatedValue);
  if (value === null) {
    let sum = 0;
    let found = false;
    let lotCurrency: string | null = null;
    for (const lot of lots) {
      const lotValue = parseDomainValue(asRecord(lot.purpose)?.estimatedValue);
      if (lotValue.value === null) continue;
      found = true;
      sum += lotValue.value;
      if (!lotCurrency && lotValue.currency) lotCurrency = lotValue.currency;
    }
    if (found) {
      value = sum;
      currency = lotCurrency;
    }
  }
  if (value !== null && !currency) {
    for (const lot of lots) {
      const lotCurrency = parseDomainValue(asRecord(lot.purpose)?.estimatedValue).currency;
      if (lotCurrency) {
        currency = lotCurrency;
        break;
      }
    }
  }

  const contactPoint = asRecord(buyerOrganisation?.contactPoint);
  const contactParts: string[] = [];
  const contactEmail = asText(contactPoint?.emailAddress).trim();
  const contactPhone = asText(contactPoint?.telephoneNumber).trim();
  const contactWeb = asText(buyerOrganisation?.organisationContactInternetAddress).trim();
  if (contactEmail) contactParts.push(`E-Mail: ${contactEmail}`);
  if (contactPhone) contactParts.push(`Tel: ${contactPhone}`);
  if (contactWeb) contactParts.push(`Web: ${contactWeb}`);

  const datePart = (raw: unknown): string | null => {
    const text = asText(raw).trim();
    if (!text) return null;
    return text.match(/^\d{4}-\d{2}-\d{2}/)?.[0] ?? text;
  };
  let duration: string | null = null;
  let lotDescription: string | null = null;
  for (const lot of lots) {
    if (!lotDescription) {
      const lotPurposeDescription = joinLocalized(asRecord(lot.purpose)?.description);
      if (lotPurposeDescription.length > 10) lotDescription = lotPurposeDescription;
    }
    if (!duration) {
      const lotDuration = asRecord(lot.duration);
      const contractPeriod = asRecord(lot.contractPeriod);
      const start = datePart(lotDuration?.durationStartDate ?? contractPeriod?.startDate);
      const end = datePart(lotDuration?.durationEndDate ?? contractPeriod?.endDate);
      if (start || end) duration = `Start: ${start ?? "?"}, Ende: ${end ?? "?"}`;
    }
  }

  return {
    title,
    description,
    buyerName: asText(buyerOrganisation?.organisationName).trim(),
    buyerCity,
    land,
    cpvCodes,
    deadlineAt: earliestDeadline === null ? null : new Date(earliestDeadline).toISOString(),
    submissionUrl: submissionUrl ?? fallbackToolUrl,
    portalUrl: bemzNoticeUrl(noticeIdentifier),
    documents,
    value,
    currency,
    procedureType: codeOf(asRecord(domain.procedure)?.procedureType) || null,
    tedPublication: asRecord(domain.tedPublication),
    contact: contactParts.join(", "),
    duration,
    lotDescription,
  };
}

export async function fetchBemzNoticeDetail(noticeIdentifier: string): Promise<BemzNoticeDomain> {
  const identifier = noticeIdentifier.trim();
  if (!identifier) throw new Error("BEMZ-Detail: noticeIdentifier fehlt");
  const url = `${BEMZ_NOTICE_URL}/${encodeURIComponent(identifier)}?format=domain`;
  const response = await fetch(url, {
    headers: { "User-Agent": BEMZ_USER_AGENT, Accept: "application/json" },
    signal: AbortSignal.timeout(BEMZ_DETAIL_TIMEOUT_MS),
  });
  if (!response.ok) {
    const body = (await response.text().catch(() => "")).trim().slice(0, 200);
    throw new Error(`BEMZ-Detail ${identifier}: HTTP ${response.status}${body ? ` (${body})` : ""}`);
  }
  const json: unknown = await response.json();
  if (json === null || typeof json !== "object" || Array.isArray(json)) {
    throw new Error(`BEMZ-Detail ${identifier}: unerwartete Antwort`);
  }
  return json as BemzNoticeDomain;
}

// --- Date helpers and daily-job planning ---

const BERLIN_DAY_FORMATTER = new Intl.DateTimeFormat("en-US", {
  timeZone: "Europe/Berlin",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/** Berlin calendar day (YYYY-MM-DD) for an instant. */
export const berlinDateString = (date: Date = new Date()): string => {
  const parts = new Map(BERLIN_DAY_FORMATTER.formatToParts(date).map(({ type, value }) => [type, value]));
  return `${parts.get("year")}-${parts.get("month")}-${parts.get("day")}`;
};

export const addBemzDays = (day: string, deltaDays: number): string => {
  const [year, month, date] = day.split("-").map((part) => Number.parseInt(part, 10));
  const shifted = new Date(Date.UTC(year, month - 1, date + deltaDays));
  return shifted.toISOString().slice(0, 10);
};

/**
 * Missing export days after the last imported day up to yesterday (Europe/Berlin),
 * at most `maxDays` per run (default 14). Without state, starts with the last `maxDays` days.
 */
export function planBemzMissingDays(
  lastImportedPubDay: string | null,
  options: { now?: Date; maxDays?: number } = {},
): string[] {
  const now = options.now ?? new Date();
  const maxDays = Math.max(1, options.maxDays ?? BEMZ_MAX_IMPORT_DAYS);
  const yesterday = addBemzDays(berlinDateString(now), -1);
  if (yesterday < BEMZ_EARLIEST_PUB_DAY) return [];
  const lastDay = lastImportedPubDay && /^\d{4}-\d{2}-\d{2}$/.test(lastImportedPubDay) ? lastImportedPubDay : null;
  if (lastDay && lastDay >= yesterday) return [];

  let cursor = lastDay ? addBemzDays(lastDay, 1) : addBemzDays(yesterday, -(maxDays - 1));
  if (cursor < BEMZ_EARLIEST_PUB_DAY) cursor = BEMZ_EARLIEST_PUB_DAY;
  const days: string[] = [];
  while (cursor <= yesterday && days.length < maxDays) {
    days.push(cursor);
    cursor = addBemzDays(cursor, 1);
  }
  return days;
}

// --- Persistence ---

export interface BemzImportState {
  lastImportedPubDay: string | null;
  updatedAt: Date | null;
}

export async function getBemzImportState(): Promise<BemzImportState> {
  const selectState = async () => {
    const rows = await db.select().from(bemzState).where(eq(bemzState.id, 1)).limit(1);
    return rows[0];
  };
  let row = await selectState();
  if (!row) {
    await db.insert(bemzState).values({ id: 1 }).onConflictDoNothing();
    row = await selectState();
  }
  return {
    lastImportedPubDay: row?.lastImportedPubDay ?? null,
    updatedAt: row?.updatedAt ?? null,
  };
}

export async function setBemzLastImportedDay(pubDay: string): Promise<void> {
  await db
    .insert(bemzState)
    .values({ id: 1, lastImportedPubDay: pubDay, updatedAt: new Date() })
    .onConflictDoUpdate({
      target: bemzState.id,
      set: {
        lastImportedPubDay: sql`GREATEST(${bemzState.lastImportedPubDay}, ${pubDay})`,
        updatedAt: new Date(),
      },
    });
}

export interface BemzImportResult {
  pubDay: string;
  available: boolean;
  reason?: string;
  notices: number;
  rowsUpserted: number;
  skippedNonCompetition: number;
}

const exportNoticeToRow = (notice: BemzNotice): NewBemzNotice => {
  const publicationDate = notice.publicationDate ? new Date(notice.publicationDate) : null;
  return {
    noticeIdentifier: notice.noticeIdentifier,
    noticeVersion: notice.noticeVersion || null,
    procedureIdentifier: notice.procedureIdentifier || null,
    formType: notice.formType || null,
    noticeType: notice.noticeType || null,
    publicationDate: publicationDate && !Number.isNaN(publicationDate.getTime()) ? publicationDate : null,
    title: notice.title || null,
    titleNormalized: notice.title ? normalizeBemzTitle(notice.title) || null : null,
    buyerName: notice.buyerName || null,
    buyerCity: notice.buyerCity || null,
    land: notice.land,
    cpvCodes: notice.cpvCodes,
    portalUrl: notice.portalUrl || null,
    importedAt: new Date(),
  };
};

/** Downloads one day export and upserts its competition notices (competition only). */
export async function importBemzDayExport(pubDay: string): Promise<BemzImportResult> {
  const exportResult = await fetchBemzDayExport(pubDay);
  if (!exportResult.available) {
    return {
      pubDay,
      available: false,
      reason: exportResult.reason,
      notices: 0,
      rowsUpserted: 0,
      skippedNonCompetition: 0,
    };
  }
  let rowsUpserted = 0;
  for (const notice of exportResult.notices) {
    const row = exportNoticeToRow(notice);
    await db
      .insert(bemzNotices)
      .values(row)
      .onConflictDoUpdate({
        target: bemzNotices.noticeIdentifier,
        set: {
          noticeVersion: row.noticeVersion,
          procedureIdentifier: row.procedureIdentifier,
          formType: row.formType,
          noticeType: row.noticeType,
          publicationDate: row.publicationDate,
          title: row.title,
          titleNormalized: row.titleNormalized,
          buyerName: row.buyerName,
          buyerCity: row.buyerCity,
          land: row.land,
          cpvCodes: row.cpvCodes,
          portalUrl: row.portalUrl,
          importedAt: row.importedAt,
        },
      });
    rowsUpserted += 1;
  }
  await setBemzLastImportedDay(pubDay);
  return {
    pubDay,
    available: true,
    notices: exportResult.notices.length,
    rowsUpserted,
    skippedNonCompetition: exportResult.skippedNonCompetition,
  };
}

export interface BemzHydrateResult {
  attempted: number;
  hydrated: number;
  failed: number;
  remaining: number;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Fetches `format=domain` details for competition notices without domain_json (newest
 * publication first), sequentially with >= 300 ms between calls, bounded per run.
 */
export async function hydrateBemzNoticeDetails(options: { limit?: number } = {}): Promise<BemzHydrateResult> {
  const requestedLimit = Math.trunc(options.limit ?? BEMZ_DEFAULT_HYDRATE_LIMIT);
  const limit = Math.min(Math.max(Number.isFinite(requestedLimit) ? requestedLimit : BEMZ_DEFAULT_HYDRATE_LIMIT, 1), BEMZ_MAX_HYDRATE_LIMIT);
  const rows = await db
    .select({
      noticeIdentifier: bemzNotices.noticeIdentifier,
      title: bemzNotices.title,
      buyerName: bemzNotices.buyerName,
      buyerCity: bemzNotices.buyerCity,
      land: bemzNotices.land,
      cpvCodes: bemzNotices.cpvCodes,
      portalUrl: bemzNotices.portalUrl,
    })
    .from(bemzNotices)
    .where(isNull(bemzNotices.domainJson))
    .orderBy(sql`${bemzNotices.publicationDate} DESC NULLS LAST`, desc(bemzNotices.importedAt))
    .limit(limit);

  let hydrated = 0;
  let failed = 0;
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    try {
      const domain = await fetchBemzNoticeDetail(row.noticeIdentifier);
      const derived = deriveBemzNoticeFields(domain);
      const title = derived.title || row.title || "";
      await db
        .update(bemzNotices)
        .set({
          ...(title ? { title, titleNormalized: normalizeBemzTitle(title) || null } : {}),
          ...(derived.buyerName || row.buyerName ? { buyerName: derived.buyerName || row.buyerName } : {}),
          ...(derived.buyerCity || row.buyerCity ? { buyerCity: derived.buyerCity || row.buyerCity } : {}),
          ...(derived.land || row.land ? { land: derived.land ?? row.land } : {}),
          cpvCodes: derived.cpvCodes.length > 0 ? derived.cpvCodes : row.cpvCodes,
          deadlineAt: derived.deadlineAt ? new Date(derived.deadlineAt) : null,
          ...(derived.portalUrl || row.portalUrl ? { portalUrl: derived.portalUrl || row.portalUrl } : {}),
          submissionUrl: derived.submissionUrl,
          tedPublication: derived.tedPublication,
          domainJson: domain,
          detailedAt: new Date(),
        })
        .where(eq(bemzNotices.noticeIdentifier, row.noticeIdentifier));
      hydrated += 1;
    } catch (error) {
      failed += 1;
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[bemz] Detail-Anreicherung ${row.noticeIdentifier} fehlgeschlagen: ${message}`);
    }
    if (index < rows.length - 1) await sleep(BEMZ_DETAIL_DELAY_MS);
  }

  const remainingRows = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(bemzNotices)
    .where(isNull(bemzNotices.domainJson));
  return {
    attempted: rows.length,
    hydrated,
    failed,
    remaining: Number(remainingRows[0]?.count ?? 0),
  };
}

/** Exact normalized-title candidates ordered by publication date descending. */
export async function findBemzNoticesByTitle(title: string): Promise<BemzNoticeRow[]> {
  const normalized = normalizeBemzTitle(title);
  if (!normalized) return [];
  return db
    .select()
    .from(bemzNotices)
    .where(eq(bemzNotices.titleNormalized, normalized))
    .orderBy(sql`${bemzNotices.publicationDate} DESC NULLS LAST`, desc(bemzNotices.importedAt));
}
