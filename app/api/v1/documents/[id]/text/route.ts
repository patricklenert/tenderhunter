import { json, errorResponse } from "@/lib/http";
import { authenticateAgentRequest } from "@/lib/api-v1/auth";
import { loadTenderDocumentText } from "@/lib/tender-dossier-loader";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface Params {
  params: Promise<{ id: string }>;
}

export async function GET(request: Request, { params }: Params): Promise<Response> {
  const authError = authenticateAgentRequest(request);
  if (authError) return authError;

  try {
    const documentId = Number((await params).id);
    if (!Number.isSafeInteger(documentId) || documentId <= 0) {
      return json({ error: "Ungueltige documentId" }, { status: 400 });
    }
    const searchParams = new URL(request.url).searchParams;
    const pageRaw = searchParams.get("page");
    let page: number | null = null;
    if (pageRaw !== null) {
      const parsed = Number(pageRaw);
      if (!Number.isSafeInteger(parsed) || parsed < 1) {
        return json({ error: "Ungueltige page" }, { status: 400 });
      }
      page = parsed;
    }
    const offsetRaw = searchParams.get("offset");
    const offset = offsetRaw === null ? 0 : Number(offsetRaw);
    if (!Number.isSafeInteger(offset) || offset < 0) {
      return json({ error: "Ungueltiger offset" }, { status: 400 });
    }
    const limitRaw = searchParams.get("limit");
    const limit = limitRaw === null ? 12_000 : Number(limitRaw);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 12_000) {
      return json({ error: "limit muss zwischen 1 und 12000 liegen" }, { status: 400 });
    }

    const document = await loadTenderDocumentText(documentId, { page, offset, limit });
    if (!document) return json({ error: "Dokument nicht gefunden" }, { status: 404 });
    return json({ document });
  } catch (error) {
    return errorResponse(error);
  }
}
