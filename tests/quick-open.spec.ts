import { test, expect, type Page } from "@playwright/test";
import { modifier, openFixture } from "./fixture";

test.beforeEach(async ({ page }) => {
  await openFixture(page);
  await expect(page.locator("#branch")).toHaveText("main");
  // A few nested files, so that ranking and revealing in the tree mean something.
  await page.evaluate(() => {
    for (const path of [
      "src/quick.ts",
      "src/components/QuickOpen.ts",
      "docs/quick-open.md",
      "src/question/kit.ts",
    ])
      window.fixture.setDisk(path, "export {};\n");
  });
});

const field = (page: Page) =>
  page.getByRole("combobox", { name: "按文件名查找" });
const options = (page: Page) =>
  page.getByRole("listbox", { name: "匹配的文件" }).getByRole("option");

async function quickOpen(page: Page) {
  await page.keyboard.press((await modifier(page)) + "+p");
  await expect(field(page)).toBeFocused();
}

test("⌘P 或 Ctrl+P 按文件名模糊查找，用键盘打开并在文件树里显示", async ({
  page,
}) => {
  await quickOpen(page);
  await field(page).fill("quick");
  await expect(options(page)).toHaveCount(3);
  await expect(options(page).nth(0)).toHaveAttribute("title", "src/quick.ts");
  await expect(options(page).nth(0)).toHaveAttribute("aria-selected", "true");
  await expect(options(page).nth(0).locator("mark")).toHaveText([
    "q",
    "u",
    "i",
    "c",
    "k",
  ]);

  await page.keyboard.press("ArrowDown");
  await expect(options(page).nth(1)).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("ArrowUp");
  await expect(options(page).nth(2)).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");

  await expect(page.locator("#quick-open")).not.toBeVisible();
  await expect(page.locator("#filename")).toHaveText("quick.ts");
  await expect(page.locator("#files")).toHaveClass(/active/);
  await expect(page.locator('[data-path="src/quick.ts"]')).toBeVisible();
  await expect(page.locator(".cm-content")).toBeFocused();
});

test("有改动的文件留在改动列表里打开，显示对照", async ({ page }) => {
  await quickOpen(page);
  await field(page).fill("larg");
  await expect(options(page).nth(0)).toHaveAttribute("title", "large.txt");
  await expect(options(page).nth(0).locator(".tree-badge")).toHaveText("M");
  await options(page).nth(0).click();
  await expect(page.locator("#filename")).toHaveText("large.txt");
  await expect(page.locator("#changes")).toHaveClass(/active/);
  await expect(page.locator("#diff-mode")).toHaveAttribute(
    "aria-pressed",
    "true",
  );
});

test("不输入时先列最近打开的文件，再列有改动的文件", async ({ page }) => {
  for (const name of ["kit.ts", "QuickOpen.ts"]) {
    await quickOpen(page);
    await field(page).fill(name);
    await page.keyboard.press("Enter");
    await expect(page.locator("#filename")).toHaveText(name);
  }
  await quickOpen(page);
  // The open file is left out; the first opened comes first, then the changes.
  await expect(options(page)).toHaveCount(3);
  await expect(options(page).nth(0)).toHaveAttribute(
    "title",
    "src/question/kit.ts",
  );
  await expect(options(page).nth(1)).toHaveAttribute("title", "short.txt");
  await expect(options(page).nth(2)).toHaveAttribute("title", "large.txt");
});

test("Esc 或点击外面关闭，当前文件不变", async ({ page }) => {
  await expect(page.locator("#filename")).toHaveText("short.txt");
  await quickOpen(page);
  await field(page).fill("example");
  await page.keyboard.press("Escape");
  await expect(page.locator("#quick-open")).not.toBeVisible();
  await quickOpen(page);
  await page.mouse.click(10, 500);
  await expect(page.locator("#quick-open")).not.toBeVisible();
  await expect(page.locator("#filename")).toHaveText("short.txt");
});

test("在编辑器里也能打开；没有匹配时给出提示", async ({ page }) => {
  await page.locator(".cm-content").click();
  await quickOpen(page);
  await field(page).fill("zzzz");
  await expect(options(page)).toHaveCount(0);
  await expect(page.locator("#quick-open-note")).toHaveText("没有匹配的文件");
  await page.keyboard.press("Enter");
  await expect(page.locator("#quick-open")).toBeVisible();
});

test("有未保存的编辑时先确认，取消就留在原文件", async ({ page }) => {
  await page.locator("#edit-mode").click();
  await page.locator(".cm-content").click();
  await page.keyboard.insertText("draft ");
  await expect(page.locator("#status")).toHaveText("尚未保存");
  await page.evaluate(() => window.fixture.answerConfirm(false));
  await quickOpen(page);
  await field(page).fill("example");
  await page.keyboard.press("Enter");
  await expect
    .poll(() => page.evaluate(() => window.fixture.prompts()))
    .toBe(1);
  await expect(page.locator("#filename")).toHaveText("short.txt");
  await expect(page.locator("#status")).toHaveText("尚未保存");
});
