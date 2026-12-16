import assert from "node:assert/strict";
import {
  clientsMatch,
  extractDedupeIdentityKeys,
  findCrossSourceDuplicates,
  matchesCrossSourceDuplicate,
  normalizeDedupeTitle,
  type CrossSourceDedupeCandidate,
} from "../lib/tender-dedupe";
import { isCriticalJobType, JOB_PRIORITIES } from "../lib/queue";
import { JOB_DEDUPE_TENDERS } from "../lib/types";

const makeCandidate = (
  overrides: Partial<CrossSourceDedupeCandidate> & { id: number },
): CrossSourceDedupeCandidate => ({
  sourceKey: "ted",
  externalId: null,
  title: "IT-Dienstleistungen für das IT-Architekturmanagement",
  client: "Beschaffungsamt des BMI",
  deadlineAt: new Date("2027-01-25T10:30:00Z"),
  cpvCodes: ["72000000", "22899610"],
  identityKeys: [],
  readinessStatus: "ready",
  parsedDocumentCount: 1,
  rawTextLength: 20000,
  createdAt: new Date("2026-12-16T04:00:00Z"),
  ...overrides,
});

const baseCreated = new Date("2026-12-16T05:00:00Z");

// 7-copy example: 3x evergabe-online, 1x bund-rss, 3x ted.
const tedClient = "Bundesrepublik Deutschland, vertreten durch das Bundesministerium des Innern, vertreten durch das Beschaffungsamt des BMI";
const evergabeLot1Ids = extractDedupeIdentityKeys({
  sourceKey: "evergabe-online",
  externalId: "914418",
  referenceNumber: "ZIB 14.04 - 9929/26/VV : 1",
  rawText: "Kennung des Verfahrens : 164ad686-2ea3-4766-9db6-3ef25ce71ade",
});
const evergabeLot3Ids = extractDedupeIdentityKeys({
  sourceKey: "evergabe-online",
  externalId: "914430",
  referenceNumber: "ZIB 14.04 - 9929/26/VV : 3",
  rawText: "Kennung des Verfahrens : 30a91334-0600-4c5f-9b03-341431a8226a",
});
const evergabeLot2Ids = extractDedupeIdentityKeys({
  sourceKey: "evergabe-online",
  externalId: "914426",
  referenceNumber: "ZIB 14.04 - 9929/26/VV : 2",
  rawText: "Kennung des Verfahrens : dec72e69-2f56-4eb8-8a8f-971d1cb348ea",
});
const tedLot1Ids = extractDedupeIdentityKeys({
  sourceKey: "ted",
  externalId: "873860-2026",
  rawText: "Kennung des Verfahrens : 164ad686-2ea3-4766-9db6-3ef25ce71ade\nInterne Kennung : ZIB 14.04 - 9929/26/VV : 1 Verfahrensart : Offenes Verfahren",
});
const tedLot2Ids = extractDedupeIdentityKeys({
  sourceKey: "ted",
  externalId: "872185-2026",
  rawText: "Kennung des Verfahrens : dec72e69-2f56-4eb8-8a8f-971d1cb348ea\nInterne Kennung : ZIB 14.04 - 9929/26/VV : 2 Verfahrensart : Offenes Verfahren",
});
const tedLot3Ids = extractDedupeIdentityKeys({
  sourceKey: "ted",
  externalId: "873944-2026",
  rawText: "Kennung des Verfahrens : 30a91334-0600-4c5f-9b03-341431a8226a\nInterne Kennung : ZIB 14.04 - 9929/26/VV : 3 Verfahrensart : Offenes Verfahren",
});
assert.ok(evergabeLot1Ids.includes("verfahren:164ad686-2ea3-4766-9db6-3ef25ce71ade"));
assert.ok(evergabeLot1Ids.includes("referenz:zib1404992926vv1"));
assert.ok(tedLot1Ids.includes("referenz:zib1404992926vv1"));
assert.ok(tedLot1Ids.includes("ted:873860-2026"));
assert.ok(evergabeLot2Ids.includes("verfahren:dec72e69-2f56-4eb8-8a8f-971d1cb348ea"));
assert.deepEqual(
  extractDedupeIdentityKeys({ sourceKey: "ted", rawText: "Interne Kennung : LOT-0001 Verfahrensart : Offenes Verfahren" }),
  [],
  "generic LOT-0001 placeholders are not a deterministic identity",
);

