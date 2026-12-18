import { test, expect, type Page } from "@playwright/test";
import { modifier, openFixture } from "./fixture";

const openButton = (page: Page) => page.locator("#open-external");
const lastOpen = (page: Page) =>
  page.evaluate(() => window.fixture.lastCall("open_in_editor"));

/** Opens a file from the full file list, with the cursor at `line` and `column`. */
async function openAt(page: Page, name: string, line: number, column: number) {
  await page.getByRole("button", { name: "全部文件", exact: true }).click();
  await page.getByRole("treeitem", { name }).click();
  await page.locator(".cm-content").click();
  await page.keyboard.press((await modifier(page)) + "+Home");
  for (let i = 1; i < line; i++) await page.keyboard.press("ArrowDown");
  for (let i = 1; i < column; i++) await page.keyboard.press("ArrowRight");
  await expect(page.locator("#cursor")).toHaveText(
    new RegExp(`^行 ${line}\\s+·\\s+列 ${column}$`),
  );
}

test("快捷键在外部编辑器里打开当前文件，跳到光标所在的行", async ({ page }) => {
  await openFixture(page);
  await openAt(page, "example.txt", 5, 3);
  const mod = await modifier(page);
  await expect(openButton(page)).toBeVisible();
  await expect(openButton(page)).toHaveAttribute(
    "title",
    mod === "Meta"
      ? "在 Visual Studio Code 中打开 (⇧⌘A)"
      : "在 Visual Studio Code 中打开 (Ctrl+Shift+A)",
  );
  await page.keyboard.press(mod + "+Shift+a");
  await expect
    .poll(() => lastOpen(page))
    .toEqual({
      root: "/interline-test",
      path: "example.txt",
      editor: "vscode",
      line: 5,
      column: 3,
    });
});

test("有未保存的修改时先保存，再交给外部编辑器", async ({ page }) => {
  await openFixture(page);
  await openAt(page, "example.txt", 2, 1);
  await page.keyboard.type("edited ");
  await expect(page.locator("#status")).toHaveText("尚未保存");
  await openButton(page).click();
  await expect(page.locator("#status")).toHaveText("已保存");
  await expect
    .poll(() => page.evaluate(() => window.fixture.calls()))
    .toEqual(["save_document", "open_in_editor"]);
  expect(
    await page.evaluate(() => window.fixture.disk("example.txt")),
  ).toContain("\nedited Line 2\n");
  expect(await lastOpen(page)).toMatchObject({ line: 2, column: 8 });
});

test("设置里选择外部编辑器", async ({ page }) => {
  await openFixture(page);
  await openAt(page, "example.txt", 1, 1);
  await page.keyboard.press((await modifier(page)) + "+,");
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("tab", { name: "编辑器" }).click();
  const choice = dialog.getByRole("combobox", {
    name: "外部编辑器",
    exact: true,
  });
  await expect(choice).toHaveValue("vscode");
  await choice.selectOption("Zed");
  await dialog.getByRole("button", { name: "关闭" }).click();
  await expect(openButton(page)).toHaveAttribute("title", /^在 Zed 中打开 /);
  await openButton(page).click();
  await expect.poll(() => lastOpen(page)).toMatchObject({ editor: "zed" });

  // The choice is kept.
  await page.reload();
  await expect(page.locator("#project-name")).toHaveText("Fixture");
  await expect(openButton(page)).toHaveAttribute("title", /^在 Zed 中打开 /);
});

test("没有找到支持的编辑器时不显示按钮，设置里说明支持哪些", async ({
  page,
}) => {
  await openFixture(page, "?no-editors");
  await openAt(page, "example.txt", 1, 1);
  await expect(page.locator("#save")).toBeVisible();
  await expect(openButton(page)).toBeHidden();
  await page.keyboard.press((await modifier(page)) + "+Shift+a");

  await page.keyboard.press((await modifier(page)) + "+,");
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("tab", { name: "编辑器" }).click();
  await expect(
    dialog.getByRole("combobox", { name: "外部编辑器", exact: true }),
  ).toBeDisabled();
  await expect(dialog.locator("#external-editor-hint")).toContainText(
    "Visual Studio Code、Cursor",
  );
  expect(await page.evaluate(() => window.fixture.calls())).not.toContain(
    "open_in_editor",
  );
});
