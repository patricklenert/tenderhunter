import assert from "node:assert/strict";
import { authenticateAgentRequest, AGENT_API_KEY_ENV } from "../lib/api-v1/auth";
import { extractTedSubmissionLots, TED_SUBMISSION_FIELDS } from "../lib/api-v1/ted-eforms";
import {
  extractSubmissionInfoFromBemzDomain,
  extractSubmissionInfoFromMetadata,
} from "../lib/api-v1/submission";
import {
  decodeCursor,
  encodeCursor,
  extractCpvCodes,
  parseCpvPrefixes,
  parseTenderListQuery,
} from "../lib/api-v1/tenders";
import { resolveSafeDocumentPath } from "../lib/api-v1/documents";

let passed = 0;
const check = (name: string, fn: () => void) => {
  try {
    fn();
    passed += 1;
    console.log(`  OK  ${name}`);
  } catch (error) {
    console.error(`FAIL  ${name}`);
    throw error;
  }
};

const previousKey = process.env[AGENT_API_KEY_ENV];
delete process.env[AGENT_API_KEY_ENV];

check("Agent-API ohne konfigurierten Key: 503", () => {
  const response = authenticateAgentRequest(new Request("http://localhost/api/v1/tenders"));
  assert.ok(response instanceof Response);
  assert.equal(response.status, 503);
});

process.env[AGENT_API_KEY_ENV] = "test-agent-key";
check("Agent-API ohne Header: 401", () => {
  const response = authenticateAgentRequest(new Request("http://localhost/api/v1/tenders"));
  assert.ok(response instanceof Response);
  assert.equal(response.status, 401);
});
check("Agent-API falscher Bearer-Key: 401", () => {
  const response = authenticateAgentRequest(new Request("http://localhost/api/v1/tenders", {
    headers: { authorization: "Bearer wrong" },
  }));
  assert.ok(response instanceof Response);
  assert.equal(response.status, 401);
});
check("Agent-API Bearer-Key akzeptiert", () => {
  const response = authenticateAgentRequest(new Request("http://localhost/api/v1/tenders", {
    headers: { authorization: "Bearer test-agent-key" },
  }));
  assert.equal(response, null);
});
check("Agent-API x-api-key akzeptiert", () => {
  const response = authenticateAgentRequest(new Request("http://localhost/api/v1/tenders", {
    headers: { "x-api-key": "test-agent-key" },
  }));
  assert.equal(response, null);
});

if (previousKey === undefined) delete process.env[AGENT_API_KEY_ENV];
else process.env[AGENT_API_KEY_ENV] = previousKey;

check("Cursor Roundtrip", () => {
  const updatedAt = new Date("2026-12-17T10:11:12.345Z");
  const cursor = encodeCursor({ updatedAt, id: 12345 });
  const decoded = decodeCursor(cursor);
  assert.equal(decoded.updatedAt.toISOString(), updatedAt.toISOString());
  assert.equal(decoded.id, 12345);
});
check("Ungueltiger Cursor wird abgelehnt", () => {
  assert.throws(() => decodeCursor("not-a-cursor"), /Ungueltiger cursor/);
});
check("CPV-Prefixe werden normalisiert", () => {
  assert.deepEqual(parseCpvPrefixes("72, 48000000"), ["72", "48000000"]);
  assert.deepEqual(parseCpvPrefixes(""), []);
  assert.throws(() => parseCpvPrefixes("7"), /2 bis 8/);
  assert.throws(() => parseCpvPrefixes("abc"), /Ungueltiger CPV/);
});
check("Listen-Query Defaults und Filter", () => {
  const defaults = parseTenderListQuery(new URLSearchParams());
  assert.equal(defaults.limit, 50);
  assert.equal(defaults.qualityStatus, "qualified");
  assert.equal(defaults.includeNoDeadline, false);
  assert.deepEqual(defaults.cpvCodes, []);
  assert.equal(defaults.cursor, null);

  const query = parseTenderListQuery(new URLSearchParams({
    deadlineFrom: "2026-12-27",
    deadlineTo: "2027-01-31",
    includeNoDeadline: "true",
    cpv: "72,72200000",
    category: "IT-Dienstleistungen",
    source: "ted,bund-rss",
    updatedSince: "2026-12-01T00:00:00.000Z",
    limit: "100",
    qualityStatus: "all",
  }));
  assert.equal(query.deadlineFrom?.toISOString(), "2026-12-27T00:00:00.000Z");
  assert.equal(query.deadlineTo?.toISOString(), "2027-01-31T23:59:59.999Z");
  assert.equal(query.includeNoDeadline, true);
  assert.deepEqual(query.cpvCodes, ["72", "72200000"]);
  assert.deepEqual(query.sources, ["ted", "bund-rss"]);
  assert.equal(query.qualityStatus, "all");
});

