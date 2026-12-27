// @vitest-environment happy-dom
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { useAsync } from "./useAsync";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let seen: (string | undefined)[];
const answers = new Map<string, (v: string) => void>();
const known: Record<string, string | undefined> = { a: "a, known", c: undefined };

function Page({ of }: { of: string }) {
  const { data } = useAsync(() => new Promise<string>((r) => answers.set(of, r)), [of], { initialData: known[of] });
  seen.push(data);
  return null;
}
const show = (of: string) => act(async () => root.render(<StrictMode><Page of={of} /></StrictMode>));

beforeEach(() => {
  seen = [];
  root = createRoot(document.createElement("div"));
});
afterEach(() => act(async () => root.unmount()));

it("keeps showing what is known until the answer is there", async () => {
  await show("a");
  expect(new Set(seen)).toEqual(new Set(["a, known"]));
  await act(async () => answers.get("a")!("a, asked"));
  expect(seen.at(-1)).toBe("a, asked");
});

it("never keeps one title's data for another", async () => {
  await show("a");
  await show("c");
  expect(seen.at(-1)).toBeUndefined();
  await show("a");
  expect(seen.at(-1)).toBe("a, known");
});
