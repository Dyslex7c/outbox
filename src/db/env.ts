import fs from "node:fs";
import path from "node:path";

let loaded = false;

/**
 * Lightweight .env loader for standalone CLI scripts (worker, migrate, seed, tests).
 * Never overrides environment variables that are already set in process.env.
 */
export function loadDotEnv(): void {
  if (loaded) return;
  loaded = true;

  // Next.js loads .env files natively; avoid scanning the project root during bundling.
  if (process.env.NEXT_RUNTIME) return;

  const candidates = [".env.local", ".env"];
  for (const name of candidates) {
    const filePath = path.resolve(/*turbopackIgnore: true*/ process.cwd(), name);
    if (!fs.existsSync(filePath)) continue;
    const raw = fs.readFileSync(filePath, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq === -1) continue;
      const key = trimmed.slice(0, eq).trim();
      if (!key || key in process.env) continue;
      let val = trimmed.slice(eq + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      process.env[key] = val;
    }
  }
}

export function getEnvInt(name: string, fallback: number, min = 1): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < min) return fallback;
  return parsed;
}
