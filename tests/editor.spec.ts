import { test, expect, type Page } from "@playwright/test";
import { modifier, openFixture } from "./fixture";

test.beforeEach(async ({ page }) => {
  await openFixture(page);
  await expect(page.locator("#branch")).toHaveText("main");
});

/** Opens a file from the full file list, which shows it in the editing view. */
async function openForEditing(page: Page, name: string) {
  await page.getByRole("button", { name: "全部文件", exact: true }).click();
  await page.getByRole("treeitem", { name }).click();
  await expect(page.locator("#edit-mode")).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await page.locator(".cm-content").click();
  await page.keyboard.press((await modifier(page)) + "+Home");
}

const searchField = (page: Page) =>
  page.getByPlaceholder("查找", { exact: true });
const replaceField = (page: Page) =>
  page.getByPlaceholder("替换", { exact: true });
const cursor = (page: Page) => page.locator("#cursor");

test("⌘F 或 Ctrl+F 查找，回车跳到下一处，Esc 关闭", async ({ page }) => {
  await openForEditing(page, "example.txt");
  await page.keyboard.press((await modifier(page)) + "+f");
  await expect(searchField(page)).toBeFocused();
  await expect(
    page.getByRole("checkbox", { name: "区分大小写" }),
  ).toBeVisible();
  // Typed, not filled: the panel takes the query on key presses.
  await searchField(page).pressSequentially("Line 12");
  await page.keyboard.press("Enter");
  await expect(cursor(page)).toHaveText(/^行 12 /);
  await page.keyboard.press("Enter");
  await expect(cursor(page)).toHaveText(/^行 120 /);
  await page.keyboard.press("Shift+Enter");
  await expect(cursor(page)).toHaveText(/^行 12 /);
  await page.keyboard.press("Escape");
  await expect(searchField(page)).toHaveCount(0);
  await expect(page.locator(".cm-content")).toBeFocused();
});

test("替换快捷键直接进入替换框，全部替换后可以保存", async ({ page }) => {
  await openForEditing(page, "example.txt");
  const mod = await modifier(page);
  await page.keyboard.press(mod === "Meta" ? "Meta+Alt+f" : "Control+h");
  await expect(replaceField(page)).toBeFocused();
  await searchField(page).pressSequentially("Line 18");
  await replaceField(page).pressSequentially("Row 18");
  await page.getByRole("button", { name: "全部替换" }).click();
  // Line 180 is off screen and not drawn, so check the saved text instead.
  await expect(page.locator("#status")).toHaveText("尚未保存");
  await page.keyboard.press(mod + "+s");
  await expect(page.locator("#status")).toHaveText("已保存");
  const saved = await page.evaluate(() => window.fixture.disk("example.txt"));
  expect(saved).toContain("\nRow 18\n");
  expect(saved).toMatch(/\nRow 180$/);
  expect(saved).not.toContain("Line 18\n");
});

test("Ctrl+G 跳转到指定行", async ({ page }) => {
  await openForEditing(page, "example.txt");
  await page.keyboard.press("Control+g");
  const field = page.getByRole("textbox", { name: "跳转到行" });
  await expect(field).toBeFocused();
  await field.fill("150");
  await page.keyboard.press("Enter");
  await expect(cursor(page)).toHaveText(/^行 150 /);
});

test("⌘D 或 Ctrl+D 选中下一处相同内容，一起改", async ({ page }) => {
  await openForEditing(page, "example.txt");
  const mod = await modifier(page);
  await page.keyboard.press(mod + "+d");
  await page.keyboard.press(mod + "+d");
  await expect(cursor(page)).toHaveText(/2 处选择$/);
  await page.keyboard.insertText("Row");
  await expect(page.locator(".cm-line").nth(0)).toHaveText("Row 1");
  await expect(page.locator(".cm-line").nth(1)).toHaveText("Row 2");
  await page.keyboard.press("Escape");
  await expect(cursor(page)).not.toHaveText(/处选择/);
});

test("对照视图里只能查找，不能替换", async ({ page }) => {
  await page.locator('[data-path="large.txt"]').click();
  await expect(page.locator("#diff-mode")).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await page.locator(".cm-content").click();
  await page.keyboard.press((await modifier(page)) + "+f");
  await expect(searchField(page)).toBeFocused();
  await expect(replaceField(page)).toHaveCount(0);
});

test("焦点在文件树上时，⌘F 或 Ctrl+F 也打开当前文件的查找", async ({
  page,
}) => {
  await page.locator('[data-path="large.txt"]').click();
  await page.locator('[data-path="large.txt"]').focus();
  await page.keyboard.press((await modifier(page)) + "+f");
  await expect(searchField(page)).toBeFocused();
});

test("Alt+Z 切换自动换行，重新打开后保持", async ({ page }) => {
  await openForEditing(page, "example.txt");
  const content = page.locator(".cm-content");
  await expect(content).not.toHaveClass(/cm-lineWrapping/);
  await page.keyboard.press("Alt+z");
  await expect(content).toHaveClass(/cm-lineWrapping/);
  await page.getByRole("treeitem", { name: "short.txt" }).click();
  await expect(page.locator("#filename")).toHaveText("short.txt");
  await expect(content).toHaveClass(/cm-lineWrapping/);

  await page.reload();
  // Wait for the project to open, or it resets the scope chosen below.
  await expect(page.locator("#filename")).toHaveText("short.txt");
  await openForEditing(page, "example.txt");
  await expect(content).toHaveClass(/cm-lineWrapping/);
  await page.keyboard.press("Alt+z");
  await expect(content).not.toHaveClass(/cm-lineWrapping/);
});

