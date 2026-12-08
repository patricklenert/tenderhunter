import { normalizePublicDisplayCandidate } from "../lib/public-content-quality";
import { parseItAusschreibungDetail, EVERGABE_DE_UA, readPublicResponseText } from "../lib/public-tender-scraper";

const urls = [
  "https://www.it-ausschreibung.de/ausschreibung/145470/wandel-von-dmsarchiv-zu-ecm",
  "https://www.it-ausschreibung.de/ausschreibung/145483/web-content-management-system-web-cms",
  "https://www.it-ausschreibung.de/ausschreibung/145482/unterstuetzung-bei-der-entwicklung-und-etablierung-von-cybersicherheitsstandards-los-b",
];

const run = async (): Promise<void> => {
  for (const url of urls) {
    const resp = await fetch(url, { headers: { "User-Agent": EVERGABE_DE_UA, "Accept": "text/html" } });
    const html = await readPublicResponseText(resp);
    const d = parseItAusschreibungDetail(html);
    const norm = normalizePublicDisplayCandidate(d.description);
    console.log(url.split("/").at(-1), "descLen:", d.description.length, "-> norm:", (norm ?? "").length);
  }
  process.exit(0);
};
void run();