const exampleCandidates: CrossSourceDedupeCandidate[] = [
  makeCandidate({
    id: 70373, sourceKey: "evergabe-online", externalId: "914418", client: "Beschaffungsamt des BMI",
    deadlineAt: new Date("2027-01-25T10:30:00Z"), cpvCodes: ["72000000", "22899610"], identityKeys: evergabeLot1Ids,
    rawTextLength: 20797, createdAt: new Date("2026-12-16T03:53:41Z"),
  }),
  makeCandidate({
    id: 70408, sourceKey: "evergabe-online", externalId: "914430", client: "Beschaffungsamt des BMI",
    deadlineAt: new Date("2027-01-25T10:30:00Z"), cpvCodes: ["72000000", "22899610"], identityKeys: evergabeLot3Ids,
    rawTextLength: 23045, createdAt: new Date("2026-12-16T03:58:36Z"),
  }),
  makeCandidate({
    id: 70451, sourceKey: "evergabe-online", externalId: "914426", client: "Beschaffungsamt des BMI",
    deadlineAt: new Date("2027-01-25T10:30:00Z"), cpvCodes: ["72000000", "22899610"], identityKeys: evergabeLot2Ids,
    rawTextLength: 20581, createdAt: new Date("2026-12-16T04:04:59Z"),
  }),
  makeCandidate({
    id: 70479, sourceKey: "bund-rss", externalId: "https://service.bund.de/tender/31240", client: "Beschaffungsamt des BMI",
    deadlineAt: new Date("2027-01-25T22:59:59Z"), cpvCodes: [], identityKeys: [],
    rawTextLength: 259, createdAt: new Date("2026-12-16T04:11:09Z"),
  }),
  makeCandidate({
    id: 70943, sourceKey: "ted", externalId: "872185-2026", client: tedClient,
    deadlineAt: new Date("2027-01-25T10:30:00Z"), cpvCodes: ["72000000", "22899610"], identityKeys: tedLot2Ids,
    rawTextLength: 22907, createdAt: new Date("2026-12-16T04:53:07Z"),
  }),
  makeCandidate({
    id: 71386, sourceKey: "ted", externalId: "873860-2026", client: tedClient,
    deadlineAt: new Date("2027-01-25T10:30:00Z"), cpvCodes: ["72000000", "22899610"], identityKeys: tedLot1Ids,
    rawTextLength: 23026, createdAt: new Date("2026-12-16T05:28:27Z"),
  }),
  makeCandidate({
    id: 71409, sourceKey: "ted", externalId: "873944-2026", client: tedClient,
    deadlineAt: new Date("2027-01-25T10:30:00Z"), cpvCodes: ["72000000", "22899610"], identityKeys: tedLot3Ids,
    rawTextLength: 25299, createdAt: new Date("2026-12-16T05:30:08Z"),
  }),
];
const exampleGroups = findCrossSourceDuplicates(exampleCandidates);
assert.equal(exampleGroups.length, 3, "the 7-copy example splits into 3 lot groups; identity-less bund-rss stays separate");
assert.deepEqual(
  exampleGroups.map((group) => [group.canonicalId, group.duplicateIds]),
  [
    [70943, [70451]],
    [71386, [70373]],
    [71409, [70408]],
  ],
  "each lot merges its evergabe-online and ted copy; longest raw_text wins within a lot",
);
assert.ok(exampleGroups[0].evidence.reasons.includes("gleicher Titel"));
assert.ok(exampleGroups[0].evidence.reasons.includes("gleicher Auftraggeber"));
assert.ok(exampleGroups[0].evidence.reasons.some((reason) => reason.includes("2027-01-25")));
assert.ok(exampleGroups[0].evidence.reasons.some((reason) => reason.includes("72000000")));
assert.ok(exampleGroups[0].evidence.identityKeys.includes("verfahren:dec72e69-2f56-4eb8-8a8f-971d1cb348ea"));

// Conflicting procedure identities veto the match even with same buyer, deadline and CPV.
const conflictingIdentities = findCrossSourceDuplicates([
  makeCandidate({ id: 51, client: "Stadt Musterstadt", identityKeys: ["verfahren:11111111-2222-3333-4444-555555555555"], rawTextLength: 1000 }),
  makeCandidate({ id: 52, client: "Stadt Musterstadt", identityKeys: ["verfahren:aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"], rawTextLength: 2000 }),
]);
assert.equal(conflictingIdentities.length, 0, "different non-empty procedure identities never merge");

// A keyless copy merging with one identity cluster still joins that cluster.
const keylessJoinsSingleCluster = findCrossSourceDuplicates([
  makeCandidate({ id: 53, client: "Stadt Musterstadt", identityKeys: ["verfahren:11111111-2222-3333-4444-555555555555"], rawTextLength: 1000 }),
  makeCandidate({ id: 54, client: "Stadt Musterstadt", identityKeys: ["verfahren:11111111-2222-3333-4444-555555555555"], rawTextLength: 2000 }),
  makeCandidate({ id: 55, client: "Stadt Musterstadt", identityKeys: [], rawTextLength: 500 }),
]);
assert.equal(keylessJoinsSingleCluster.length, 1);
assert.equal(keylessJoinsSingleCluster[0].canonicalId, 54);
assert.deepEqual(keylessJoinsSingleCluster[0].duplicateIds, [53, 55]);

