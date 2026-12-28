import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pushModalLayer } from "../lib/useModalFocusTrap";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const cancelSignOut = vi.fn();
const cancelFolder = vi.fn();
const held = { id: "j1", title: "Dune", isFilm: true, canonicalKey: "tmdb:movie:1", status: "awaitingQuality", quality: 1080, targetQuality: 2160 };
const jobs = [held];
vi.mock("../lib/signOut", async (real) => ({ ...(await real<object>()), useSignOutStep: () => "unsent", cancelSignOut: () => cancelSignOut() }));
vi.mock("../lib/downloads", async (real) => ({
  ...(await real<object>()),
  useDownloadSetupPrompt: () => ({ open: true, busy: false, defaultDir: "C:\\Videos", chooseFolder: () => {}, useDefault: () => {}, cancel: cancelFolder }),
  useAwaitingQualityJobs: () => jobs,
}));
const { SignOutDialog } = await import("./SignOutDialog");
const { DownloadFolderModal } = await import("./DownloadFolderModal");
const { DownloadQualityModal } = await import("./DownloadQualityModal");

let root: Root;
beforeEach(() => {
  root = createRoot(document.body.appendChild(document.createElement("div")));
  vi.clearAllMocks();
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = "";
});
const open = (ui: JSX.Element) => act(async () => root.render(<MemoryRouter>{ui}</MemoryRouter>));
const escape = () => act(async () => void window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true })));

describe("Escape is for the dialog in front", () => {
  it.each([
    ["signing out", <SignOutDialog />, cancelSignOut],
    ["the download folder", <DownloadFolderModal />, cancelFolder],
  ])("%s", async (_, ui, cancel) => {
    await open(ui);
    const front = pushModalLayer(document.createElement("div"));
    await escape();
    expect(cancel).not.toHaveBeenCalled();
    front();
    await escape();
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("the quality question", async () => {
    await open(<DownloadQualityModal />);
    await act(async () => void (await new Promise((r) => setTimeout(r, 400))));
    const up = () => document.querySelector('[role="dialog"]') !== null;
    expect(up()).toBe(true);
    const front = pushModalLayer(document.createElement("div"));
    await escape();
    expect(up()).toBe(true);
    front();
    await escape();
    expect(up()).toBe(false);
  });
});
