import assert from "node:assert/strict";
import {
  buildTenderStageJobKey,
  buildFetchDocumentsJobKey,
  buildResourceFingerprint,
  hasResourceSnapshotChanged,
  classifyResourceCandidate,
  decideDocumentPersistence,
  isFetchableResourceCandidate,
  isPermanentResourceFailure,
  mergeMetadata,
  mergeParsedTenderText,
  extractParsedDocumentSections,
  stripParsedDocumentSections,
  mergeResourceCandidates,
  removeParsedDocumentSections,
  shouldIncludeParsedDocumentText,
  shouldUseRenderedResourceDiscovery,
  findHtmlResponseDocument,
  getAccessLimitedCacheResult,
  isMissingStoredDocumentError,
  isStoredDocumentFileMissing,
  isTerminalCacheDetailFailure,
  resolveEffectiveRawText,
  hasTenderLlmRelevanceChanged,
  shouldRecoverFailedPipelineStage,
  shouldRetryLowConfidenceStructure,
  isTenderDocumentRefreshDue,
  shouldSkipUsDocumentProcessing,
  mergeUsTenderMetadata,
  pipelineVersionPayload,
  isCurrentPipelineVersion,
  isPipelineJobCompatibleWithVersion,
  type ResourceCandidateRecord,
} from "../lib/pipeline";
import { ColdStorageError } from "../lib/object-store-cold";
import { buildSafeRequestHeaders, isDocumentTooLargeError } from "../lib/storage";
import { readResponseBodyBounded } from "../lib/firecrawl";
import { decodeTextBuffer } from "../lib/text-normalization";
import { deduplicateDocumentRows, documentIdentityKey, isHtmlContentType, isHtmlDocumentResource } from "../lib/document-identity";
import { isEvergabePortalPageUrl, isGenericPortalNavigationResource } from "../lib/resource-url";
import { deduplicateParsedDocuments } from "../lib/document-aggregation";
import { shouldRefineDocumentRole } from "../lib/document-classifier";

assert.equal(resolveEffectiveRawText(undefined), undefined, "omitted rawText must not update the existing snapshot");
assert.equal(resolveEffectiveRawText(null), null, "explicit null rawText must clear the snapshot");
assert.equal(resolveEffectiveRawText(""), null, "an explicit empty rawText snapshot must clear the snapshot");
assert.equal(resolveEffectiveRawText("  \n  "), null, "whitespace-only rawText must clear the snapshot");
assert.equal(resolveEffectiveRawText("public snapshot"), "public snapshot", "non-empty rawText must be retained");
assert.equal(hasTenderLlmRelevanceChanged(false, true), true, "a changed relevance decision must invalidate derived analysis");
assert.equal(hasTenderLlmRelevanceChanged(true, false), true, "relevance can change in either direction");
assert.equal(hasTenderLlmRelevanceChanged(false, false), false, "an unchanged relevance decision must not reprocess");
assert.equal(hasTenderLlmRelevanceChanged(false, undefined), false, "an omitted relevance decision must leave the snapshot untouched");
assert.equal(
  shouldRefineDocumentRole({ role: "other", roleSource: "aggregator_summary", confidence: 0 }),
  false,
  "secondary aggregator summaries must not be reclassified as official document roles",
);
assert.equal(
  shouldRefineDocumentRole({ role: "other", roleSource: "content", confidence: 0 }),
  true,
  "ordinary documents with a weak role should still be refined from content",
);
assert.deepEqual(
  pipelineVersionPayload({ pipeline_version: 7, tender_id: 42 }),
  { pipeline_version: 7 },
  "downstream stages carry the generation they actually processed",
);
assert.deepEqual(pipelineVersionPayload({ pipeline_version: 0 }), {}, "invalid generations are not propagated");
assert.equal(isCurrentPipelineVersion({ pipeline_version: "7" }, 7), true, "numeric generation strings compare correctly");
assert.equal(isCurrentPipelineVersion({ pipeline_version: 6 }, 7), false, "stale generations are rejected");
assert.equal(isCurrentPipelineVersion({ pipeline_version: 7 }, null), false, "deleted tenders are never current");
assert.equal(isCurrentPipelineVersion({}, null), false, "legacy jobs for deleted tenders are never current");
assert.equal(isPipelineJobCompatibleWithVersion({ pipeline_version: 7 }, 7), true, "current fetch jobs may be reused");
assert.equal(isPipelineJobCompatibleWithVersion({ pipeline_version: 6 }, 7), false, "stale pending fetch jobs must not suppress the current generation");
assert.equal(isPipelineJobCompatibleWithVersion({}, 7), true, "legacy unversioned fetch jobs read the current tender row");
assert.notEqual(
  buildTenderStageJobKey("parse_documents", 42, 6),
  buildTenderStageJobKey("parse_documents", 42, 7),
  "analysis stages from different tender versions must not share an active job key",
);
assert.equal(
  hasResourceSnapshotChanged(
    "https://example.test/tender/1",
    { pdf_urls: ["https://example.test/old.pdf"], description: "alt" },
    "https://example.test/tender/1",
    { pdf_urls: ["https://example.test/new.pdf"], description: "neu" },
  ),
  true,
  "changed resource links invalidate previously parsed attachment content",
);
assert.equal(
  hasResourceSnapshotChanged(
    "https://example.test/tender/1",
    { pdf_urls: ["https://example.test/current.pdf"], description: "alt" },
    "https://example.test/tender/1",
    { pdf_urls: ["https://example.test/current.pdf"], description: "neu" },
  ),
  false,
  "description-only changes preserve reusable documents",
);

