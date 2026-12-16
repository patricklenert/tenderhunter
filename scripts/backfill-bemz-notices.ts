/**
 * Backfill: BEMZ-Tagesexporte (oeffentlichevergabe.de) importieren und Details anreichern.
 *
 * Standard ist ein Dry-Run ohne Netzwerk- und DB-Zugriff; --apply importiert die
 * Tagesexporte der letzten N Tage (Europe/Berlin, max. bis 2022-12-01) und reichert
 * danach bis zu 500 fehlende Detail-Datensaetze an (300 ms Abstand, sequenziell).
 *
 * Ausfuehren im Container (DB nur im Compose-Netz erreichbar):
 *   docker exec -w /app tenderhunter-worker node_modules/.bin/tsx scripts/backfill-bemz-notices.ts --days 7
 *   docker exec -w /app tenderhunter-worker node_modules/.bin/tsx scripts/backfill-bemz-notices.ts --days 7 --apply
 */
import { closeDatabase } from "@/lib/db";
import {
  BEMZ_EARLIEST_PUB_DAY,
  addBemzDays,
  berlinDateString,
  hydrateBemzNoticeDetails,
  importBemzDayExport,
} from "@/lib/bemz-notices";

const BEMZ_BACKFILL_HYDRATE_LIMIT = 500;

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const daysIndex = args.indexOf("--days");
const daysArg = daysIndex >= 0 ? Number.parseInt(args[daysIndex + 1] ?? "", 10) : 7;

const buildTargetDays = (count: number): string[] => {
  const yesterday = addBemzDays(berlinDateString(), -1);
  const days: string[] = [];
  for (let offset = count - 1; offset >= 0; offset -= 1) {
    const day = addBemzDays(yesterday, -offset);
    if (day >= BEMZ_EARLIEST_PUB_DAY) days.push(day);
  }
  return days;
};

const run = async (): Promise<void> => {
  if (!Number.isInteger(daysArg) || daysArg <= 0 || daysArg > 1500) {
    throw new Error("--days muss zwischen 1 und 1500 liegen");
  }
  const targetDays = buildTargetDays(daysArg);
  if (!apply) {
    console.log(`[bemz-backfill] Dry-Run (${targetDays.length} Tage): ${targetDays.join(", ")}`);
    console.log("[bemz-backfill] Mit --apply werden diese Tagesexporte importiert und bis zu 500 Details angereichert.");
    return;
  }

  let importedDays = 0;
  let notices = 0;
  let skippedNonCompetition = 0;
  let unavailableDays = 0;
  let failedDays = 0;
  for (const day of targetDays) {
    try {
      const result = await importBemzDayExport(day);
      if (!result.available) {
        unavailableDays += 1;
        console.warn(`[bemz-backfill] ${day} nicht verfuegbar: ${result.reason}`);
        continue;
      }
      importedDays += 1;
      notices += result.notices;
      skippedNonCompetition += result.skippedNonCompetition;
      console.log(`[bemz-backfill] ${day}: ${result.notices} Bekanntmachungen importiert (${result.skippedNonCompetition} uebersprungen).`);
    } catch (error) {
      failedDays += 1;
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[bemz-backfill] ${day} fehlgeschlagen: ${message}`);
    }
  }

  const hydration = await hydrateBemzNoticeDetails({ limit: BEMZ_BACKFILL_HYDRATE_LIMIT });
  console.log(
    `[bemz-backfill] Fertig: ${importedDays}/${targetDays.length} Tage, ${notices} Bekanntmachungen (${skippedNonCompetition} uebersprungen), ${unavailableDays} nicht verfuegbar, ${failedDays} Fehler. `
    + `Details: ${hydration.hydrated}/${hydration.attempted} angereichert, ${hydration.failed} Fehler, ${hydration.remaining} offen.`,
  );
  if (failedDays > 0) process.exitCode = 1;
};

run()
  .then(async () => {
    await closeDatabase().catch(() => {});
    process.exit(process.exitCode ?? 0);
  })
  .catch(async (error) => {
    console.error("[bemz-backfill] fatal:", error);
    await closeDatabase().catch(() => {});
    process.exit(1);
  });
