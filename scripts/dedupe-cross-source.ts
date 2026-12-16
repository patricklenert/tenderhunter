import { closeDatabase } from "../lib/db";
import {
  applyTenderDuplicateGroup,
  findCrossSourceDuplicates,
  loadCrossSourceDedupeCandidates,
} from "../lib/tender-dedupe";

const applyChanges = process.argv.includes("--apply");

const main = async (): Promise<void> => {
  try {
    const candidates = await loadCrossSourceDedupeCandidates({ sinceDays: 30 });
    const groups = findCrossSourceDuplicates(candidates);
    const candidatesById = new Map(candidates.map((candidate) => [candidate.id, candidate]));
    const duplicateCount = groups.reduce((sum, group) => sum + group.duplicateIds.length, 0);

    console.log(`[dedupe-cross-source] Modus: ${applyChanges ? "APPLY" : "DRY-RUN"}`);
    console.log(
      `[dedupe-cross-source] Geprueft: ${candidates.length} Kandidaten (30 Tage), Gruppen: ${groups.length}, Duplikate: ${duplicateCount}`,
    );

    for (const group of groups) {
      const canonical = candidatesById.get(group.canonicalId);
      const duplicates = group.duplicateIds
        .map((id) => candidatesById.get(id))
        .filter((candidate): candidate is NonNullable<typeof candidate> => Boolean(candidate));
      console.log(
        `  #${group.canonicalId} (${canonical?.sourceKey ?? "?"}, ready=${canonical?.readinessStatus ?? "?"}, docs=${canonical?.parsedDocumentCount ?? 0}, raw=${canonical?.rawTextLength ?? 0}) bleibt; `
        + `Duplikate: ${duplicates.map((duplicate) => `#${duplicate.id} (${duplicate.sourceKey ?? "?"})`).join(", ")}`,
      );
      console.log(`    Titel: ${group.evidence.title}`);
      console.log(`    Belege: ${group.evidence.reasons.join("; ")}`);
    }

    if (!applyChanges) {
      if (groups.length > 0) {
        console.log("[dedupe-cross-source] Keine Daten geändert. Mit --apply erneut ausführen.");
      }
      return;
    }

    let appliedDuplicates = 0;
    for (const group of groups) {
      await applyTenderDuplicateGroup(group.canonicalId, group.duplicateIds, { keepExternalId: true });
      appliedDuplicates += group.duplicateIds.length;
    }
    console.log(`[dedupe-cross-source] ${groups.length} Gruppe(n) angewendet, ${appliedDuplicates} Duplikat(e) markiert.`);
  } finally {
    await closeDatabase();
  }
};

main().catch((error) => {
  console.error("[dedupe-cross-source] Fehler:", error);
  process.exitCode = 1;
});
