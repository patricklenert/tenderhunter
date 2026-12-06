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
