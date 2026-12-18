import { test, expect, type Page } from "@playwright/test";
import { openFixture } from "./fixture";

const last = (page: Page, cmd: string) =>
  page.evaluate((c) => window.fixture.lastCall(c), cmd);

test("手动打开终端，输入、调整尺寸、收起并恢复同一个会话", async ({ page }) => {
  await openFixture(page, "?svn");
  const panel = page.locator("#terminal-panel");
  await expect(panel).toBeHidden();
  expect(await last(page, "open_terminal")).toBeUndefined();
  await page.keyboard.press("Control+Backquote");
  await expect(page.locator("#terminal-shell")).toHaveText("sh");
  const rows = page.locator(".xterm-rows");
  await expect(rows).toContainText("行间");
  expect(await last(page, "open_terminal")).toMatchObject({
    root: "/interline-test",
  });
  await page.keyboard.type("echo hi");
  await expect(rows).toContainText("echo hi");
  await page.keyboard.press("Control+c");
  await expect
    .poll(() => last(page, "write_terminal"))
    .toMatchObject({ data: "\x03", id: 1 });
  await page.keyboard.press("Control+Backquote");
  await expect(panel).toBeHidden();
  await page.locator("#terminal-toggle").click();
  await expect(rows).toContainText("echo hi");
  await page.setViewportSize({ width: 800, height: 600 });
  await expect
    .poll(() => last(page, "resize_terminal"))
    .toMatchObject({ id: 1 });
  await page.locator("#terminal-stop").click();
  await expect
    .poll(() => last(page, "close_terminal"))
    .toMatchObject({ id: 1 });
  await expect(panel).toBeHidden();
});

test("Shell 退出可重开，切换项目后不会向旧会话发送输入", async ({ page }) => {
  await openFixture(page);
  await page.locator("#terminal-toggle").click();
  await expect(page.locator("#terminal-shell")).toHaveText("sh");
  await page.keyboard.press("Control+d");
  await expect(page.locator("#terminal-shell")).toHaveText("已退出");
  await page.locator("#terminal-restart").click();
  await expect(page.locator("#terminal-shell")).toHaveText("sh");
  await page.evaluate(() => window.fixture.openFile(null, "/another"));
  await expect(page.locator("#terminal-panel")).toBeHidden();
  await page.locator("#terminal-toggle").click();
  await expect
    .poll(() => last(page, "open_terminal"))
    .toMatchObject({ root: "/another" });
  await expect(page.locator("#terminal-shell")).toHaveText("sh");
  await page.keyboard.type("x");
  await expect
    .poll(() => last(page, "write_terminal"))
    .toMatchObject({ root: "/another", id: 3, data: "x" });
});
