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

test("大项目里搜索：输入时停下来才搜一次，两千行结果很快画出来，键盘走得动", async ({
  page,
}) => {
  await openLarge(page);
  await page.keyboard.press((await modifier(page)) + "+Shift+F");
  const box = page.locator("#search-input");
  await expect(box).toBeFocused();
  await page.keyboard.type("second line");
  const summary = page.locator("#search-summary");
  await expect(summary).toContainText("结果太多，只列出了一部分");
  const searches = () =>
    page.evaluate(
      () =>
        window.fixture.calls().filter((command) => command === "search_files")
          .length,
    );
  expect(await searches()).toBe(1);
  const lines = page.locator("#search-results .search-line");
  await expect(lines).toHaveCount(2000);

  // Each key only restarts the wait, however many results are shown.
  const typing = await box.evaluate((input: HTMLInputElement) => {
    const started = performance.now();
    for (const character of " again") {
      input.value += character;
      input.dispatchEvent(new InputEvent("input"));
    }
    return performance.now() - started;
  });
  expect(typing).toBeLessThan(20);

  // Drawing 2,000 lines in 2,000 files, from when the backend answers.
  await page.evaluate(() => window.fixture.holdSearch());
  await box.fill("second line");
  // The same words as the results: Enter searches again all the same.
  await box.press("Enter");
  await expect(summary).toHaveText("正在搜索…");
  const drawing = await page.evaluate(async () => {
    const started = performance.now();
    window.fixture.finishSearch();
    const summary = document.getElementById("search-summary")!;
    while (summary.textContent === "正在搜索…")
      await new Promise((resolve) => setTimeout(resolve));
    return performance.now() - started;
  });
  expect(drawing).toBeLessThan(400);

  // Moving through them with the keyboard.
  await box.press("ArrowDown");
  const moving = await page.evaluate(() => {
    const list = document.getElementById("search-results")!;
    const started = performance.now();
    for (let i = 0; i < 20; i++)
      list.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
      );
    return (performance.now() - started) / 20;
  });
  expect(moving).toBeLessThan(16);
  // A file and its line each time: the 21st row is the 11th file.
  await expect(
    page.locator("#search-results .search-file").nth(10),
  ).toHaveAttribute("aria-selected", "true");
  test.info().annotations.push({
    type: "timing",
    description: `typing ${typing.toFixed(1)} ms, drawing ${drawing.toFixed(0)} ms, a key ${moving.toFixed(1)} ms`,
  });
});
