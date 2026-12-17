import fs from "node:fs";
import path from "node:path";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { documents } from "@/lib/schema";
import { settings } from "@/lib/config";
import { authenticateAgentRequest } from "@/lib/api-v1/auth";
import { resolveSafeDocumentPath } from "@/lib/api-v1/documents";
import { isHtmlContentType } from "@/lib/document-identity";
import { ColdStorageError, ensureLocalStored } from "@/lib/object-store-cold";
import { json } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_FILE_BYTES = 50 * 1024 * 1024;

interface Params {
  params: Promise<{ id: string }>;
}

const isPathInside = (root: string, candidate: string): boolean => {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
};

const safeFilename = (value: string | null, fallback: string): string => {
  const basename = path.basename((value || fallback).replace(/\\/g, "/"));
  const cleaned = basename.replace(/[\u0000-\u001f\u007f]/g, "").replace(/[^a-zA-Z0-9._ -]/g, "_").trim().slice(0, 180);
  return cleaned || "dokument";
};

export async function GET(request: Request, { params }: Params): Promise<Response> {
  const authError = authenticateAgentRequest(request);
  if (authError) return authError;

  const documentId = Number((await params).id);
  if (!Number.isSafeInteger(documentId) || documentId <= 0) {
    return json({ error: "Ungueltige documentId" }, { status: 400 });
  }

  const rows = await db
    .select({
      id: documents.id,
      filename: documents.filename,
      storagePath: documents.storagePath,
      contentType: documents.contentType,
      downloadStatus: documents.downloadStatus,
      sha256: documents.sha256,
    })
    .from(documents)
    .where(eq(documents.id, documentId))
    .limit(1);
  const document = rows[0];
  if (!document) return json({ error: "Dokument nicht gefunden" }, { status: 404 });
  if (document.downloadStatus !== "downloaded") {
    return json({ error: "Dokument ist nicht heruntergeladen" }, { status: 404 });
  }
  if (isHtmlContentType(document.contentType)) {
    return json({ error: "HTML-Seiten werden nicht als Datei ausgeliefert" }, { status: 415 });
  }

  const cacheRootRaw = process.env.COLD_HYDRATION_CACHE_PATH?.trim();
  const allowedRoots = cacheRootRaw && path.resolve(cacheRootRaw) !== settings.objectStorePath
    ? [settings.objectStorePath, path.resolve(cacheRootRaw)]
    : [settings.objectStorePath];
  const safePaths = allowedRoots
    .map((root) => resolveSafeDocumentPath(root, document.storagePath))
    .filter((candidate): candidate is string => candidate !== null);
  if (safePaths.length === 0) return json({ error: "Ungueltiger Speicherpfad" }, { status: 403 });

  let filePath: string;
  try {
    filePath = await ensureLocalStored(document.storagePath);
  } catch (error) {
    const cold = error instanceof ColdStorageError;
    console.error("[api-v1] Dokument konnte nicht bereitgestellt werden", {
      documentId,
      cold,
      message: error instanceof Error ? error.message : String(error),
    });
    return json({ error: cold ? "Cold Storage nicht erreichbar" : "Dokumentdatei fehlt" }, { status: cold ? 503 : 404 });
  }

  if (!safePaths.some((candidate) => path.resolve(candidate) === path.resolve(filePath))) {
    return json({ error: "Ungueltiger Speicherpfad" }, { status: 403 });
  }

  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(filePath);
  } catch {
    return json({ error: "Dokumentdatei fehlt" }, { status: 404 });
  }
  if (!stat.isFile()) return json({ error: "Dokumentdatei fehlt" }, { status: 404 });
  if (stat.size > MAX_FILE_BYTES) return json({ error: "Datei zu gross" }, { status: 413 });

  const allowedRealRoots = await Promise.all(
    allowedRoots.map((root) => fs.promises.realpath(root).catch(() => null)),
  );
  const fileRealPath = await fs.promises.realpath(filePath).catch(() => null);
  if (!fileRealPath || !allowedRealRoots.some((root) => root && isPathInside(root, fileRealPath))) {
    return json({ error: "Ungueltiger Speicherpfad" }, { status: 403 });
  }

  const body = await fs.promises.readFile(fileRealPath);
  const filename = safeFilename(document.filename, path.basename(filePath));
  const contentType = document.contentType?.split(";", 1)[0].trim() || "application/octet-stream";
  return new Response(body, {
    headers: {
      "Content-Type": contentType,
      "Content-Length": String(body.length),
      "Content-Disposition": `attachment; filename="${filename}"`,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, no-store",
      "X-Document-Sha256": document.sha256,
    },
  });
}
