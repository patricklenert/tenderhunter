/** Temp: run one pipeline job standalone for wedge diagnosis. Usage: node --import tsx scripts/tmp-wedge-repro.ts <jobId> */
import { processJobById } from "@/lib/pipeline";
import { closeDatabase } from "@/lib/db";

const main = async (): Promise<void> => {
  const jobId = Number(process.argv[2]);
  console.log(`[repro] start job ${jobId}`);
  const result = await processJobById(jobId);
  console.log(`[repro] job ${jobId} done: ${JSON.stringify(result).slice(0, 400)}`);
  await closeDatabase();
};

void main().catch((error) => {
  console.error(`[repro] job failed:`, error);
  process.exit(1);
});