// Same generic title with different buyers must not merge.
const genericTitle = "Ausführung von Bauleistungen";
const differentBuyers = findCrossSourceDuplicates([
  makeCandidate({ id: 1, title: genericTitle, client: "Stadt Norden", cpvCodes: ["45211100"], deadlineAt: new Date("2027-01-10T10:00:00Z"), createdAt: baseCreated }),
  makeCandidate({ id: 2, title: genericTitle, client: "Stadt Süden", cpvCodes: ["45220000"], deadlineAt: new Date("2027-01-12T10:00:00Z"), createdAt: baseCreated }),
]);
assert.equal(differentBuyers.length, 0, "same generic title with different buyers and no shared second key does not merge");

const differentBuyersDisjointCpv = findCrossSourceDuplicates([
  makeCandidate({ id: 1, title: genericTitle, client: "Stadt Norden", cpvCodes: ["45211100"], deadlineAt: new Date("2027-01-10T10:00:00Z"), createdAt: baseCreated }),
  makeCandidate({ id: 2, title: genericTitle, client: "Stadt Süden", cpvCodes: ["90910000"], deadlineAt: new Date("2027-01-10T10:00:00Z"), createdAt: baseCreated }),
]);
assert.equal(differentBuyersDisjointCpv.length, 0, "disjoint CPV codes do not merge different buyers even with the same deadline date");

const differentBuyersSharedCpvOtherDeadline = findCrossSourceDuplicates([
  makeCandidate({ id: 1, title: genericTitle, client: "Stadt Norden", cpvCodes: ["45211100"], deadlineAt: new Date("2027-01-10T10:00:00Z"), createdAt: baseCreated }),
  makeCandidate({ id: 2, title: genericTitle, client: "Stadt Süden", cpvCodes: ["45211100"], deadlineAt: new Date("2027-01-12T10:00:00Z"), createdAt: baseCreated }),
]);
assert.equal(differentBuyersSharedCpvOtherDeadline.length, 0, "rule (b) needs the same deadline date; shared CPV alone does not merge different buyers");

const deadlineAndCpvRule = findCrossSourceDuplicates([
  makeCandidate({ id: 11, title: "Rohbauarbeiten Neubau Schule Musterstadt", client: "Stadt Norden", cpvCodes: ["45211100"], deadlineAt: new Date("2027-01-10T10:00:00Z"), createdAt: baseCreated }),
  makeCandidate({ id: 12, title: "Rohbauarbeiten Neubau Schule Musterstadt", client: "Stadt Süden", cpvCodes: ["45211100-6"], deadlineAt: new Date("2027-01-10T22:59:59Z"), createdAt: baseCreated }),
]);
assert.equal(deadlineAndCpvRule.length, 1, "rule (b): same deadline date and overlapping CPV merge different buyers");
assert.equal(deadlineAndCpvRule[0].canonicalId, 11);
assert.deepEqual(deadlineAndCpvRule[0].duplicateIds, [12]);

// Same title + same buyer but deadlines weeks apart (no CPV overlap) must not merge.
const deadlinesApart = findCrossSourceDuplicates([
  makeCandidate({ id: 21, title: "Wartung von Aufzugsanlagen in Musterstadt", client: "Stadt Musterstadt", cpvCodes: [], deadlineAt: new Date("2027-01-10T10:00:00Z"), createdAt: baseCreated }),
  makeCandidate({ id: 22, title: "Wartung von Aufzugsanlagen in Musterstadt", client: "Stadt Musterstadt", cpvCodes: [], deadlineAt: new Date("2027-02-10T10:00:00Z"), createdAt: baseCreated }),
]);
assert.equal(deadlinesApart.length, 0, "same buyer without matching deadline or CPV does not merge");

// Created more than 14 days apart must not merge.
const createdApart = findCrossSourceDuplicates([
  makeCandidate({ id: 23, title: "Wartung von Aufzugsanlagen in Musterstadt", client: "Stadt Musterstadt", cpvCodes: ["50750000"], deadlineAt: new Date("2027-01-10T10:00:00Z"), createdAt: new Date("2026-12-01T10:00:00Z") }),
  makeCandidate({ id: 24, title: "Wartung von Aufzugsanlagen in Musterstadt", client: "Stadt Musterstadt", cpvCodes: ["50750000"], deadlineAt: new Date("2027-01-10T10:00:00Z"), createdAt: new Date("2026-12-20T10:00:00Z") }),
]);
assert.equal(createdApart.length, 0, "base window is ±14 days on created_at");

