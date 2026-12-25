import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Give this test file an embedded database of its own (used when DATABASE_URL isn't set). Test files
 * run at the same time, and two processes in one folder crash PGlite, so a PGLITE_DIR from the shell
 * is left alone. Call before `src/db.js` is imported. Returns what removes the folder again.
 */
export function ownDatabase() {
  const dir = mkdtempSync(join(tmpdir(), "abx-test-"));
  process.env.PGLITE_DIR = join(dir, "pglite");
  return () => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
