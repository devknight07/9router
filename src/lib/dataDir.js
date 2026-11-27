import fs from "node:fs";
import path from "path";
import os from "os";

const APP_NAME = "9router";

// Serverless platforms (Vercel) run on a read-only filesystem — only /tmp is
// writable there. Note: /tmp is per-instance and lost on redeploy, so on
// Vercel the JSON document is persisted through Vercel Blob instead (see
// src/lib/db/adapters/jsonStore.js). This directory is just for scratch files
// (model catalog cache, runtime downloads, backups).
function isServerless() {
  return !!process.env.VERCEL || !!process.env.NOW_REGION;
}

function defaultDir() {
  if (isServerless()) return path.join(os.tmpdir(), APP_NAME);
  if (process.platform === "win32") {
    return path.join(process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), APP_NAME);
  }
  return path.join(os.homedir(), `.${APP_NAME}`);
}

export function getDataDir() {
  const configured = process.env.DATA_DIR;
  if (!configured) return defaultDir();

  // On Windows, ignore Unix-style absolute paths (e.g. /var/lib/...) that come
  // from a Linux-targeted .env or Docker config — they are not valid here.
  if (process.platform === "win32" && /^\//.test(configured)) {
    console.warn(`[DATA_DIR] '${configured}' is a Unix path on Windows → fallback to default`);
    return defaultDir();
  }
  if (isServerless() && !configured.startsWith(os.tmpdir())) {
    console.warn(`[DATA_DIR] '${configured}' is not writable on serverless → fallback to ${os.tmpdir()}/${APP_NAME}`);
    return defaultDir();
  }

  try {
    fs.mkdirSync(configured, { recursive: true });
    return configured;
  } catch (e) {
    if (e?.code === "EACCES" || e?.code === "EPERM" || e?.code === "EROFS") {
      console.warn(`[DATA_DIR] '${configured}' not writable → fallback ~/.${APP_NAME}`);
      return defaultDir();
    }
    throw e;
  }
}

export const DATA_DIR = getDataDir();
