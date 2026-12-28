import { test, expect, FILM, OLD_LOOK, RETURNING_GUEST, keyOf } from "./world";
import { desktopShell } from "./shell";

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
  });
}
