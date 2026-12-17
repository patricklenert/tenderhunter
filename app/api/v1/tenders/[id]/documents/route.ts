import { json, errorResponse } from "@/lib/http";
import { authenticateAgentRequest } from "@/lib/api-v1/auth";
import { listApiTenderDocuments } from "@/lib/api-v1/tenders";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface Params {
  params: Promise<{ id: string }>;
}

export async function GET(request: Request, { params }: Params): Promise<Response> {
  const authError = authenticateAgentRequest(request);
  if (authError) return authError;

  try {
    const id = Number((await params).id);
    if (!Number.isSafeInteger(id) || id <= 0) {
      return json({ error: "Ungueltige tenderId" }, { status: 400 });
    }
    const result = await listApiTenderDocuments(id);
    if (!result) return json({ error: "Ausschreibung nicht gefunden" }, { status: 404 });
    return json(result);
  } catch (error) {
    return errorResponse(error);
  }
}
