/** Render stops the old server on every deploy, and kills it 30 s later if it is still there. */
const GRACE_MS = 20_000;

/**
 * On SIGTERM or Ctrl+C: take no new requests, let the ones being answered finish, then close the
 * database. A second signal, or taking too long, ends it at once.
 */
export function closeOnSignal(app, pool, { proc = process, graceMs = GRACE_MS } = {}) {
  let closing = false;
  const stop = async (signal) => {
    if (closing) return proc.exit(1);
    closing = true;
    app.log?.info(`${signal}: closing`);
    const late = setTimeout(() => proc.exit(1), graceMs).unref();
    // An answered request leaves its connection open for the next one, which would be waited for.
    const idle = setInterval(() => app.server?.closeIdleConnections(), 100).unref();
    let code = 0;
    // The database is closed even when the server didn't close cleanly.
    for (const close of [() => app.close(), () => pool.end()]) {
      try {
        await close();
      } catch (err) {
        code = 1;
        console.error("[shutdown]", err?.message ?? err);
      }
    }
    clearTimeout(late);
    clearInterval(idle);
    proc.exit(code);
  };
  proc.on("SIGTERM", stop);
  proc.on("SIGINT", stop);
}
