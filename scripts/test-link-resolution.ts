import assert from "node:assert/strict";
import { resolveDocumentHref } from "../lib/resource-url";

const inputUrl = "https://www.vmp-rheinland.de/VMPSatellite/public/company/projectForwarding.do?pid=96187";
const finalUrl = "https://www.vmp-rheinland.de/VMPSatellite/public/company/project/CXVHYYRYT1YGF3QB/de/overview;jsessionid=abc.default?0";

// Relative document link after a redirect resolves against the final page URL,
// not against the requested projectForwarding.do URL.
assert.equal(
  resolveDocumentHref("./announcements/3032390/doc.pdf", inputUrl, finalUrl),
  "https://www.vmp-rheinland.de/VMPSatellite/public/company/project/CXVHYYRYT1YGF3QB/de/announcements/3032390/doc.pdf",
);
assert.equal(
  resolveDocumentHref("../documents/list.pdf", inputUrl, finalUrl),
  "https://www.vmp-rheinland.de/VMPSatellite/public/company/project/CXVHYYRYT1YGF3QB/documents/list.pdf",
);
// Without a redirect the requested URL is the base.
assert.equal(
  resolveDocumentHref("./announcements/1/a.pdf", inputUrl),
  "https://www.vmp-rheinland.de/VMPSatellite/public/company/announcements/1/a.pdf",
);
assert.equal(
  resolveDocumentHref("./a.pdf", inputUrl, ""),
  "https://www.vmp-rheinland.de/VMPSatellite/public/company/a.pdf",
);
// Absolute and protocol-relative hrefs keep their target.
assert.equal(resolveDocumentHref("https://example.org/doc.pdf", inputUrl, finalUrl), "https://example.org/doc.pdf");
assert.equal(resolveDocumentHref("//cdn.example.org/doc.pdf", inputUrl, finalUrl), "https://cdn.example.org/doc.pdf");
// Non-http(s) and malformed hrefs are ignored.
for (const junk of ["javascript:void(0)", "mailto:a@b.c", "tel:+49", "http://", "https://[invalid", "#"]) {
  assert.equal(resolveDocumentHref(junk, inputUrl, finalUrl), null, `junk href must be ignored: ${junk}`);
}

console.log("Link resolution tests passed.");
