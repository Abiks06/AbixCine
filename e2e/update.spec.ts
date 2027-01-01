import { desktopShell } from "./shell";
import { test, expect, RETURNING_GUEST } from "./world";

/** A new version is described wherever it can be installed from, before anyone presses the button. */

test.use({ saved: RETURNING_GUEST });
const notes = `Downloads save in the size you pick.

**Better**
${Array.from({ length: 9 }, (_, i) => `- Point ${i + 1}, which says in one sentence what is better about it than it was before.`).join("\n")}

---

**Install:** download the setup file.`;

test("a new version says what it brings, in Settings and on its card", async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 600 });
  await desktopShell(page, { update: { rid: 1, currentVersion: "0.0.0", version: "9.9.9", body: notes, rawJson: {} } });
  await page.goto("/#/settings");
  await page.getByRole("button", { name: "Check for updates" }).click();

  const card = page.locator(".update-toast");
  for (const place of [page.locator("#about"), card]) {
    if (place === card) {
      // In Settings it would lie over the same offer.
      await expect(card).toHaveCount(0);
      await page.goto("/#/library?tab=list");
    }
    await expect(place.getByText("Downloads save in the size you pick.")).toBeVisible();
    await expect(place.getByRole("listitem")).toHaveCount(3);
    await expect(place.getByText("setup file")).toHaveCount(0);
    await expect(place.getByRole("button", { name: "Update and restart" })).toBeVisible();
  }
  // All of it, in the smallest window: the text scrolls and the buttons stay.
  await card.getByRole("button", { name: "Show all 9 changes" }).click();
  await expect(card.getByRole("listitem")).toHaveCount(9);
  await expect(card.getByText(/^AbixCine 9\.9\.9 is ready$/)).toBeInViewport({ ratio: 1 });
  await expect(card.getByRole("button", { name: "Update and restart" })).toBeInViewport({ ratio: 1 });
});