check("Listen-Query lehnt ungueltige Werte ab", () => {
  assert.throws(() => parseTenderListQuery(new URLSearchParams({ limit: "101" })), /limit/);
  assert.throws(() => parseTenderListQuery(new URLSearchParams({ limit: "0" })), /limit/);
  assert.throws(() => parseTenderListQuery(new URLSearchParams({ deadlineFrom: "morgen" })), /deadlineFrom/);
  assert.throws(() => parseTenderListQuery(new URLSearchParams({ cursor: "kaputt" })), /cursor/);
  assert.throws(() => parseTenderListQuery(new URLSearchParams({ qualityStatus: "QUALIFIED; DROP" })), /qualityStatus/);
});

check("TED eForms: alle URLs je Los bleiben erhalten", () => {
  const info = extractTedSubmissionLots({
    "publication-number": "711842-2026",
    "submission-url-lot": ["https://portal.example/start", "https://portal.example/start"],
    "document-url-lot": ["https://portal.example/docs/1", "https://portal.example/docs/2"],
    "BT-137-Lot": ["LOT-0001", "LOT-0002"],
  });
  assert.equal(info.lots.length, 2);
  assert.deepEqual(info.lots[0], {
    lotId: "LOT-0001",
    submissionUrl: "https://portal.example/start",
    documentsUrl: "https://portal.example/docs/1",
  });
  assert.deepEqual(info.lots[1], {
    lotId: "LOT-0002",
    submissionUrl: "https://portal.example/start",
    documentsUrl: "https://portal.example/docs/2",
  });
  assert.deepEqual(info.submissionUrls, ["https://portal.example/start"]);
  assert.deepEqual(info.documentsUrls, ["https://portal.example/docs/1", "https://portal.example/docs/2"]);
});

check("TED eForms: BT-18/BT-15 Fallback und ungueltige URLs", () => {
  const info = extractTedSubmissionLots({
    "BT-18-Lot": ["https://portal.example/submit", "javascript:alert(1)"],
    "BT-15-Lot": ["https://portal.example/docs"],
    "BT-137-Lot": ["LOT-0001", "LOT-0002"],
  });
  assert.equal(info.lots.length, 2);
  assert.equal(info.lots[0].submissionUrl, "https://portal.example/submit");
  assert.equal(info.lots[1].submissionUrl, null);
  assert.equal(info.lots[1].documentsUrl, null);
});
check("TED Feldliste enthaelt BT-18/BT-15", () => {
  assert.ok(TED_SUBMISSION_FIELDS.includes("submission-url-lot"));
  assert.ok(TED_SUBMISSION_FIELDS.includes("document-url-lot"));
  assert.ok(TED_SUBMISSION_FIELDS.includes("BT-137-Lot"));
});

check("Metadaten-Submission-Info", () => {
  const info = extractSubmissionInfoFromMetadata({
    submission_url: "https://portal.example/1",
    submission_urls: ["https://portal.example/2"],
    documents_urls: ["https://portal.example/docs"],
    submission_lots: [
      { lotId: "LOT-1", submissionUrl: "https://portal.example/lot1", documentsUrl: "https://portal.example/lot1/docs" },
    ],
  });
  assert.deepEqual(info.submissionUrls, ["https://portal.example/1", "https://portal.example/2", "https://portal.example/lot1"]);
  assert.deepEqual(info.documentsUrls, ["https://portal.example/docs", "https://portal.example/lot1/docs"]);
  assert.equal(info.lots.length, 1);
});
check("BEMZ domain_json: URLs je Los", () => {
  const info = extractSubmissionInfoFromBemzDomain({
    lots: [
      {
        id: "LOT-0001",
        submissionTerms: { submissionUrl: "https://portal.example/a" },
        procurementDocuments: [{ url: "https://portal.example/a/docs" }],
      },
      {
        id: "LOT-0002",
        submissionTerms: { submissionUrl: "https://portal.example/b" },
        procurementDocuments: [{ url: "https://portal.example/b/docs" }],
      },
    ],
  }, "https://portal.example/fallback");
  assert.equal(info.lots.length, 2);
  assert.deepEqual(info.lots.map((lot) => lot.lotId), ["LOT-0001", "LOT-0002"]);
  assert.ok(info.submissionUrls.includes("https://portal.example/fallback"));
});
check("CPV-Extraktion aus structured + metadata", () => {
  assert.deepEqual(
    extractCpvCodes(
      { procurement: { cpv_codes: ["72000000", "72200000-1"] } },
      { cpv_codes: ["48000000", "kein-code"] },
    ),
    ["72000000", "72200000", "48000000"],
  );
});
check("Sicherer Speicherpfad", () => {
  assert.equal(resolveSafeDocumentPath("/data/store", "tenders/1/a.pdf"), "/data/store/tenders/1/a.pdf");
  assert.equal(resolveSafeDocumentPath("/data/store", "../etc/passwd"), null);
  assert.equal(resolveSafeDocumentPath("/data/store", "/etc/passwd"), null);
  assert.equal(resolveSafeDocumentPath("/data/store", "a\\b.pdf"), null);
});

console.log(`\n${passed} API-v1 Pure-Checks bestanden.`);
