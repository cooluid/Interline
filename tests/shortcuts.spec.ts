import { test, expect, type Page } from "@playwright/test";
import { modifier, openFixture } from "./fixture";

async function shortcuts(page: Page) {
  await page.locator("#settings").click();
  await page.locator("#tab-shortcuts").click();
}
const key = (page: Page, id: string) =>
  page.locator('#shortcut-list [data-action="' + id + '"]');
async function bind(page: Page, id: string, combo: string) {
  await key(page, id).click();
  await page.keyboard.press(combo);
}

test("快捷键冲突、取消、解除绑定与还原", async ({ page }) => {
  await openFixture(page);
  await shortcuts(page);
  const save = key(page, "save");
  const previous = await save.innerText();
  await bind(page, "save", (await modifier(page)) + "+p");
  await expect(page.locator("#shortcut-notice")).toContainText("快速打开文件");
  await page.keyboard.press("Escape");
  await expect(save).toHaveText(previous);
  await bind(page, "save", "Backspace");
  await expect(save).toHaveText("未绑定");
  await save.locator("..").locator(".icon-button").click();
  await expect(save).toHaveText(previous);
  await bind(page, "save", "F7");
  await expect(save).toHaveText("F7");
  await page.locator("#shortcut-reset-all").click();
  await expect(save).toHaveText(previous);
  await expect(page.locator("#save")).toHaveAttribute("title", /S/);
});

test("全局改键立即生效，重开后保留，终端内不会抢走普通输入", async ({
  page,
}) => {
  await openFixture(page);
  await shortcuts(page);
  await bind(page, "terminal", "F8");
  await expect(key(page, "terminal")).toHaveText("F8");
  await bind(page, "sidebar", "F9");
  await page.keyboard.press("Escape");
  await page.keyboard.press("Control+Backquote");
  await expect(page.locator("#terminal-panel")).toBeHidden();
  await page.keyboard.press("F8");
  await expect(page.locator("#terminal-shell")).toHaveText("sh");
  await page.keyboard.press("F9");
  await expect(page.locator("aside")).toBeVisible();
  await page.keyboard.press("F8");
  await expect(page.locator("#terminal-panel")).toBeHidden();
  await page.reload();
  await expect(page.locator("#terminal-toggle")).toHaveAttribute("title", /F8/);
  await page.keyboard.press("F9");
  await expect(page.locator("aside")).toBeHidden();
});

test("编辑器改键不丢草稿和撤销历史，旧绑定失效", async ({ page }) => {
  await openFixture(page);
  await page.locator("#edit-mode").click();
  const first = page.locator("#editor .cm-line").first();
  await first.click();
  await page.keyboard.press("End");
  await page.keyboard.insertText(" draft");
  await shortcuts(page);
  await bind(page, "replace", "F6");
  await bind(page, "find", "F7");
  await bind(page, "save", "F8");
  await page.keyboard.press("Escape");
  await first.click();
  const mod = await modifier(page);
  await page.keyboard.press(mod === "Meta" ? "Meta+Alt+f" : "Control+h");
  await expect(page.locator("#editor .cm-search")).toHaveCount(0);
  await page.keyboard.press(mod + "+f");
  await expect(page.locator("#editor .cm-search")).toHaveCount(0);
  await page.keyboard.press("F6");
  await expect(page.locator('#editor input[name="replace"]')).toBeFocused();
  await page.keyboard.press("Escape");
  await page.keyboard.press(mod + "+z");
  await expect(first).not.toContainText("draft");
  await page.keyboard.insertText(" change");
  await page.keyboard.press("F8");
  await expect(page.locator("#status")).toHaveText("已保存");
  expect(await page.evaluate(() => window.fixture.disk("short.txt"))).toContain(
    " change",
  );
});

test("标题栏只保留侧栏开关，菜单和自定义键都能打开项目，关于页可打开仓库", async ({
  page,
}) => {
  await openFixture(page);
  await expect(page.locator("#topbar #open")).toHaveCount(0);
  await expect(page.locator("#toggle-sidebar")).toBeVisible();
  await shortcuts(page);
  await bind(page, "open", "F8");
  await page.locator("#tab-about").click();
  await page.locator("#about-github").click();
  await expect
    .poll(() => page.evaluate(() => window.fixture.lastCall("open_link")))
    .toEqual({ url: "https://github.com/cooluid/Interline" });
  await page.keyboard.press("Escape");
  await page.locator("#project-switcher").click();
  await expect(
    page.getByRole("menuitem", { name: /打开项目… F8/ }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await page.evaluate(() => window.fixture.chooseFolder("/work/new"));
  await page.keyboard.press("F8");
  await expect(page.locator("#project-name")).toHaveText("new");
});
