// Minimal Node ESM resolver for maintenance scripts that import app modules
// outside Next.js/Vitest (which provide the @/ and open-sse/ aliases).
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export async function resolve(specifier, context, nextResolve) {
  if (specifier.startsWith("open-sse/")) {
    return nextResolve(pathToFileURL(path.join(ROOT, specifier)).href, context);
  }
  if (specifier.startsWith("@/")) {
    return nextResolve(pathToFileURL(path.join(ROOT, "src", specifier.slice(2))).href, context);
  }
  return nextResolve(specifier, context);
}
