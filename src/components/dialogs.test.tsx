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
  useAwaitingQualityJobs: () => waiting,
  useServerQuestions: () => stuck,
  resumeDownload: async (id: string) => void answers.push(`again ${id}`),
  switchDownloadToNextServer: async (j: { id: string }) => (answers.push(`another ${j.id}`), true),
}));
const { SignOutDialog } = await import("./SignOutDialog");
const { DownloadFolderModal } = await import("./DownloadFolderModal");
const { DownloadQualityModal } = await import("./DownloadQualityModal");

let waiting: unknown[] = jobs;
let stuck: unknown[] = [];
let answers: string[] = [];
let root: Root;
beforeEach(() => {
  waiting = jobs;
  stuck = [];
  answers = [];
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

describe("a server the viewer picked", () => {
  const dialog = () => document.querySelector('[role="dialog"]');
  const press = (text: RegExp) => act(async () => [...document.querySelectorAll("button")].find((b) => text.test(b.textContent ?? ""))!.click());
  const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 400))));

  it("with only a smaller size: another server is for the viewer to choose", async () => {
    waiting = jobs.map((j) => ({ ...(j as object), picked: true, providerName: "VidFast" }));
    await open(<DownloadQualityModal />);
    await settle();
    expect(dialog()!.textContent).toContain("You picked VidFast");
    expect(dialog()!.textContent).not.toContain("Checked all available servers");
    await press(/^Use another server/);
    expect(answers).toEqual([`another ${(jobs[0] as { id: string }).id}`]);
  });

  it("that failed: again, another one, or later", async () => {
    waiting = [];
    stuck = [{ id: "s", title: "Film", isFilm: true, providerId: "vidfast", providerName: "VidFast", picked: true, status: "failed", error: "Segment stalled", bytesDownloaded: 9e6, percent: 40 }];
    await open(<DownloadQualityModal />);
    expect(dialog()!.textContent).toContain("The 40% already saved is kept if you stay with VidFast.");
    await press(/Try VidFast again/);
    await press(/^Use another server/);
    expect(answers).toEqual(["again s", "another s"]);
    await press(/^Decide later/);
    expect(dialog()).toBeNull();
  });

  it("without the exact size: trying it again isn't offered", async () => {
    waiting = [];
    stuck = [{ id: "s", title: "Film", isFilm: true, providerId: "vidfast", providerName: "VidFast", picked: true, status: "failed", error: "Exact 1080p unavailable (best found: 720p)", requestedQuality: 1080, bytesDownloaded: 0, percent: 0 }];
    await open(<DownloadQualityModal />);
    expect(dialog()!.textContent).toContain("VidFast doesn't have it in 1080p");
    expect(dialog()!.textContent).not.toContain("again");
  });
});
