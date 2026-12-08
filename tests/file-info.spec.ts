import { test, expect, type Page } from "@playwright/test";
import { openFixture } from "./fixture";
import type { Change } from "../src/api";

async function addBinary(
  page: Page,
  path: string,
  status: Change["status"] | null,
  size: number | null,
  baseSize: number | null = null,
) {
  await page.evaluate(
    async ({ path, status, size, baseSize }) => {
      window.fixture.setBinary(path, size, baseSize);
      if (status) window.fixture.setChange(path, { status, oldPath: null });
      await window.fixture.changed();
    },
    { path, status, size, baseSize },
  );
}

const info = (page: Page) => page.locator("#file-info");

test("改动的非文本文件显示类型、前后大小，可以在访达中显示", async ({
  page,
}) => {
  await openFixture(page);
  await addBinary(page, "docs/guide.pdf", "M", 2_500_000, 2_000_000);
  const row = page.locator('[data-path="docs/guide.pdf"]');
  await row.click();

  await expect(info(page)).toBeVisible();
  await expect(page.locator("#editor")).toBeHidden();
  await expect(page.locator("#file-note")).toBeHidden();
  await expect(info(page).getByRole("heading")).toHaveText("guide.pdf");
  await expect(info(page).locator(".file-info-kind")).toHaveText("PDF 文档");
  await expect(info(page).locator("dl")).toHaveText(
    "改动前1.9 MB改动后2.4 MB (+488 KB)",
  );
  await expect(info(page).locator(".file-info-reason")).toHaveText(
    "这不是文本文件，不在这里打开。",
  );
  // Its kind is known, so there is no hint about encodings, nor an encoding menu.
  await expect(info(page).locator(".file-info-hint")).toHaveCount(0);
  await expect(page.locator("#encoding-picker")).toBeHidden();
  await expect(page.locator("#discard")).toBeVisible();

  // Named as the system's file manager is: the Finder, Explorer, or the folder elsewhere.
  const platform = await page.evaluate(() => navigator.platform);
  const reveal = platform.includes("Mac")
    ? "在访达中显示"
    : platform.includes("Win")
      ? "在资源管理器中显示"
      : "打开所在文件夹";
  await info(page).getByRole("button", { name: reveal }).click();
  await expect
    .poll(() => page.evaluate(() => window.fixture.lastCall("reveal_file")))
    .toEqual({ root: "/interline-test", path: "docs/guide.pdf" });
});

test("新增、删除和认不出类型的二进制文件", async ({ page }) => {
  await openFixture(page);
  await addBinary(page, "assets/song.mp3", "A", 1024);
  await addBinary(page, "build/app.bin", "D", null, 300);
  await addBinary(page, "data/blob.dat", "M", 40, 40);

  const song = page.locator('[data-path="assets/song.mp3"]');
  await expect(song.locator("svg").first()).toHaveClass(/icon-audio/);
  await song.click();
  await expect(info(page).locator(".file-info-kind")).toHaveText("音频");
  await expect(info(page).locator("dl")).toHaveText("大小1 KB");

  await page.locator('[data-path="build/app.bin"]').click();
  await expect(info(page).locator(".file-info-kind")).toHaveText("程序或库");
  await expect(info(page).locator("dl")).toHaveText("改动前300 B");
  await expect(info(page).locator(".file-info-reason")).toHaveText(
    "文件已删除，可以用标题栏的按钮恢复。",
  );
  await expect(info(page).getByRole("button")).toHaveCount(0);

  await page.locator('[data-path="data/blob.dat"]').click();
  await expect(info(page).locator(".file-info-kind")).toHaveText("二进制文件");
  // Same size, so no change is shown beside it.
  await expect(info(page).locator("dl")).toHaveText("改动前40 B改动后40 B");
  await expect(info(page).locator(".file-info-hint")).toContainText("编码菜单");
  await expect(page.locator("#encoding-picker")).toBeVisible();
});