const recoveryNow = Date.parse("2026-10-05T12:00:00.000Z");
assert.equal(
  shouldRecoverFailedPipelineStage({ status: "failed", finishedAt: new Date(recoveryNow - 30 * 60 * 1000) }, recoveryNow),
  false,
  "failed stages stay parked during the recovery cooldown",
);
assert.equal(
  shouldRecoverFailedPipelineStage({ status: "failed", finishedAt: new Date(recoveryNow - 60 * 60 * 1000) }, recoveryNow),
  true,
  "failed stages become recoverable when the cooldown expires",
);
assert.equal(
  shouldRecoverFailedPipelineStage({ status: "pending", finishedAt: null }, recoveryNow),
  false,
  "a pending stage is not a recovery candidate",
);
const withOpenRouterKey = async <T>(run: () => Promise<T>): Promise<T> => {
  const previous = process.env.OPENROUTER_API_KEY;
  process.env.OPENROUTER_API_KEY = "test-key";
  try {
    return await run();
  } finally {
    if (previous === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = previous;
  }
};

const withoutLLMKeys = async <T>(run: () => Promise<T>): Promise<T> => {
  const previousOpenRouter = process.env.OPENROUTER_API_KEY;
  const previousZai = process.env.ZAI_API_KEY;
  delete process.env.OPENROUTER_API_KEY;
  delete process.env.ZAI_API_KEY;
  try {
    return await run();
  } finally {
    if (previousOpenRouter === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = previousOpenRouter;
    if (previousZai === undefined) delete process.env.ZAI_API_KEY;
    else process.env.ZAI_API_KEY = previousZai;
  }
};

const main = async (): Promise<void> => {
  await withoutLLMKeys(async () => {
    assert.equal(
      shouldRetryLowConfidenceStructure({
        qualityStatus: "qualified",
        rawText: "Tender description and scope",
        finishedAt: new Date(recoveryNow - 2 * 60 * 60 * 1_000),
        confidence: 0.14,
      }, recoveryNow),
      false,
      "without a configured LLM, deterministic low-confidence structures are never retried (would loop forever)",
    );
  });

  await withOpenRouterKey(async () => {
    assert.equal(
      shouldRetryLowConfidenceStructure({
        qualityStatus: "qualified",
        rawText: "Tender description and scope",
        finishedAt: new Date(recoveryNow - 2 * 60 * 60 * 1_000),
        confidence: 0.14,
      }, recoveryNow),
      true,
      "low-confidence tenders with usable text remain eligible after cooldown",
    );
    assert.equal(
      shouldRetryLowConfidenceStructure({
        qualityStatus: "candidate",
        rawText: "Tender description and scope",
        finishedAt: new Date(recoveryNow - 2 * 60 * 60 * 1_000),
        confidence: 0.35,
      }, recoveryNow),
      false,
      "structures at the confidence threshold are not low-confidence retries",
    );
    assert.equal(
      shouldRetryLowConfidenceStructure({
        qualityStatus: "candidate",
        rawText: "Tender description and scope",
        finishedAt: new Date(recoveryNow - 30 * 60 * 1_000),
        confidence: 0.2,
      }, recoveryNow),
      false,
      "low-confidence structures remain in cooldown until an hour has elapsed",
    );
  });

  assert.equal(
    shouldRetryLowConfidenceStructure({
      qualityStatus: "rejected",
      rawText: null,
      finishedAt: new Date(recoveryNow - 2 * 60 * 60 * 1_000),
      confidence: 0.14,
    }, recoveryNow),
    false,
    "rejected tenders without listing text must not get low-confidence structure retries",
  );
  assert.equal(
    shouldRetryLowConfidenceStructure({
      qualityStatus: "qualified",
      rawText: "  \n ",
      finishedAt: new Date(recoveryNow - 2 * 60 * 60 * 1_000),
      confidence: 0.14,
    }, recoveryNow),
    false,
    "structure recovery requires non-empty tender text",
  );
};

assert.equal(
  isTerminalCacheDetailFailure("Detailseite vorübergehend nicht verfügbar (login_required)"),
  false,
  "retryBlockedDetail's future-deadline throw is transient even though it embeds a terminal reason",
);
assert.equal(isTerminalCacheDetailFailure("Detailseite abgelaufen oder entfernt (login_required)"), true);
assert.equal(isTerminalCacheDetailFailure("Portal returned navigation_page without tender details"), true);
assert.equal(isTerminalCacheDetailFailure("temporary network timeout"), false);
assert.equal(isEvergabePortalPageUrl("https://www.evergabe-online.de/tenderdetails.html?id=914486"), true);
assert.equal(isEvergabePortalPageUrl("https://www.evergabe-online.de/tenderdocuments.html?id=913727"), true);
assert.equal(isEvergabePortalPageUrl("https://www.evergabe-online.de/Bekanntmachung.pdf?id=782682"), false);
assert.equal(isEvergabePortalPageUrl("https://www.dtvp.de/Satellite/notice/CX/documents"), false);
assert.equal(isEvergabePortalPageUrl("keine url"), false);
assert.equal(
  isGenericPortalNavigationResource({ url: "https://oeffentlichevergabe.de/ui/site.webmanifest?v=1.1", resourceType: "page" }),
  true,
  "portal asset chrome (webmanifest) must not become a resource",
);
assert.equal(
  isGenericPortalNavigationResource({ url: "https://www.dtvp.de/Satellite/notice/CX/documents", resourceType: "document" }),
  false,
  "document-typed candidates stay fetchable",
);
assert.equal(isStoredDocumentFileMissing(process.execPath), false, "an existing file must not be refetched");
assert.equal(isStoredDocumentFileMissing(process.cwd()), true, "a directory is not a stored document file");
assert.equal(
  isStoredDocumentFileMissing(`${process.execPath}.missing-${process.pid}`),
  true,
  "missing local objects must be routed back through download",
);
assert.equal(isMissingStoredDocumentError({ code: "NotFound" }), true);
assert.equal(isMissingStoredDocumentError({ code: "NoSuchKey" }), true);
assert.equal(
  isMissingStoredDocumentError(new ColdStorageError("Hydration abgeschlossen, Datei fehlt weiterhin: tenders/1/doc.pdf")),
  true,
);
assert.equal(isMissingStoredDocumentError(new ColdStorageError("Hydration abgebrochen: Lock-Timeout")), false);
assert.equal(isMissingStoredDocumentError(new ColdStorageError("SHA256 des Archivs stimmt nicht überein")), false);
assert.equal(isMissingStoredDocumentError({ code: "ECONNRESET", statusCode: 503 }), false);
assert.equal(isTenderDocumentRefreshDue(null, recoveryNow, 72 * 60 * 60 * 1_000), true, "a tender with no completed fetch needs document discovery");
assert.equal(
  isTenderDocumentRefreshDue(new Date(recoveryNow - 71 * 60 * 60 * 1_000), recoveryNow, 72 * 60 * 60 * 1_000),
  false,
  "recently fetched documents must not be refreshed early",
);
assert.equal(
  isTenderDocumentRefreshDue(new Date(recoveryNow - 72 * 60 * 60 * 1_000), recoveryNow, 72 * 60 * 60 * 1_000),
  true,
  "completed document fetches become eligible at the configured refresh interval",
);

const usAttachmentUrl = "https://example.test/opportunity/files/bid.pdf";
const usAnalysisMetadata = {
  attachments: [{ name: "Bid package", url: usAttachmentUrl, status: "parsed", document_id: 9 }],
  attachment_analysis: [{ url: usAttachmentUrl, status: "parsed", document_id: 9 }],
  attachment_analysis_at: "2026-10-01T12:00:00.000Z",
  discovered_at: "2026-09-01T12:00:00.000Z",
};
const refreshedUsMetadata = mergeUsTenderMetadata(usAnalysisMetadata, {
  attachments: [{ name: "Bid package", url: usAttachmentUrl }],
  discovered_at: "2026-10-05T12:00:00.000Z",
});
assert.equal(
  refreshedUsMetadata.discovered_at,
  usAnalysisMetadata.discovered_at,
  "US tender rediscovery must preserve the first-seen timestamp",
);
assert.deepEqual(
  refreshedUsMetadata.attachments,
  [{ name: "Bid package", url: usAttachmentUrl, status: "parsed", document_id: 9 }],
  "rediscovery must not discard document status for unchanged attachments",
);
assert.deepEqual(
  refreshedUsMetadata.attachment_analysis,
  usAnalysisMetadata.attachment_analysis,
  "rediscovery must preserve analysis metadata until the attachment set changes",
);
assert.equal(refreshedUsMetadata.attachment_analysis_at, usAnalysisMetadata.attachment_analysis_at);
const changedUsMetadata = mergeUsTenderMetadata(usAnalysisMetadata, {
  attachments: [{ name: "Updated bid package", url: "https://example.test/opportunity/files/new-bid.pdf" }],
  discovered_at: "2026-10-05T12:00:00.000Z",
});
assert.equal(
  changedUsMetadata.discovered_at,
  usAnalysisMetadata.discovered_at,
  "attachment changes must not rewrite the first-seen timestamp",
);
assert.equal(
  Object.prototype.hasOwnProperty.call(changedUsMetadata, "attachment_analysis"),
  false,
  "a changed attachment set must invalidate stale analysis metadata",
);
const freshUsDocument = {
  downloadStatus: "downloaded",
  parseStatus: "parsed",
  updatedAt: new Date(),
};
assert.equal(shouldSkipUsDocumentProcessing(freshUsDocument), true, "freshly parsed US documents should be reused");
assert.equal(
  shouldSkipUsDocumentProcessing({ ...freshUsDocument, parseStatus: "failed" }),
  false,
  "downloaded US documents with parser errors must be retried instead of treated as complete",
);
assert.equal(
  shouldSkipUsDocumentProcessing({ ...freshUsDocument, downloadStatus: "failed" }),
  false,
  "failed US downloads must remain retryable",
);

const combinedCandidate: ResourceCandidateRecord = {
  url: "https://example.test/download?id=42",
  canonicalUrl: "https://example.test/download?id=42",
  label: "Bekanntmachung und Leistungsbeschreibung",
  filename: null,
  resourceType: "download",
  roleHints: ["bekanntmachung", "leistungsbeschreibung"],
  sourcePageUrl: "https://example.test/tender/42",
  discoveryMethod: "dom",
  method: "GET",
  contentType: null,
  contentDisposition: null,
};

const canonicalMarkdown = "- **Auftraggeber:** Stadt Mainz";
const firstDiscoveredAt = "2026-09-01T12:00:00.000Z";
assert.deepEqual(
  mergeMetadata(
    { discovered_at: firstDiscoveredAt },
    { discovered_at: "2026-10-05T12:00:00.000Z" },
  ),
  { discovered_at: firstDiscoveredAt },
  "rediscovery must preserve the original timestamp instead of invalidating tender analysis",
);
assert.equal(
  mergeMetadata({ descriptionMarkdown: canonicalMarkdown }, { descriptionMarkdown: "## Ungeprüft" })?.descriptionMarkdown,
  canonicalMarkdown,
  "invalid incoming markdown must preserve canonical markdown",
);
assert.equal(
  mergeMetadata({ descriptionMarkdown: canonicalMarkdown }, { description_markdown: "- Rohtext" })?.descriptionMarkdown,
  canonicalMarkdown,
  "invalid incoming legacy markdown must preserve canonical markdown",
);
assert.equal(
  mergeMetadata({ description: "## Bekanntmachung" }, { description: "" })?.description,
  undefined,
  "invalid persisted descriptions must not survive a metadata merge",
);
assert.equal(
  mergeMetadata({ description: "Gute Leistungsbeschreibung" }, { description: "## Bekanntmachung" })?.description,
  "Gute Leistungsbeschreibung",
  "invalid incoming descriptions must not replace a valid persisted description",
);
const longTitleEcho = "Sanierung und Modernisierung des denkmalgeschützten Schulgebäudes einschließlich neuer Fenster, Dachabdichtung, Fassadenarbeiten und energetischer Verbesserungen im gesamten Gebäudekomplex der Stadt Mainz";
const validTitleEchoFallback = "Die Schule erhält neue Fenster und eine energetische Modernisierung des Gebäudes.";
const titleEchoMerge = mergeMetadata(
  { description: longTitleEcho, summary: longTitleEcho },
  { description: validTitleEchoFallback },
  longTitleEcho,
);
assert.deepEqual(
  {
    description: titleEchoMerge?.description,
    summary: titleEchoMerge?.summary,
  },
  {
    description: validTitleEchoFallback,
    summary: validTitleEchoFallback,
  },
  "a long title echo must not win the richer-description merge over a valid incoming summary",
);
const richerDescription = "Der Auftrag umfasst die umfassende Planung und Ausführung von Straßenbauarbeiten im Stadtgebiet Mainz. Dazu gehören die Erneuerung der Fahrbahndecke, Anpassungen an Gehwegen und Entwässerungsanlagen sowie die Einrichtung einer sicheren Verkehrsführung während der Bauzeit. Die Leistungen sind abschnittsweise zu erbringen und mit den örtlichen Versorgungsträgern abzustimmen. Angebote müssen die vorgesehenen Bauabläufe, eingesetzten Materialien und die Einhaltung der geltenden technischen Regelwerke nachvollziehbar darstellen.";
const incomingDescriptionMarkdown = "- **Auftraggeber:** Stadt Wiesbaden";
const thinnerDescriptionInput = {
  description: "Straßenbauarbeiten in Mainz.",
  descriptionMarkdown: incomingDescriptionMarkdown,
};
const thinnerDescriptionMerge = mergeMetadata(
  { description: richerDescription, descriptionMarkdown: canonicalMarkdown },
  thinnerDescriptionInput,
);
assert.equal(
  thinnerDescriptionMerge?.description,
  richerDescription,
  "a materially thinner valid incoming description must not replace the richer stored description",
);
assert.equal(
  thinnerDescriptionMerge?.descriptionMarkdown,
  canonicalMarkdown,
  "a materially thinner description must keep the markdown from the retained text snapshot",
);
assert.deepEqual(
  mergeMetadata(thinnerDescriptionMerge, thinnerDescriptionInput),
  thinnerDescriptionMerge,
  "remerging a materially thinner description must be idempotent",
);
const invalidDescriptionInput = {
  description: "## Bekanntmachung",
  descriptionMarkdown: incomingDescriptionMarkdown,
};
const invalidDescriptionMerge = mergeMetadata(
  { description: richerDescription, descriptionMarkdown: canonicalMarkdown },
  invalidDescriptionInput,
);
assert.deepEqual(
  {
    description: invalidDescriptionMerge?.description,
    descriptionMarkdown: invalidDescriptionMerge?.descriptionMarkdown,
  },
  { description: richerDescription, descriptionMarkdown: canonicalMarkdown },
  "invalid incoming text must keep the existing text and its matching canonical markdown",
);
assert.deepEqual(
  mergeMetadata(invalidDescriptionMerge, invalidDescriptionInput),
  invalidDescriptionMerge,
  "remerging invalid incoming text must be idempotent",
);
const richerDescriptionInput = {
  description: richerDescription,
  descriptionMarkdown: incomingDescriptionMarkdown,
};
const richerDescriptionMerge = mergeMetadata(
  { description: "Straßenbauarbeiten in Mainz.", descriptionMarkdown: canonicalMarkdown },
  richerDescriptionInput,
);
assert.equal(
  richerDescriptionMerge?.description,
  richerDescription,
  "a richer valid incoming description must replace a thinner stored description",
);
assert.equal(
  richerDescriptionMerge?.descriptionMarkdown,
  incomingDescriptionMarkdown,
  "a winning incoming description must use its matching canonical markdown",
);
assert.deepEqual(
  mergeMetadata(richerDescriptionMerge, richerDescriptionInput),
  richerDescriptionMerge,
  "remerging a richer description and its markdown must be idempotent",
);
const existingDisplaySummary = "Bisherige Zusammenfassung: Erneuerung der Fahrbahn und Entwässerung im Stadtgebiet Mainz.";
const refreshedSummaryMerge = mergeMetadata(
  {
    summary: existingDisplaySummary,
    description: "Kurzer vorhandener Beschreibungstext.",
    descriptionMarkdown: canonicalMarkdown,
  },
  richerDescriptionInput,
);
assert.equal(refreshedSummaryMerge?.summary, richerDescription);
assert.equal(refreshedSummaryMerge?.description, richerDescription);
assert.equal(
  refreshedSummaryMerge?.descriptionMarkdown,
  incomingDescriptionMarkdown,
  "a fresh description that wins the merge must replace an omitted stale summary and its markdown",
);
assert.deepEqual(
  mergeMetadata(refreshedSummaryMerge, richerDescriptionInput),
  refreshedSummaryMerge,
  "refreshing an omitted summary from the winning description must be idempotent",
);
const retainedRichSummaryMerge = mergeMetadata(
  {
    summary: existingDisplaySummary,
    description: richerDescription,
    descriptionMarkdown: canonicalMarkdown,
  },
  { description: "Straßenbauarbeiten in Mainz." },
);
assert.equal(
  retainedRichSummaryMerge?.summary,
  existingDisplaySummary,
  "a thinner incoming description must not replace the retained richer display fallback",
);
assert.equal(retainedRichSummaryMerge?.description, richerDescription);
const unchangedPublicDescription = "Die Stadt Mainz erneuert die Beleuchtung einer Schule.";
const refreshedDescriptionMarkdown = "- **Auftraggeber:** Landeshauptstadt Mainz";
const unchangedDescriptionMerge = mergeMetadata(
  { description: unchangedPublicDescription, descriptionMarkdown: canonicalMarkdown },
  { description: unchangedPublicDescription, descriptionMarkdown: refreshedDescriptionMarkdown },
);
assert.equal(
  unchangedDescriptionMerge?.descriptionMarkdown,
  refreshedDescriptionMarkdown,
  "valid incoming markdown is preferred when the unchanged incoming description matches the public display",
);
const invalidMarkdownMerge = mergeMetadata(
  { description: unchangedPublicDescription, descriptionMarkdown: canonicalMarkdown },
  { description: unchangedPublicDescription, descriptionMarkdown: "## ungeprüft" },
);
assert.equal(
  invalidMarkdownMerge?.descriptionMarkdown,
  canonicalMarkdown,
  "invalid incoming markdown must preserve matching existing markdown when text is unchanged",
);
assert.equal(
  mergeMetadata(
    { description: richerDescription, descriptionMarkdown: canonicalMarkdown },
    { source: "updated", descriptionMarkdown: incomingDescriptionMarkdown },
  )?.descriptionMarkdown,
  incomingDescriptionMarkdown,
  "canonical markdown updates without text changes retain their existing accepted behavior",
);

const normalizedDisplayMetadata = mergeMetadata(
  { location: "##", city: "55116 Mainz", client: "Anmelden erforderlich, um Zugriff zu erhalten" },
  { location: "##", client: "Meta-Navigation" },
  "Sanierung der Grundschule Mainz",
);
assert.equal(normalizedDisplayMetadata?.location, "55116 Mainz");
assert.equal(normalizedDisplayMetadata?.client, undefined, "invalid stored and incoming client labels are cleared");
assert.equal(
  mergeMetadata(
    { location: "55116 Mainz", client: "Stadt Mainz" },
    { location: "##", client: "Anmelden erforderlich, um Zugriff zu erhalten" },
    "Sanierung der Grundschule Mainz",
  )?.location,
  "55116 Mainz",
  "invalid incoming location and client values must not replace valid persisted values",
);
assert.equal(
  mergeMetadata(
    {},
    { location: "##", city: "55116 Mainz", buyer: "Stadt Mainz" },
    "Sanierung der Grundschule Mainz",
  )?.location,
  "55116 Mainz",
  "a valid metadata alias must be selected after an invalid first display candidate",
);

assert.equal(isFetchableResourceCandidate(combinedCandidate), true, "extensionless download resources are fetchable");
assert.equal(isPermanentResourceFailure("Dokument konnte nicht geladen werden: 401"), true, "authentication-required resources are not retried forever");
assert.equal(isPermanentResourceFailure("Zugriffsblockierte Seite statt Dokument (participation_required)"), true, "participation-required resources are permanent without user access");
assert.equal(isDocumentTooLargeError(new Error("Dokument zu groß: 52436778 Bytes (Limit: 52428800)")), true, "oversized documents are recognized before browser fallback");
assert.equal(isDocumentTooLargeError(new Error("Dokument zu gross: 52436778 Bytes (Limit: 52428800)")), true, "legacy oversized error spelling is recognized");
assert.equal(isPermanentResourceFailure("Dokument zu groß: 52436778 Bytes (Limit: 52428800)"), true, "oversized resources are skipped instead of retried forever");
assert.equal(isPermanentResourceFailure("Timeout beim Abruf"), false, "transient resource failures remain retryable");
assert.equal(shouldUseRenderedResourceDiscovery([combinedCandidate]), false, "a known download does not need browser discovery");
assert.equal(shouldUseRenderedResourceDiscovery([{ ...combinedCandidate, resourceType: "page", url: "https://example.test/tender/42" }]), true, "page-only resources retain browser fallback");
assert.equal(isFetchableResourceCandidate({
  ...combinedCandidate,
  url: "https://example.test/projectForwarding.do?pid=42",
  canonicalUrl: "https://example.test/projectForwarding.do?pid=42",
  resourceType: "document",
  contentType: null,
}), false, "portal action endpoints are not treated as documents");
assert.equal(isFetchableResourceCandidate({
  ...combinedCandidate,
  url: "https://example.test/download.do?id=42",
  canonicalUrl: "https://example.test/download.do?id=42",
  resourceType: "document",
  contentType: "application/pdf",
}), true, "a portal action returning a PDF remains fetchable");
const classification = classifyResourceCandidate(combinedCandidate);
assert.equal(classification.role, "leistungsbeschreibung");
assert.deepEqual(classification.roles.slice(0, 2), ["leistungsbeschreibung", "bekanntmachung"]);

const merged = mergeResourceCandidates(
  [combinedCandidate],
  [{
    ...combinedCandidate,
    resourceType: "document",
    label: "Unterlagen",
    roleHints: ["anlage"],
    contentType: "application/pdf",
  }],
);
assert.equal(merged.length, 1, "resources are deduplicated by canonical URL");
assert.equal(merged[0].resourceType, "download");
assert.deepEqual(merged[0].roleHints, ["bekanntmachung", "leistungsbeschreibung", "anlage"]);

assert.equal(decideDocumentPersistence(null, null, "sha-new"), "insert");
assert.equal(decideDocumentPersistence({ downloadStatus: "failed", sha256: "failed:url" }, null, "sha-new"), "update");
assert.equal(decideDocumentPersistence({ downloadStatus: "downloaded", sha256: "sha-new" }, null, "sha-new"), "skip");
assert.equal(decideDocumentPersistence(null, { downloadStatus: "downloaded" }, "sha-new"), "skip");

const metadataA = {
  pdf_urls: ["https://example.test/a.pdf"],
  resources: [{ url: "/download?id=42", label: "Leistungsbeschreibung", resourceType: "download" }],
};
const metadataB = {
  resources: [{ resourceType: "download", label: "Leistungsbeschreibung", url: "/download?id=42" }],
  pdf_urls: ["https://example.test/a.pdf"],
};
assert.equal(
  buildResourceFingerprint("https://example.test/tender/42", metadataA),
  buildResourceFingerprint("https://example.test/tender/42", metadataB),
  "resource fingerprints are stable across metadata ordering",
);
assert.notEqual(
  buildResourceFingerprint("https://example.test/tender/42", { ...metadataA, pdf_urls: [...metadataA.pdf_urls, "https://example.test/b.pdf"] }),
  buildResourceFingerprint("https://example.test/tender/42", metadataA),
  "a changed resource set gets a new fingerprint",
);
assert.notEqual(
  buildResourceFingerprint("https://example.test/tender/42", { pdf_urls: [], pdfUrls: ["https://example.test/b.pdf"] }),
  buildResourceFingerprint("https://example.test/tender/42", { pdf_urls: [] }),
  "a populated camelCase alias must not be hidden by an empty snake_case array",
);
assert.notEqual(
  buildFetchDocumentsJobKey(42, buildResourceFingerprint("https://example.test/tender/42", metadataA)),
  buildFetchDocumentsJobKey(42, buildResourceFingerprint("https://example.test/tender/42", { pdf_urls: ["https://example.test/b.pdf"] })),
);
assert.notEqual(
  buildFetchDocumentsJobKey(42, buildResourceFingerprint("https://example.test/tender/42", metadataA), 1),
  buildFetchDocumentsJobKey(42, buildResourceFingerprint("https://example.test/tender/42", metadataA), 2),
  "changed tender versions must start a new document pipeline",
);

const listingText = "Ausschreibung für Straßenbau";
const parsedSections = "[ROLLEN: leistungsbeschreibung] [ROLLE: leistungsbeschreibung] [DOKUMENT-ID: 7]\nUmfang: 500 Meter Straße\n\n[ROLLEN: anlage] [ROLLE: anlage] [DOKUMENT-ID: 8]\n";
const formBoilerplate = "VHB-Bund-Ausgabe 2019 Eigenerklärung zur Eignung und rechtsverbindliche Unterschrift";
const populatedVhbNotice = "[Seite 1] VHB-VOL NRW VOL 3a 01/2015 Vergabebekanntmachung Öffentliche Ausschreibung Bekanntmachung Aktenzeichen: Vergabe-Nr.: 1088_044-FL Bezeichnung des Verfahrens: Erneuerung der Fahrleitungsmaste an der Hafenstraße in Krefeld 1. Art der Vergabe 2. Bezeichnung der zur Angebotsabgabe auffordernden Stelle Bezeichnung SWK MOBIL GmbH Postanschrift Telefon-Nummer Telefax-Nummer E-Mail-Adresse Ablauf der Angebotsfrist 22.10.2026 13:00 Uhr";
const populatedVhbNoticeWithScope = "[Seite 1] 121 Bekanntmachung Öffentliche Ausschreibung VHB-Bund Vergabenummer R34/6-2026/08 a) Öffentlicher Auftraggeber Name Struktur-und Genehmigungsdirektion Süd Straße Industriestraße 70 Art der Leistung: Rodungsarbeiten Umfang ca. 3.000 m2 Ablauf der Angebotsfrist am 18.11.2099 um 14:00 Uhr";
const portalPointer = "[Seite 1] VMS © 2024 cosinex GmbH Die Bekanntmachung für dieses Vergabeverfahren finden Sie auf folgenden Vergabeplattformen: Ted - tenders electronical daily https://ted.europa.eu/TED/search/search.do Bekanntmachungsservice Öffentliche Vergabe https://www.oeffentlichevergabe.de/ui/de/advancedSearch";
if (shouldIncludeParsedDocumentText(formBoilerplate)) {
  throw new Error("PDF-Formularboilerplate wurde als Korpus-Dokument akzeptiert");
}
if (!shouldIncludeParsedDocumentText(populatedVhbNotice)) {
  throw new Error("Ausgefüllte VHB-Bekanntmachung wurde aus dem Analyse-Korpus ausgeschlossen");
}
if (!shouldIncludeParsedDocumentText(populatedVhbNoticeWithScope)) {
  throw new Error("Ausgefüllte VHB-Bekanntmachung mit Leistungsart wurde ausgeschlossen");
}
if (shouldIncludeParsedDocumentText(portalPointer)) {
  throw new Error("Reiner Portalhinweis wurde als Analyse-Dokument akzeptiert");
}
if (!shouldIncludeParsedDocumentText("Gültige Leistungsbeschreibung für Straßenbau in Mainz")) {
  throw new Error("Gültiger deutscher Dokumenttext wurde aus dem Korpus ausgeschlossen");
}
const partialText = mergeParsedTenderText(listingText, parsedSections);
assert.match(partialText, /Umfang: 500 Meter Straße/, "successful documents remain available on partial parses");
assert.equal(
  mergeParsedTenderText(partialText, parsedSections),
  partialText,
  "partial parse retries do not duplicate document sections",
);
assert.match(
  mergeParsedTenderText(partialText, parsedSections.replace("500 Meter", "900 Meter")),
  /900 Meter Straße/,
  "partial reparses replace stale text for the same document",
);
assert.doesNotMatch(
  mergeParsedTenderText(partialText, parsedSections.replace("500 Meter", "900 Meter")),
  /500 Meter Straße/,
  "partial reparses do not retain stale text for the same document",
);
assert.match(
  mergeParsedTenderText(listingText, parsedSections),
  /Ausschreibung für Straßenbau/,
  "complete parses keep the listing snapshot",
);
assert.match(
  mergeParsedTenderText(listingText, parsedSections),
  /Umfang: 500 Meter Straße/,
  "complete parses keep their document sections",
);
assert.equal(
  stripParsedDocumentSections(mergeParsedTenderText(listingText, parsedSections)),
  listingText,
  "a merged aggregate compares stable against a rediscovery that only supplies the listing snapshot",
);
assert.match(
  extractParsedDocumentSections(mergeParsedTenderText(listingText, parsedSections)),
  /DOKUMENT-ID: 7/,
  "the merged corpus keeps its document sections extractable",
);
assert.equal(
  mergeParsedTenderText(mergeParsedTenderText(listingText, parsedSections), parsedSections),
  mergeParsedTenderText(listingText, parsedSections),
  "repeated parses of the same documents do not change the corpus",
);
assert.equal(isHtmlContentType("text/html; charset=utf-8"), true);
assert.equal(isHtmlContentType("application/xhtml+xml"), true);
assert.equal(isHtmlContentType("application/pdf"), false);
assert.equal(isHtmlDocumentResource({ resourceType: "document", contentType: "text/html" }), true);
assert.equal(isHtmlDocumentResource({ resourceType: "page", contentType: "text/html" }), false);
assert.equal(
  removeParsedDocumentSections(
    `${listingText}\n\n[Dokument]\n${parsedSections}`,
    [7],
  ),
  `${listingText}\n\n[ROLLEN: anlage] [ROLLE: anlage] [DOKUMENT-ID: 8]`,
  "stale HTML document sections are removed without losing listing or valid documents",
);
const formSection = `[ROLLEN: formblatt] [ROLLE: formblatt] [DOKUMENT-ID: 9]\n${formBoilerplate}`;
const validSection = "[ROLLEN: leistungsbeschreibung] [ROLLE: leistungsbeschreibung] [DOKUMENT-ID: 10]\nLeistungsumfang: Straßenbau in Mainz";
const tenderRawText = `${listingText}\n\n[Dokument]\n${formSection}\n\n[Dokument]\n${validSection}`;
const corpusRawText = removeParsedDocumentSections(
  tenderRawText,
  [9],
);
assert.match(tenderRawText, /VHB-Bund-Ausgabe/);
assert.equal(
  removeParsedDocumentSections(corpusRawText, [9]),
  corpusRawText,
  "removing form sections remains idempotent",
);
const mergedTenderText = mergeParsedTenderText(corpusRawText, validSection);
assert.match(mergedTenderText, /Ausschreibung für Straßenbau/);
assert.match(mergedTenderText, /Leistungsumfang: Straßenbau in Mainz/);
assert.doesNotMatch(mergedTenderText, /VHB-Bund-Ausgabe/);

const safeHeaders = buildSafeRequestHeaders({
  headers: {
    Accept: "application/pdf",
    Authorization: "Bearer must-not-be-forwarded",
    Cookie: "session=must-not-be-forwarded",
  },
  referer: "https://example.test/tender/42",
  userAgent: "Mozilla/5.0 test",
});
assert.equal(safeHeaders.Accept, "application/pdf");
assert.equal(safeHeaders.Referer, "https://example.test/tender/42");
assert.equal(safeHeaders["User-Agent"], "Mozilla/5.0 test");
assert.equal(Object.keys(safeHeaders).some((key) => /authorization|cookie/i.test(key)), false);

const legacyHtml = Buffer.from(
  `<html><head>${" ".repeat(2_200)}<meta http-equiv="Content-Type" content="text/html; charset=ISO-8859-1"></head><body>Bedürfnisse Baugrundstück</body></html>`,
  "latin1",
);
assert.match(decodeTextBuffer(legacyHtml), /Bedürfnisse Baugrundstück/, "late ISO-8859-1 declarations are honored");

assert.equal(
  documentIdentityKey({ url: "https://example.test/eforms?-1.-form", filename: "eforms.html", resourceType: "page" }),
  "https://example.test/eforms",
  "page state query parameters do not create a second document identity",
);
const accessCache = getAccessLimitedCacheResult(
  {
    title: "Straßenbau in Mainz",
    metadataJson: { access_limited: true, summary: "## Bekanntmachung", description: "Öffentliche Ausschreibung für Straßenbau in Mainz." },
    rawText: "",
  },
  { blocked: true, reason: "participation_required", confidence: 1, signals: [] },
  { summary: "Dokumentierter Leistungsumfang", hardFacts: { buyer: "Stadt Mainz" }, decisionRelevant: { scope: ["Straßenbau"] } },
);
assert.equal(accessCache?.summary, "Dokumentierter Leistungsumfang");
assert.equal(accessCache?.description, "Dokumentierter Leistungsumfang");
assert.ok(typeof accessCache?.descriptionMarkdown === "string" && accessCache.descriptionMarkdown.length > 0);
const loginAccessCache = getAccessLimitedCacheResult(
  {
    title: "Straßenbau in Mainz",
    metadataJson: { summary: richerDescription },
    rawText: "",
  },
  { blocked: true, reason: "login_required", confidence: 1, signals: ["login_required"] },
);
assert.equal(loginAccessCache?.access_limited, true, "a login wall can retain a sufficiently detailed public listing description");
assert.equal(loginAccessCache?.summary, richerDescription);

const htmlResponseDocument = findHtmlResponseDocument(
  [{ id: 7, url: "https://example.test/eforms?-1.-form", contentType: "text/html", sha256: "x", downloadStatus: "downloaded", storagePath: "x", filename: "eforms.html", updatedAt: new Date() }],
  "https://example.test/eforms?different-state=true",
  "text/html",
);
assert.equal(htmlResponseDocument?.id, 7, "query-variant HTML rows share the canonical document identity");
assert.notEqual(
  documentIdentityKey({ url: "https://example.test/download?id=1", filename: "notice.pdf", resourceType: "document" }),
  documentIdentityKey({ url: "https://example.test/download?id=2", filename: "notice.pdf", resourceType: "document" }),
  "download query parameters remain part of document identity",
);

const deduplicated = deduplicateDocumentRows([
  { id: 2, url: "https://example.test/eforms?-1.-form", filename: "eforms.html", role: "anlage", roles: ["anlage"], downloadStatus: "downloaded", parseStatus: "parsed", extractedText: "text", pageCount: null, roleConfidence: 0.75, errorMessage: null },
  { id: 1, url: "https://example.test/eforms", filename: "eforms.html", role: "leistungsbeschreibung", roles: ["leistungsbeschreibung"], downloadStatus: "downloaded", parseStatus: "parsed", extractedText: "text", pageCount: null, roleConfidence: 0.75, errorMessage: null },
]);
assert.equal(deduplicated.length, 1, "page query variants collapse into one document row");
assert.deepEqual(deduplicated[0].roles, ["leistungsbeschreibung", "anlage"], "duplicate roles are retained");

const mergedParsedRoles = deduplicateParsedDocuments([
  { id: 4, role: "leistungsbeschreibung" as const, roles: ["leistungsbeschreibung" as const], text: "Identischer Dokumentinhalt" },
  { id: 5, role: "eignung" as const, roles: ["eignung" as const], text: "Identischer Dokumentinhalt" },
]);
assert.deepEqual(mergedParsedRoles[0]?.roles, ["leistungsbeschreibung", "eignung"], "duplicate parsed text must retain all document roles");

const verifyBoundedBrowserResourceBody = async (): Promise<void> => {
  const oversizedHeaderResponse = new Response(null, { headers: { "content-length": "6" } });
  await assert.rejects(readResponseBodyBounded(oversizedHeaderResponse, 5), /Dokument zu groß/);

  let chunksSent = 0;
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (chunksSent < 3) {
        controller.enqueue(new Uint8Array(3));
        chunksSent += 1;
      } else {
        controller.close();
      }
    },
    cancel() {
      cancelled = true;
    },
  });
  await assert.rejects(readResponseBodyBounded(new Response(body), 5), /Dokument zu groß/);
  assert.equal(cancelled, true, "unknown-length oversize bodies are cancelled at the configured limit");

  assert.deepEqual(
    await readResponseBodyBounded(new Response(Buffer.from("ok")), 2),
    Buffer.from("ok"),
    "responses at or below the limit remain readable",
  );
};

void main()
  .then(verifyBoundedBrowserResourceBody)
  .then(() => console.log("Document pipeline tests passed."))
  .catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
