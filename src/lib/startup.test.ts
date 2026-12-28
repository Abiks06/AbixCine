import { expect, it, vi } from "vitest";
import { logFrontendError } from "./startup";

it("logs an error that refers to itself instead of failing on it", () => {
  const said = vi.spyOn(console, "error").mockImplementation(() => {});
  const loop: Record<string, unknown> = {};
  loop.self = loop;
  logFrontendError("Home", loop);
  logFrontendError("Home", { code: 5 });
  expect(said.mock.calls.map(([m]) => m)).toEqual(["Home: [object Object]", 'Home: {"code":5}']);
  said.mockRestore();
});
