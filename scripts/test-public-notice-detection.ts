import {
  isPdfFormBoilerplate,
  isPopulatedTenderNotice,
} from "../lib/public-content-quality";
import { readFileSync } from "node:fs";

const failures: string[] = [];

const cases: Array<{ file: string; expectBoiler: boolean; expectPopulated: boolean }> = [
  // UVgO evergabe-online notice ("Defibrillatoren", Geschäftszeichen ZR3-…)
  { file: "/tmp/opencode/doc-109203.txt", expectBoiler: true, expectPopulated: true },
  // TED-Export thueringen ("2.1 Verfahren Titel : Werratal Kaserne …")
  { file: "/tmp/opencode/doc-109233.txt", expectBoiler: true, expectPopulated: true },
  // VHB-Bund bund-rss ("Öffentlicher Auftraggeber (Vergabestelle) Name Häfen und Güterverkehr Köln AG")
  { file: "/tmp/opencode/doc-57804.txt", expectBoiler: true, expectPopulated: true },
  // TED-Export with a >160-char "Verfahren Titel" value (Universitätsklinikum
  // des Saarlandes, Kennung des Verfahrens <uuid>): pre-fix the title window
  // was too small and the notice was discarded as boilerplate.
  { file: "/tmp/opencode/doc-ted-export-long-title.txt", expectBoiler: true, expectPopulated: true },
  // UVgO "Kurzinfo"/cosinex ex-post page (sachsen-anhalt, evergabe-nrw):
  // "Auftraggeber Bezeichnung <Amt> Postanschrift …", scope value >100 chars
  // before the first period.
  { file: "/tmp/opencode/doc-uvgo-kurzinfo.txt", expectBoiler: true, expectPopulated: true },
  // Cosinex CSX-24 ex-post award notice (evergabe-nrw, Kreis Mettmann) —
  // real tender content, no offer deadline, unlabeled reference.
  { file: "/tmp/opencode/doc-50248.txt", expectBoiler: true, expectPopulated: true },
  // Cosinex ex-post pages whose scope/client blocks run past 240 chars and
  // end at "Kontaktstelle" (nrw-vmp-rheinland 49510, nrw-brandenburg 50409).
  { file: "/tmp/opencode/doc-49510.txt", expectBoiler: true, expectPopulated: true },
  { file: "/tmp/opencode/doc-50409.txt", expectBoiler: true, expectPopulated: true },
  // VHB-Bund Begleitschreiben (bund-rss, DSO Berlin): identity via
  // "… der ausschreibenden Institution Rundfunk-Orchester und -Chöre … für".
  { file: "/tmp/opencode/doc-53511.txt", expectBoiler: true, expectPopulated: true },
  // sachsen-sib Eigenerklärung must stay excluded
  { file: "/tmp/opencode/doc-eigenerklaerung.txt", expectBoiler: true, expectPopulated: false },
];

for (const testCase of cases) {
  const text = readFileSync(testCase.file, "utf8");
  const boiler = isPdfFormBoilerplate(text);
  const populated = isPopulatedTenderNotice(text);
  const ok = boiler === testCase.expectBoiler && populated === testCase.expectPopulated;
  console.log(`${ok ? "PASS" : "FAIL"} ${testCase.file}: boiler=${boiler} populated=${populated}`);
  if (!ok) failures.push(testCase.file);
}

if (failures.length > 0) {
  console.error(`\n${failures.length} failing case(s)`);
  process.exit(1);
}
console.log("\nAll notice-detection cases passed.");
