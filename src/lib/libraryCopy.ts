import { invoke, isTauri } from "@tauri-apps/api/core";
import { getAuth } from "./account";
import { logFrontendError } from "./startup";

/**
 * Keeps a second copy of the library in SQLite (src-tauri/src/library_db.rs), and brings it back
 * when the page's own storage has been lost: a reset browser profile, a failed disk write.
 *
 * localStorage stays the store the app reads. MARK tells "lost" from "emptied on purpose": it sits
 * next to the data, so signing out leaves it there and a wiped profile takes it along.
 */
const MARK = "abx.libraryCopy.v1";
/** Belongs to whoever was signed in. An account gets these back from the server by signing in. */
const ACCOUNT = ["abx.progress.v1", "abx.watchlist.v1"];
/** Belongs to this PC. */
const DEVICE = ["abx.collections.v1", "abx.smartOffline.v1", "abx.dismissed.v1", "abx.tasteSeeds.v1", "abx.ratings.v1", "abx.showSpeed", "abx.showQuality", "abx.driveMatch.v1"];
const EVERY_MS = 30_000;

export interface StoredCopy {
  store: string;
  owner: string;
  json: string;
}

/** The copies to bring back: known stores that are missing here, and no account's private ones. */
export function toRestore(copies: StoredCopy[], has: (key: string) => boolean): StoredCopy[] {
  return copies.filter((c) => !has(c.store) && (DEVICE.includes(c.store) || (ACCOUNT.includes(c.store) && !c.owner)));
}

const sent = new Map<string, string>();

function sync() {
  // Still the account's once its sign-in expired: a copy without an owner may be given to anyone.
  const owner = getAuth().owner ?? "";
  for (const store of [...ACCOUNT, ...DEVICE]) {
    const json = localStorage.getItem(store);
    // A damaged value must not replace the good copy.
    if (json == null || (sent.get(store) !== `${owner}\n${json}` && !isValidJson(json))) continue;
    const version = `${owner}\n${json}`;
    if (sent.get(store) === version) continue;
    sent.set(store, version);
    // Retried at the next turn: the copy is allowed to lag, never to get in the way.
    void invoke("library_copy_put", { store, owner, json }).catch(() => sent.delete(store));
  }
}

export function hasLibraryCopyMark(): boolean {
  try {
    return Boolean(localStorage.getItem(MARK));
  } catch {
    return true;
  }
}

function isValidJson(raw: string): boolean {
  try {
    JSON.parse(raw);
    return true;
  } catch {
    return false;
  }
}

async function restoreIfLost(): Promise<boolean> {
  if (localStorage.getItem(MARK)) return false;
  const back = toRestore(await invoke<StoredCopy[]>("library_copy_load"), (k) => {
    const raw = localStorage.getItem(k);
    return raw != null && isValidJson(raw);
  });
  for (const c of back) localStorage.setItem(c.store, c.json);
  localStorage.setItem(MARK, "1");
  return back.length > 0;
}

/** Call once after the first render. */
export async function startLibraryCopy() {
  if (!isTauri()) return;
  try {
    if (await restoreIfLost()) {
      // The stores read their data as they load, so start again with it in place. They also save
      // on the way out, which would put their empty state over what was just restored.
      Storage.prototype.setItem = () => {};
      window.location.reload();
      return;
    }
  } catch (e) {
    // Without knowing what the copy holds, don't write over it.
    logFrontendError("library copy", e);
    return;
  }
  sync();
  window.setInterval(sync, EVERY_MS);
  document.addEventListener("visibilitychange", () => document.hidden && sync());
  window.addEventListener("pagehide", sync);
}
