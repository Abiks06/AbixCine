import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const release = vi.hoisted(() => ({ body: undefined as string | undefined }));
vi.mock("@tauri-apps/api/core", async (real) => ({ ...(await real<object>()), isTauri: () => true, invoke: async () => false }));
vi.mock("@tauri-apps/plugin-updater", () => ({ check: async () => ({ version: "9.9.9", body: release.body }) }));
const { UpdateToast } = await import("./UpdateToast");
const { checkForUpdates } = await import("../lib/updater");

let root: Root;
beforeEach(() => void (root = createRoot(document.body.appendChild(document.createElement("div")))));
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = "";
});
const offer = async (body?: string) => {
  release.body = body;
  await act(async () => root.render(<UpdateToast />));
  await act(() => checkForUpdates());
};
const button = (name: string) => [...document.querySelectorAll("button")].find((b) => b.textContent === name);
const points = () => [...document.querySelectorAll("li")].map((li) => li.textContent);

describe("the card that offers a new version", () => {
  it("says what it brings above the Update button", async () => {
    await offer("Quicker to start.\n\n**Better**\n- Search finds more\n- Subtitles keep up\n\n---\n\n**Install:** download it");
    const text = document.querySelector(".whats-new")!;
    expect(text.querySelector("p")!.textContent).toBe("Quicker to start.");
    expect(points()).toEqual(["Search finds more", "Subtitles keep up"]);
    expect(text.compareDocumentPosition(button("Update and restart")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(text.querySelector("button")).toBeNull();
  });

  it("says so when the release has no description", async () => {
    await offer(undefined);
    expect(document.querySelector(".whats-new")!.textContent).toBe("This version came without a description.");
    expect(button("Update and restart")).toBeTruthy();
  });

  it("shows a few points of a long one, and all of them when asked", async () => {
    await offer(["Quicker to start.", ...Array.from({ length: 9 }, (_, i) => `- Point ${i + 1}`)].join("\n"));
    expect(points()).toEqual(["Point 1", "Point 2", "Point 3"]);
    await act(async () => button("Show all 9 changes")!.click());
    expect(points()).toHaveLength(9);
    await act(async () => button("Show fewer")!.click());
    expect(points()).toHaveLength(3);
  });

  it("leaves the offer to Settings there", async () => {
    await offer("Quicker to start.");
    await act(async () => root.render(<UpdateToast inSettings />));
    expect(document.querySelector(".update-toast")).toBeNull();
    await act(async () => root.render(<UpdateToast />));
    expect(document.querySelector(".update-toast p")!.textContent).toBe("Quicker to start.");
  });

  it("never treats the text as HTML", async () => {
    await offer('Quicker <img src="x" onerror="alert(1)"> to start.\n- <b>Bold</b>\n- Plain <b>words</b>');
    expect(document.querySelector(".whats-new :is(img, b)")).toBeNull();
    expect(document.querySelector(".whats-new p")!.textContent).toBe('Quicker <img src="x" onerror="alert(1)"> to start.');
  });
});
