import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openPicture, stopOpening } from "./pictures";

/** Stands in for the worker that opens pictures. */
class FakeWorker {
  static made: FakeWorker[] = [];
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onerror: (() => void) | null = null;
  jobs: { id: number; src: string }[] = [];
  terminate = vi.fn();
  constructor() {
    FakeWorker.made.push(this);
  }
  postMessage(job: { id: number; src: string }) {
    this.jobs.push(job);
  }
}

beforeEach(() => {
  FakeWorker.made = [];
  vi.stubGlobal("Worker", FakeWorker);
});
afterEach(() => {
  stopOpening();
  vi.unstubAllGlobals();
});

it("gives each picture to the one who asked, whichever is ready first", async () => {
  const a = openPicture("a.jpg");
  const b = openPicture("b.jpg");
  const [worker] = FakeWorker.made;
  expect(FakeWorker.made).toHaveLength(1);
  worker.onmessage!({ data: { id: worker.jobs[1].id, picture: { src: "b.jpg" } } });
  worker.onmessage!({ data: { id: worker.jobs[0].id, error: "picture 404" } });
  await expect(b).resolves.toEqual({ src: "b.jpg" });
  await expect(a).rejects.toThrow("404");
});

it("leaves nobody waiting when the worker dies, and starts another", async () => {
  const lost = openPicture("a.jpg");
  FakeWorker.made[0].onerror!();
  await expect(lost).rejects.toThrow("stopped");
  void openPicture("b.jpg").catch(() => {});
  expect(FakeWorker.made).toHaveLength(2);
});
