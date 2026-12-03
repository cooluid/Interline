import { test, expect } from "@playwright/test";
import { openFixture } from "./fixture";

test("找不到 Git 时显示提示，并按普通文件夹打开", async ({ page }) => {
  await openFixture(page, "?git-missing");
  await expect(page.locator("#error span")).toHaveText(/未找到 Git/);
  await expect(page.locator("#branch")).toHaveText("本地文件夹");
  await expect(page.locator("#changes")).toBeDisabled();
  await expect(page.locator("#files")).toHaveClass(/active/);
  for (const id of [
    "#commit-panel",
    "#push",
    "#pull",
    "#diverged",
    "#publish-label",
  ])
    await expect(page.locator(id)).toBeHidden();
});
