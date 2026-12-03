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
