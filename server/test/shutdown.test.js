import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import Fastify from "fastify";
import { closeOnSignal } from "../src/shutdown.js";

process.env.PGLITE_DIR ??= join(tmpdir(), `abx-shutdown-${process.pid}`);

/** A stand-in for the process: `ended` is the code it would have exited with. */
const fakeProcess = () => {
  const proc = new EventEmitter();
  proc.codes = [];
  proc.ended = new Promise((r) => (proc.exit = (code) => (proc.codes.push(code), r(code))));
  return proc;
};

test("a stop signal lets a request finish, then closes the database", async () => {
  const order = [];
  const app = Fastify();
  let arrived;
  const inside = new Promise((r) => (arrived = r));
  app.get("/slow", async () => {
    arrived();
    await new Promise((r) => setTimeout(r, 150));
    order.push("answered");
    return { ok: true };
  });
  const address = await app.listen({ port: 0, host: "127.0.0.1" });
  const proc = fakeProcess();
  closeOnSignal(app, { end: async () => order.push("database closed") }, { proc });

  const answer = fetch(`${address}/slow`);
  await inside;
  proc.emit("SIGTERM", "SIGTERM");
  assert.equal((await answer).status, 200);
  assert.equal(await proc.ended, 0);
  assert.deepEqual(order, ["answered", "database closed"]);
  await assert.rejects(fetch(`${address}/slow`));
});

test("the database is closed even when the server fails to, and the exit says so", async () => {
  let ended = false;
  const proc = fakeProcess();
  closeOnSignal({ close: async () => Promise.reject(new Error("stuck")) }, { end: async () => (ended = true) }, { proc });
  proc.emit("SIGINT", "SIGINT");
  assert.equal(await proc.ended, 1);
  assert.ok(ended);
});

test("a second signal, or taking too long, ends it at once", async () => {
  const never = { close: () => new Promise(() => {}) };
  const twice = fakeProcess();
  closeOnSignal(never, { end: async () => {} }, { proc: twice });
  twice.emit("SIGTERM", "SIGTERM");
  assert.deepEqual(twice.codes, []);
  twice.emit("SIGTERM", "SIGTERM");
  assert.deepEqual(twice.codes, [1]);

  const slow = fakeProcess();
  closeOnSignal(never, { end: async () => {} }, { proc: slow, graceMs: 20 });
  slow.emit("SIGTERM", "SIGTERM");
  const alive = setTimeout(() => {}, 1000); // the limit alone doesn't keep the process running
  assert.equal(await slow.ended, 1);
  clearTimeout(alive);
});

test("statements get a time limit, and a database that refuses it is still used", async () => {
  const { limitStatements, pool } = await import("../src/db.js");
  const sent = [];
  await limitStatements({ query: async (sql) => sent.push(sql) });
  assert.match(sent[0], /^SET statement_timeout = \d+$/);
  await limitStatements({ query: async () => Promise.reject(new Error("unsupported")) });
  // Accepted by a real Postgres.
  await pool.query(sent[0]);
  assert.equal((await pool.query("SHOW statement_timeout")).rows[0].statement_timeout, "30s");
  await pool.end();
});
