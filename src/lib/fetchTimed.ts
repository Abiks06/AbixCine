/**
 * fetch that gives up. A server that accepts the connection and then says nothing would otherwise
 * hold its page's spinner, and everything queued behind it, for as long as the app is open.
 */
export async function fetchTimed(url: string | URL, init: RequestInit, who: string, ms = 15_000): Promise<Response> {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(ms) });
  } catch (e) {
    if ((e as { name?: string } | null)?.name === "TimeoutError") throw new Error(`${who} didn't answer in time.`, { cause: e });
    throw e;
  }
}
