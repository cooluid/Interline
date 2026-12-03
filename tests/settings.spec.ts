import { test, expect, type Page } from "@playwright/test";
import { modifier, openFixture } from "./fixture";

async function openSettings(page: Page, section?: string) {
  await page.keyboard.press((await modifier(page)) + "+,");
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  if (section) await dialog.getByRole("tab", { name: section }).click();
  return dialog;
}

const root = (page: Page) => page.locator("html");

test("主题和配色立即生效，重新打开应用后保持", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "light" });
  await openFixture(page);
  await expect(root(page)).toHaveAttribute("data-theme", "light");
  await expect(root(page)).toHaveAttribute("data-palette", "paper");
  // Following the system follows it as it changes.
  await page.emulateMedia({ colorScheme: "dark" });
  await expect(root(page)).toHaveAttribute("data-theme", "dark");
  await page.emulateMedia({ colorScheme: "light" });

  const dialog = await openSettings(page, "外观");
  await dialog.getByText("深色", { exact: true }).click();
  await expect(root(page)).toHaveAttribute("data-theme", "dark");
  await dialog.getByText("石板", { exact: true }).click();
  await expect(root(page)).toHaveAttribute("data-palette", "slate");
  const background = () =>
    page.evaluate(
      () => getComputedStyle(document.documentElement).backgroundColor,
    );
  expect(await background()).toBe("rgb(13, 17, 23)");

  await page.reload();
  await expect(page.locator("#project-name")).toHaveText("Fixture");
  await expect(root(page)).toHaveAttribute("data-theme", "dark");
  await expect(root(page)).toHaveAttribute("data-palette", "slate");
  // The system turning light does not matter once a theme is chosen.
  await page.emulateMedia({ colorScheme: "light" });
  await expect(root(page)).toHaveAttribute("data-theme", "dark");
});

test("编辑器字号和缩进宽度", async ({ page }) => {
  await openFixture(page);
  await page.evaluate(() => {
    window.fixture.setDisk("plain.txt", "alpha\nbeta\n");
    window.fixture.setDisk(
      "two.ts",
      "if (x) {\n  y();\n  if (z) {\n    w();\n  }\n}\n",
    );
  });
  await page.getByRole("button", { name: "全部文件", exact: true }).click();

  const dialog = await openSettings(page, "外观");
  await dialog.getByLabel("编辑器字号").selectOption("16");
  await dialog.getByRole("tab", { name: "编辑器" }).click();
  await dialog.getByLabel("缩进宽度").selectOption("2");
  await page.keyboard.press("Escape");

  const firstLine = page.locator(".cm-line").first();
  await page.getByRole("treeitem", { name: "plain.txt" }).click();
  await expect(page.locator(".cm-content")).toHaveCSS("font-size", "16px");
  await firstLine.click();
  await page.keyboard.press("Tab");
  // A file without indentation gets the chosen width.
  await expect(firstLine).toHaveText("  alpha");

  await page.getByRole("treeitem", { name: "two.ts" }).click();
  await page.evaluate(() => window.fixture.answerConfirm(true));
  await firstLine.click();
  await page.keyboard.press("Tab");
  // A file indented with two spaces keeps two, whatever the setting.
  await expect(firstLine).toHaveText("  if (x) {");
});

test("自动换行开关和 ⌥Z 保持一致", async ({ page }) => {
  await openFixture(page);
  await page.locator("#edit-mode").click();
  const content = page.locator(".cm-content");
  const dialog = await openSettings(page, "编辑器");
  const wrap = dialog.getByRole("checkbox", { name: /自动换行/ });
  await expect(wrap).not.toBeChecked();
  await wrap.check();
  await expect(content).toHaveClass(/cm-lineWrapping/);
  await page.keyboard.press("Escape");

  await content.click();
  await page.keyboard.press("Alt+z");
  await expect(content).not.toHaveClass(/cm-lineWrapping/);
  await openSettings(page);
  await expect(wrap).not.toBeChecked();
});

