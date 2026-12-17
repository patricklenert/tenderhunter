import { json, errorResponse } from "@/lib/http";
import { authenticateAgentRequest } from "@/lib/api-v1/auth";
import { listApiTenders, parseTenderListQuery } from "@/lib/api-v1/tenders";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  const authError = authenticateAgentRequest(request);
  if (authError) return authError;

  try {
    const url = new URL(request.url);
    const query = parseTenderListQuery(url.searchParams);
    const result = await listApiTenders(query);
    return json(result);
  } catch (error) {
    return errorResponse(error);
  }
}
