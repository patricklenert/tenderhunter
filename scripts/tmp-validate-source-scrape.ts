/**
 * One-shot validation: run the public scraper for one source with the new
 * deadline + pause logic and print the source-run outcome. Uses the live DB.
 * Usage: node --import tsx scripts/tmp-validate-source-scrape.ts [sourceKey]
 */
import { runScrapePublicTenders } from "@/lib/pipeline";
import { closeDatabase } from "@/lib/db";

const main = async (): Promise<void> => {
  const source = process.argv[2] ?? "net-hessen";
  const result = await runScrapePublicTenders({ source });
  console.log(JSON.stringify(result, null, 2));
  await closeDatabase();
};

void main().catch((error) => {
  console.error(error);
  process.exit(1);
});
