import { test, expect, FILM, OLD_LOOK, RETURNING_GUEST, keyOf } from "./world";
import { desktopShell } from "./shell";

/** Stopped at the server the viewer picked, with a part saved. */
const stuck = {
  id: "j1", root: "C:\\Films", mediaKey: keyOf(FILM), canonicalKey: keyOf(FILM), title: FILM.title, mediaKind: "movie", isFilm: true,
  providerId: "vidfast", providerName: "VidFast", picked: true, url: "https://cdn.example.test/v.m3u8", kind: "hls", preferredQuality: 1080, requestedQuality: 1080,
  status: "failed", error: "Segment stalled", bytesDownloaded: 4e7, totalBytes: 1e8, percent: 40, speedBps: 0, createdAt: 1, updatedAt: 1,
};

for (const [look, viewer] of [["new", RETURNING_GUEST], ["old", OLD_LOOK]] as const) {
  test.describe(`${look} look`, () => {
    test.use({ saved: { ...viewer, "abx.settings.v1": { ...viewer["abx.settings.v1"], downloadsPath: "C:\\Films" } } });

    test("a download starts, pauses, goes on and is cancelled", async ({ page, world }) => {
      const shell = await desktopShell(page);
      await page.goto(`/#/title/${encodeURIComponent(keyOf(FILM))}`);
      if (look === "new") await page.getByRole("button", { name: "Details", exact: true }).click();
      await page.getByRole("button", { name: /^Download/ }).first().click();
      await expect.poll(shell.calls).toContain("download_start");

      await page.goto("/#/library?tab=downloads");
      const queue = page.getByRole("listitem", { name: FILM.title, exact: true });
      await expect(queue).toBeVisible();
      await shell.progress(40);
      await expect(queue).toContainText("40%");

      await queue.getByRole("button", { name: "Pause", exact: true }).click();
      await queue.getByRole("button", { name: "Resume", exact: true }).click();
      await shell.progress(70);
      await expect(queue).toContainText("70%");

      await queue.getByRole("button", { name: `Cancel ${FILM.title}` }).click();
      await queue.getByRole("button", { name: "Cancel download" }).click();
      await expect(queue).toHaveCount(0);
      expect((await shell.calls()).filter((c) => /^download_(start|pause|resume|cancel)$/.test(c))).toEqual(["download_start", "download_pause", "download_resume", "download_cancel"]);
      expect(world.errors).toEqual([]);
    });

    test("the viewer is asked before a server they picked is left", async ({ page, world }) => {
      const shell = await desktopShell(page, { jobs: [stuck] });
      await page.goto("/#/");
      const ask = page.getByRole("dialog", { name: FILM.title });
      await expect(ask).toContainText("VidFast stopped answering");
      await expect(ask).toContainText("The 40% already saved is kept if you stay with VidFast.");
      await ask.getByRole("button", { name: "Decide later" }).last().click();
      await expect(ask).toHaveCount(0);

      await page.goto("/#/library?tab=downloads");
      const row = page.getByRole("region", { name: "Needs your answer" }).getByRole("listitem", { name: FILM.title, exact: true });
      await expect(row).toContainText("You picked it, so nothing comes from another server unless you say so.");
      await expect(row.getByRole("button", { name: "Another server" })).toBeVisible();
      await row.getByRole("button", { name: "Try VidFast again" }).click();
      await expect(page.getByRole("region", { name: "Downloading" })).toContainText(FILM.title);
      const sent = await shell.calls();
      expect(sent).toContain("download_resume");
      expect(sent).not.toContain("download_switch_source");
      expect(world.errors).toEqual([]);
    });
  });
}
