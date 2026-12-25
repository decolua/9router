import { pathToFileURL } from "node:url";
import path from "node:path";
const ROOT = process.env.APP_ROOT || process.cwd();
const ALIASES = [["@/", "src/"], ["open-sse/", "open-sse/"]];
export async function resolve(specifier, context, nextResolve) {
  for (const [from, to] of ALIASES) {
    if (specifier.startsWith(from)) {
      const target = path.join(ROOT, to, specifier.slice(from.length));
      return nextResolve(pathToFileURL(target).href, context);
    }
  }
  return nextResolve(specifier, context);
}
