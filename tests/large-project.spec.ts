import { test, expect, type Page } from "@playwright/test";
import { loadFixture, modifier } from "./fixture";

/** The fake backend's `?big` project: 50,000 files, 653 of them changed. */
async function openLarge(page: Page) {
  await page.setViewportSize({ width: 1280, height: 800 });
  await loadFixture(page, "?big");
  await expect(page.locator("#project-name")).toHaveText("Fixture");
  await expect(page.locator(".tree-row").first()).toBeVisible();
}

const rows = (page: Page) => page.locator("#tree .tree-row");
const area = (page: Page) => page.locator("#tree-area");

test("长列表只渲染看得见的行，滚动时补上", async ({ page }) => {
  await openLarge(page);
  await expect(page.locator("#total")).toHaveText("653");
  // A screenful and a margin, not all 653 rows.
  expect(await rows(page).count()).toBeLessThan(100);
  await expect(rows(page).first()).toHaveAttribute("aria-setsize", "653");

  await area(page).evaluate((node) => (node.scrollTop = node.scrollHeight));
  const last = page.locator('[data-path="short.txt"]');
  await expect(last).toBeVisible();
  await expect(last).toHaveAttribute("aria-posinset", "653");
  expect(await rows(page).count()).toBeLessThan(100);
  const deep = page.locator('[data-path="pkg24/mod18/part0/file01.json"]');
  await deep.click();
  await expect(deep).toHaveClass(/selected/);
  await expect(page.locator("#filename")).toHaveText("file01.json");
});

test("方向键可以一直走到屏幕外的行，焦点跟着滚动", async ({ page }) => {
  await openLarge(page);
  const first = rows(page).first();
  await first.focus();
  for (let i = 0; i < 80; i++) await page.keyboard.press("ArrowDown");
  const focused = page.locator("#tree .tree-row:focus");
  await expect(focused).toHaveAttribute("aria-posinset", "81");
  await expect(focused).toBeInViewport();
  await page.keyboard.press("ArrowUp");
  await expect(page.locator("#tree .tree-row:focus")).toHaveAttribute(
    "aria-posinset",
    "80",
  );
});

test("全部文件里展开文件夹、打开文件，快速打开会滚到那个文件", async ({
  page,
}) => {
  await openLarge(page);
  await page.getByRole("button", { name: "全部文件", exact: true }).click();
  await page.locator('[data-path="pkg03"]').click();
  await page.locator('[data-path="pkg03/mod04"]').click();
  await page.locator('[data-path="pkg03/mod04/part1"]').click();
  const file = page.locator('[data-path="pkg03/mod04/part1/file07.rs"]');
  await file.click();
  await expect(file).toHaveClass(/selected/);

  await page.keyboard.press((await modifier(page)) + "+p");
  await page.locator("#quick-open-input").fill("pkg24mod19part3file24");
  await page.keyboard.press("Enter");
  const deep = page.locator('[data-path="pkg24/mod19/part3/file24.json"]');
  await expect(deep).toBeInViewport();
  await expect(deep).toHaveClass(/selected/);
  expect(await rows(page).count()).toBeLessThan(100);
});