// Short titles never merge.
const shortTitle = findCrossSourceDuplicates([
  makeCandidate({ id: 31, title: "Rohbauarbeiten!", client: "Stadt Musterstadt", cpvCodes: ["45211100"], deadlineAt: new Date("2027-01-10T10:00:00Z"), createdAt: baseCreated, identityKeys: ["verfahren:11111111-2222-3333-4444-555555555555"] }),
  makeCandidate({ id: 32, title: "Rohbauarbeiten", client: "Stadt Musterstadt", cpvCodes: ["45211100"], deadlineAt: new Date("2027-01-10T10:00:00Z"), createdAt: baseCreated, identityKeys: ["verfahren:11111111-2222-3333-4444-555555555555"] }),
]);
assert.equal(shortTitle.length, 0, "normalised title shorter than 20 chars is ignored");
assert.ok(normalizeDedupeTitle("Rohbauarbeiten!").length < 20);

// Deterministic identity rule (c): same title and shared identity, even with different buyers/deadline.
const identityRule = findCrossSourceDuplicates([
  makeCandidate({ id: 41, title: "Beratungsleistungen zur Einführung eines Dokumentenmanagementsystems", client: "Stadt Norden", cpvCodes: [], deadlineAt: new Date("2027-01-10T10:00:00Z"), createdAt: baseCreated, identityKeys: ["verfahren:aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"] }),
  makeCandidate({ id: 42, title: "Beratungsleistungen zur Einführung eines Dokumentenmanagementsystems", client: "Landkreis Süden", cpvCodes: [], deadlineAt: new Date("2027-03-01T10:00:00Z"), createdAt: baseCreated, identityKeys: ["verfahren:aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"] }),
]);
assert.equal(identityRule.length, 1, "rule (c): shared deterministic identity merges regardless of buyer/deadline");
assert.deepEqual(identityRule[0].duplicateIds, [42]);

// Canonical choice: ready > partial, then parsed documents, then raw_text length, then lowest id.
const canonicalCandidates = findCrossSourceDuplicates([
  makeCandidate({ id: 10, readinessStatus: "ready", parsedDocumentCount: 3, rawTextLength: 1000, createdAt: new Date("2026-12-16T01:00:00Z") }),
  makeCandidate({ id: 20, readinessStatus: "partial", parsedDocumentCount: 5, rawTextLength: 5000, createdAt: new Date("2026-12-16T02:00:00Z") }),
  makeCandidate({ id: 30, readinessStatus: "ready", parsedDocumentCount: 3, rawTextLength: 1200, createdAt: new Date("2026-12-16T03:00:00Z") }),
  makeCandidate({ id: 5, readinessStatus: "ready", parsedDocumentCount: 3, rawTextLength: 1000, createdAt: new Date("2026-12-16T04:00:00Z") }),
]);
assert.equal(canonicalCandidates.length, 1);
assert.equal(canonicalCandidates[0].canonicalId, 30, "ready beats partial; then docs; then raw_text length");
assert.deepEqual(canonicalCandidates[0].duplicateIds, [5, 10, 20]);

const lowestIdTie = findCrossSourceDuplicates([
  makeCandidate({ id: 9 }),
  makeCandidate({ id: 4 }),
]);
assert.equal(lowestIdTie[0].canonicalId, 4, "lowest id breaks full ties");

// Buyer normalisation tolerates contained legal names but not partial word matches.
assert.equal(clientsMatch("Beschaffungsamt des BMI", tedClient), true);
assert.equal(clientsMatch("Stadt Berlin", "Stadt Berlin Mitte"), true);
assert.equal(clientsMatch("Stadt Berlin", "Landeshauptstadt Berlin"), false);
assert.equal(clientsMatch("Stadt A", "Stadt A Mitte"), false, "very short buyer names are not matched by containment");

assert.equal(JOB_DEDUPE_TENDERS, "dedupe_tenders");
assert.equal(isCriticalJobType(JOB_DEDUPE_TENDERS), false, "dedupe_tenders runs in the background lane");
assert.equal(typeof JOB_PRIORITIES[JOB_DEDUPE_TENDERS], "number");

// Pairwise guard used by BEMZ promotion matches the grouping rules.
const pairLeft = makeCandidate({ id: 61, identityKeys: ["ted:869795-2026", "verfahren:91707b9a-339e-4493-9891-094dd4b3d800"] });
const pairRight = makeCandidate({ id: 62, identityKeys: [] });
assert.equal(matchesCrossSourceDuplicate(pairLeft, pairRight), true, "same normalized title + buyer + deadline + CPV matches");
assert.equal(matchesCrossSourceDuplicate(pairLeft, makeCandidate({ id: 63, title: "Anderer Titel der Ausschreibung" })), false);
assert.equal(matchesCrossSourceDuplicate(pairLeft, makeCandidate({ id: 64, createdAt: new Date("2026-12-31T04:00:00Z") })), false, "±14 days window applies");

console.log("test-cross-source-dedupe: OK");
