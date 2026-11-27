// Resolve the app's path aliases (@/…, open-sse/…) for plain `node` test runs.
import { pathToFileURL } from "node:url";
import path from "node:path";
import fs from "node:fs";

const PROJECT_ROOT = path.resolve(process.env.NINEROUTER_ROOT || process.cwd());

function candidateUrls(target) {
  const cands = [target, `${target}.js`, `${target}.mjs`, path.join(target, "index.js")];
  return cands.filter((c) => {
    try { return fs.statSync(c).isFile(); } catch { return false; }
  });
}

export async function resolve(specifier, context, nextResolve) {
  try {
    let target = null;
    if (specifier.startsWith("@/")) {
      target = path.join(PROJECT_ROOT, "src", specifier.slice(2));
    } else if (specifier === "open-sse" || specifier.startsWith("open-sse/")) {
      target = path.join(PROJECT_ROOT, specifier);
    }
    if (target) {
      const hit = candidateUrls(target)[0] || `${target}.js`;
      return nextResolve(pathToFileURL(hit).href, context);
    }
  } catch {
    // fall through to default resolution
  }
  return nextResolve(specifier, context);
}
