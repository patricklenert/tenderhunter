import { and, eq, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { tenders } from "@/lib/schema";

// SEO: /auftraggeber/[slug] resolves a slug against all qualified client
// names. That GROUP BY scans the catalog (~1.7 s CPU) and Googlebot hitting
// thousands of profiles saturated Postgres (2026-12-30). Cache the list in
// process for an hour like the sitemap; the client expression index keeps
// per-client count/list queries fast.
const CLIENT_CACHE_TTL_MS = 60 * 60 * 1_000;

let clientsCache: {
  clients: string[];
  builtAt: number;
  promise: Promise<string[]> | null;
} = { clients: [], builtAt: 0, promise: null };

async function loadDistinctQualifiedClients(): Promise<string[]> {
  const rows = await db
    .select({
      client: sql<string>`(${tenders.metadataJson}::jsonb->>'client')`.as("client"),
    })
    .from(tenders)
    .where(
      and(
        eq(tenders.qualityStatus, "qualified"),
        sql`(${tenders.metadataJson}::jsonb->>'client') IS NOT NULL`,
      ),
    )
    .groupBy(sql`(${tenders.metadataJson}::jsonb->>'client')`);

  return rows.map((row) => row.client);
}

export function getDistinctQualifiedClients(): Promise<string[]> {
  if (
    clientsCache.clients.length > 0 &&
    Date.now() - clientsCache.builtAt < CLIENT_CACHE_TTL_MS
  ) {
    return Promise.resolve(clientsCache.clients);
  }
  if (!clientsCache.promise) {
    clientsCache.promise = loadDistinctQualifiedClients()
      .then((clients) => {
        clientsCache = { clients, builtAt: Date.now(), promise: null };
        return clients;
      })
      .catch((error) => {
        clientsCache.promise = null;
        throw error;
      });
  }
  return clientsCache.promise;
}