test("切换界面语言立即生效，也切换后端提示和菜单", async ({ page }) => {
  await openFixture(page);
  await expect
    .poll(() => page.evaluate(() => window.fixture.locales()))
    .toEqual(["zh-CN"]);
  const dialog = await openSettings(page);
  await dialog.getByLabel("界面语言").selectOption("en");

  await expect(dialog.getByRole("tab", { name: "Appearance" })).toBeVisible();
  await expect(root(page)).toHaveAttribute("lang", "en");
  await expect(page.locator("#files")).toHaveText("All Files");
  await expect(page.locator("#status")).toHaveText("Saved");
  await expect(page.locator("#commit")).toHaveText("Commit 2 Files");
  await expect
    .poll(() => page.evaluate(() => window.fixture.locales()))
    .toEqual(["zh-CN", "en"]);

  // "System" follows the system language, which is Chinese here.
  await dialog.getByLabel("Language").selectOption("system");
  await expect(page.locator("#files")).toHaveText("全部文件");
  await expect
    .poll(() => page.evaluate(() => window.fixture.locales()))
    .toEqual(["zh-CN", "en", "zh-CN"]);
});

test("系统语言是英文时，默认使用英文", async ({ page }) => {
  await openFixture(page, "?locale=en-US");
  await expect(page.locator("#files")).toHaveText("All Files");
  await expect(page.locator("#branch")).toHaveText("main");
  await expect(page.locator("#push")).toHaveAccessibleName(
    "Push: no commits to push",
  );
  await page.locator('[data-path="large.txt"]').click();
  await expect(page.locator("#change-label")).toHaveText("Modified");
  await expect
    .poll(() => page.evaluate(() => window.fixture.locales()))
    .toEqual(["en"]);
});

test("设置窗口记住上次的分栏，可以用方向键切换；关于页显示版本", async ({
  page,
}) => {
  await openFixture(page);
  const dialog = await openSettings(page);
  const tab = (name: string) => dialog.getByRole("tab", { name });
  await expect(tab("通用")).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(tab("外观")).toHaveAttribute("aria-selected", "true");
  await expect(tab("外观")).toBeFocused();
  await page.keyboard.press("End");
  await expect(tab("关于")).toHaveAttribute("aria-selected", "true");
  await expect(dialog.locator("#about-version")).toHaveText("版本 0.1.6");
  await dialog.getByRole("button", { name: "关闭" }).click();
  await expect(dialog).toBeHidden();
  await openSettings(page);
  await expect(tab("关于")).toHaveAttribute("aria-selected", "true");
});

test("模型配置读得慢时，设置窗口照样立即打开", async ({ page }) => {
  await openFixture(page, "?model");
  await page.evaluate(() => window.fixture.holdNext("get_model_settings"));
  const dialog = await openSettings(page, "外观");
  // The rest of the settings work while the model settings are still being read.
  await dialog.getByText("深色", { exact: true }).click();
  await expect(root(page)).toHaveAttribute("data-theme", "dark");

  await dialog.getByRole("tab", { name: "提交说明" }).click();
  await expect(dialog.locator("#send-notice")).toHaveText("正在读取模型配置…");
  await expect(dialog.getByRole("button", { name: "保存设置" })).toBeDisabled();
  await page.evaluate(() => window.fixture.finishHeld());
  await expect(dialog.getByLabel("模型", { exact: true })).toHaveValue(
    "fixture",
  );
  await expect(dialog.getByRole("button", { name: "保存设置" })).toBeEnabled();
});

test("读不到模型配置时，只在提交说明一栏报错", async ({ page }) => {
  await openFixture(page, "?model");
  const reason = "无法读取系统凭据库，请解锁或允许 Interline 访问后重试";
  await page.evaluate(
    (text) => window.fixture.failNext("get_model_settings", text),
    reason,
  );
  const dialog = await openSettings(page, "提交说明");
  await expect(dialog.locator("#model-error")).toHaveText(reason);
  await expect(dialog.getByLabel("模型", { exact: true })).toBeEnabled();
  await expect(page.locator("#error")).toBeHidden();
});
