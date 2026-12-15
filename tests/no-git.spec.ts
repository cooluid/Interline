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
    "#update",
  ])
    await expect(page.locator(id)).toBeHidden();
});

test("文件太多时说明只列出了一部分", async ({ page }) => {
  await openFixture(page, "?git-missing");
  await expect(page.locator('[data-path="example.txt"]')).toBeVisible();
  await expect(page.locator("#tree-message")).toHaveText("");
  await page.evaluate(async () => {
    window.fixture.truncateList();
    await window.fixture.changed();
  });
  await expect(page.locator("#tree-message")).toHaveText(
    "文件太多，只列出了前 50,000 个。",
  );
  await expect(page.locator('[data-path="example.txt"]')).toBeVisible();
});
