import { timingSafeEqual } from "node:crypto";

export const AGENT_API_KEY_ENV = "TENDERHUNTER_AGENT_API_KEY";

function secretsMatch(actual: string, expected: string): boolean {
  const actualBytes = Buffer.from(actual);
  const expectedBytes = Buffer.from(expected);
  return actualBytes.length === expectedBytes.length
    && timingSafeEqual(actualBytes, expectedBytes);
}

/**
 * Service auth for the read-only /api/v1 Agent API. The key is configured only
 * via env and never logged. Missing configuration fails closed (503).
 */
export function authenticateAgentRequest(request: Request): Response | null {
  const apiKey = process.env[AGENT_API_KEY_ENV]?.trim() ?? "";
  if (!apiKey) {
    return Response.json(
      { error: "Agent-API ist nicht konfiguriert." },
      { status: 503, headers: { "cache-control": "no-store" } },
    );
  }

  const authorization = request.headers.get("authorization") ?? "";
  const [scheme, token] = authorization.split(" ", 2);
  const bearerToken = scheme?.toLowerCase() === "bearer" ? token : undefined;
  const headerKey = request.headers.get("x-api-key")?.trim() || undefined;

  if (bearerToken && secretsMatch(bearerToken, apiKey)) return null;
  if (headerKey && secretsMatch(headerKey, apiKey)) return null;

  return Response.json(
    { error: "Ungueltiger oder fehlender API-Key." },
    { status: 401, headers: { "cache-control": "no-store", "WWW-Authenticate": "Bearer" } },
  );
}