test("编辑时行号旁标出改过的行，⌥F5 和 ⇧⌥F5 在改动之间跳转", async ({
  page,
}) => {
  await openForEditing(page, "example.txt");
  const mod = await modifier(page);
  const marks = (kind: string) => page.locator(`#editor .cm-change-${kind}`);
  await expect(
    page.locator("#editor .cm-changeGutter [class*='cm-change-']"),
  ).toHaveCount(0);

  // Line 3 changed, a line added after line 6, and "Line 10" deleted.
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("End");
  await page.keyboard.type("!");
  for (let i = 0; i < 3; i++) await page.keyboard.press("ArrowDown");
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await page.keyboard.type("new");
  for (let i = 0; i < 4; i++) await page.keyboard.press("ArrowDown");
  await page.keyboard.press(mod + "+l");
  await page.keyboard.press("Backspace");
  await expect(marks("modified")).toHaveCount(1);
  await expect(marks("added")).toHaveCount(1);
  await expect(marks("deleted")).toHaveCount(1);

  await page.keyboard.press(mod + "+Home");
  await page.keyboard.press("Alt+F5");
  await expect(cursor(page)).toHaveText(/^行 3 /);
  await page.keyboard.press("Alt+F5");
  await expect(cursor(page)).toHaveText(/^行 7 /);
  await page.keyboard.press("Alt+F5");
  await expect(cursor(page)).toHaveText(/^行 11 /);
  // Past the last change it starts again from the first, both ways.
  await page.keyboard.press("Alt+F5");
  await expect(cursor(page)).toHaveText(/^行 3 /);
  await page.keyboard.press("Shift+Alt+F5");
  await expect(cursor(page)).toHaveText(/^行 11 /);

  // Undoing every edit leaves nothing marked.
  for (let i = 0; i < 6; i++) await page.keyboard.press(mod + "+z");
  await expect(page.locator("#status")).toHaveText("已保存");
  await expect(
    page.locator("#editor .cm-changeGutter [class*='cm-change-']"),
  ).toHaveCount(0);
});

test("没有提交过的文件不标改动", async ({ page }) => {
  await page.getByRole("treeitem", { name: "short.txt" }).click();
  await page.locator("#edit-mode").click();
  await page.keyboard.type("new text");
  await expect(page.locator("#status")).toHaveText("尚未保存");
  await expect(
    page.locator("#editor .cm-changeGutter [class*='cm-change-']"),
  ).toHaveCount(0);
});

test("改动对照里 ⌥F5 跳到改动处，焦点在文件树上时也可以", async ({ page }) => {
  await page.locator('[data-path="large.txt"]').click();
  await expect(page.locator("#diff-mode")).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await page.locator('[data-path="large.txt"]').focus();
  await page.keyboard.press("Alt+F5");
  await expect(cursor(page)).toHaveText(/^行 1000 /);
  await expect(page.locator(".cm-content")).toBeFocused();
});

test("双击变量显示整词分布，点击标记或计数跳转，取消选择后清除", async ({
  page,
}) => {
  await page.evaluate(() => {
    const lines = Array(180).fill("unrelated");
    lines[0] = "load()";
    lines[1] = "load(); reload(); loadData(); Load(); load();";
    lines[179] = "load()";
    window.fixture.setDisk("example.txt", lines.join("\r\n"));
  });
  await openForEditing(page, "example.txt");
  const first = page.locator("#editor .cm-line").first();
  await first.dblclick({ position: { x: 21, y: 10 } });
  const count = page.locator("#selection-count");
  const ticks = page.locator(".selection-overview button");
  await expect(count).toHaveText("4 处匹配");
  await expect(ticks).toHaveCount(3);
  await ticks.first().click();
  await expect(cursor(page)).toHaveText(/^行 1 /);
  await expect(page.locator("#editor .cm-selectionMatch")).toHaveText([
    "load",
    "load",
  ]);
  await count.click();
  await expect(cursor(page)).toHaveText(/^行 2 .*列 5$/);
  await count.click();
  await expect(cursor(page)).toHaveText(/^行 2 .*列 43$/);
  await ticks.last().click();
  await expect(cursor(page)).toHaveText(/^行 180 /);
  await expect(page.locator("#editor .cm-line").last()).toBeInViewport();
  await count.click();
  await expect(cursor(page)).toHaveText(/^行 1 /);
  await count.click({ modifiers: ["Shift"] });
  await expect(cursor(page)).toHaveText(/^行 180 /);
  await page.keyboard.press("ArrowRight");
  await expect(count).toBeHidden();
  await expect(ticks).toHaveCount(0);
  await expect(page.locator("#status")).toHaveText("已保存");
});

test("匹配包含草稿，密集匹配合并色条，切换视图不遗留标记", async ({ page }) => {
  await openForEditing(page, "large.txt");
  await page.keyboard.insertText("Line ");
  await page
    .locator("#editor .cm-line")
    .first()
    .dblclick({ position: { x: 21, y: 10 } });
  const count = page.locator("#selection-count");
  await expect(count).toHaveText("4097 处匹配");
  expect(await page.locator(".selection-overview button").count()).toBeLessThan(
    400,
  );
  await page.locator("#diff-mode").click();
  await expect(count).toBeHidden();
  await expect(page.locator(".selection-overview")).toHaveCount(0);
  await page.locator("#edit-mode").click();
  await expect(count).toHaveText("4097 处匹配");
  await expect(page.locator("#status")).toHaveText("尚未保存");
});
