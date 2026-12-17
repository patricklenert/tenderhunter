import assert from "node:assert/strict";

const baseUrl = (process.env.TENDERHUNTER_API_V1_BASE_URL ?? "http://127.0.0.1:3030").replace(/\/$/, "");
const apiKey = process.env.TENDERHUNTER_AGENT_API_KEY ?? "";
if (!apiKey) throw new Error("TENDERHUNTER_AGENT_API_KEY muss fuer den Vertragstest gesetzt sein.");

async function main(): Promise<void> {
  let passed = 0;
  const check = async (name: string, fn: () => Promise<void>) => {
    try {
      await fn();
      passed += 1;
      console.log(`  OK  ${name}`);
    } catch (error) {
      console.error(`FAIL  ${name}`);
      throw error;
    }
  };

  const get = (path: string, init: RequestInit = {}) =>
    fetch(`${baseUrl}${path}`, { ...init, headers: { authorization: `Bearer ${apiKey}`, ...(init.headers ?? {}) } });

  await check("ohne Key 401", async () => {
    const response = await fetch(`${baseUrl}/api/v1/tenders?limit=1`);
    assert.equal(response.status, 401);
  });

  await check("Liste: Auth, Limit, Cursor, Pflichtfelder", async () => {
    const response = await get("/api/v1/tenders?limit=2&qualityStatus=qualified&includeNoDeadline=true");
    assert.equal(response.status, 200);
    const body = await response.json() as {
      items: Array<Record<string, unknown>>;
      nextCursor: string | null;
      hasMore: boolean;
    };
    assert.ok(Array.isArray(body.items));
    assert.ok(body.items.length <= 2);
    assert.equal(typeof body.hasMore, "boolean");
    for (const item of body.items) {
      for (const field of ["id", "title", "client", "source", "sourceUrl", "qualityStatus", "updatedAt", "cpvCodes"]) {
        assert.ok(field in item, `Feld fehlt: ${field}`);
      }
    }
    if (body.items.length > 0 && body.nextCursor) {
      const next = await get(`/api/v1/tenders?limit=2&cursor=${encodeURIComponent(body.nextCursor)}`);
      assert.equal(next.status, 200);
      const nextBody = await next.json() as { items: Array<{ id: number }> };
      assert.notEqual(nextBody.items[0]?.id, body.items[0].id);
    }
  });

  await check("Filter: CPV, Quelle, updatedSince", async () => {
    for (const query of ["cpv=72&limit=3", "source=ted&limit=3", "updatedSince=2099-01-01T00:00:00.000Z&limit=3"]) {
      const response = await get(`/api/v1/tenders?${query}`);
      assert.equal(response.status, 200, query);
      const body = await response.json() as { items: unknown[] };
      assert.ok(Array.isArray(body.items));
    }
    const future = await get("/api/v1/tenders?updatedSince=2099-01-01T00:00:00.000Z&limit=3");
    const futureBody = await future.json() as { items: unknown[] };
    assert.equal(futureBody.items.length, 0);
  });

  let firstTenderId: number | null = null;
  await check("Dossier: tenderCheck, Kriterien, Submission, Dokumente", async () => {
    const list = await get("/api/v1/tenders?limit=5&qualityStatus=qualified&includeNoDeadline=false");
    const body = await list.json() as { items: Array<{ id: number }> };
    firstTenderId = body.items[0]?.id ?? null;
    if (!firstTenderId) {
      console.log("    (keine qualified Tender vorhanden - Dossier-Test uebersprungen)");
      return;
    }
    const response = await get(`/api/v1/tenders/${firstTenderId}`);
    assert.equal(response.status, 200);
    const dossier = await response.json() as Record<string, unknown>;
    for (const field of ["tender", "documents", "criteria", "tenderCheck", "submission", "updatedAt"]) {
      assert.ok(field in dossier, `Dossier-Feld fehlt: ${field}`);
    }
    const submission = dossier.submission as { submissionUrls: string[]; documentsUrls: string[]; lots: unknown[] };
    assert.ok(Array.isArray(submission.submissionUrls));
    assert.ok(Array.isArray(submission.documentsUrls));
    assert.ok(Array.isArray(submission.lots));
    const criteria = dossier.criteria as { findings: Array<{ quote?: string; source?: unknown }> };
    assert.ok(Array.isArray(criteria.findings));
  });

  let firstDocumentId: number | null = null;
  await check("Dokumentliste und Text-Endpunkt", async () => {
    if (!firstTenderId) return;
    const response = await get(`/api/v1/tenders/${firstTenderId}/documents`);
    assert.equal(response.status, 200);
    const body = await response.json() as { tenderId: number; items: Array<Record<string, unknown>> };
    assert.equal(body.tenderId, firstTenderId);
    assert.ok(Array.isArray(body.items));
    for (const item of body.items) {
      for (const field of ["id", "filename", "role", "parseStatus", "downloadStatus", "updatedAt", "sha256"]) {
        assert.ok(field in item, `Dokumentfeld fehlt: ${field}`);
      }
    }
    const withText = body.items.find((item) => item.hasText === true) as { id: number } | undefined;
    if (withText) {
      firstDocumentId = withText.id;
      const textResponse = await get(`/api/v1/documents/${withText.id}/text?limit=200`);
      assert.equal(textResponse.status, 200);
      const textBody = await textResponse.json() as { document: Record<string, unknown> };
      assert.equal(typeof textBody.document.text, "string");
      assert.equal(textBody.document.documentId, withText.id);
    }
  });

  await check("Datei-Endpunkt liefert Bytes mit SHA-256-Header", async () => {
    if (!firstTenderId) return;
    const docs = await (await get(`/api/v1/tenders/${firstTenderId}/documents`)).json() as {
      items: Array<{ id: number; sha256: string; downloadStatus: string; contentType: string | null }>;
    };
    const fileDoc = docs.items.find((item) => item.downloadStatus === "downloaded" && !String(item.contentType ?? "").includes("html"));
    if (!fileDoc) return;
    const response = await get(`/api/v1/documents/${fileDoc.id}/file`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-document-sha256"), fileDoc.sha256);
    const bytes = new Uint8Array(await response.arrayBuffer());
    assert.ok(bytes.length > 0);
  });

  await check("Schreibversuche sind nicht erlaubt (405)", async () => {
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      const response = await fetch(`${baseUrl}/api/v1/tenders`, {
        method,
        headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
        body: method === "DELETE" ? undefined : JSON.stringify({ title: "x" }),
      });
      assert.ok([404, 405].includes(response.status), `${method} lieferte ${response.status}`);
    }
  });

  await check("Ungueltige Filter liefern 400", async () => {
    assert.equal((await get("/api/v1/tenders?limit=999")).status, 400);
    assert.equal((await get("/api/v1/tenders?cpv=x")).status, 400);
    assert.equal((await get("/api/v1/tenders?cursor=kaputt")).status, 400);
  });

  console.log(`\n${passed} API-v1 HTTP-Vertragschecks bestanden.`);
  if (firstDocumentId === null) console.log("Hinweis: kein Dokument mit Text im Sample getestet.");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
