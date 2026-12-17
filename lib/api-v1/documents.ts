import path from "node:path";

/** Resolve only relative storage paths below the configured object store. */
export function resolveSafeDocumentPath(root: string, storagePath: string): string | null {
  if (!root || !storagePath || storagePath.includes("\0") || storagePath.includes("\\")
    || storagePath.split("/").includes("..") || path.isAbsolute(storagePath)) {
    return null;
  }
  const resolvedRoot = path.resolve(root);
  const resolvedPath = path.resolve(resolvedRoot, storagePath);
  const relative = path.relative(resolvedRoot, resolvedPath);
  if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return null;
  }
  return resolvedPath;
}
