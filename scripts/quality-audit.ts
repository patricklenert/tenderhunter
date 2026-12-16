import "dotenv/config";
import { closeDatabase } from "@/lib/db";
import {
  collectQualityAuditMetrics,
  evaluateQualityAudit,
  formatQualityAuditReport,
  sendQualityAuditNotification,
} from "@/lib/quality-audit";

async function main(): Promise<void> {
  const args = new Set(process.argv.slice(2));
  const json = args.has("--json");
  const notify = args.has("--notify");

  const metrics = await collectQualityAuditMetrics();
  const findings = evaluateQualityAudit(metrics);
  let notified = false;
  if (notify && findings.length > 0) {
    notified = await sendQualityAuditNotification(metrics.generatedAt, findings);
    if (!notified) {
      console.warn("[quality-audit] Benachrichtigung nicht gesendet (kein Empfänger konfiguriert oder Mailfehler).");
    }
  }

  if (json) {
    console.log(JSON.stringify({ generatedAt: metrics.generatedAt.toISOString(), findings, notified }, null, 2));
  } else {
    console.log(formatQualityAuditReport(metrics.generatedAt, findings));
  }
}

main()
  .catch((error) => {
    console.error("[quality-audit] Audit fehlgeschlagen:", error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeDatabase();
  });
