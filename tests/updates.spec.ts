import { test, expect, type Page } from "@playwright/test";
import { modifier, openFixture } from "./fixture";
import type { UpdateStatus } from "../src/api";

const setUpdate = (page: Page, status: UpdateStatus) =>
  page.evaluate((next) => window.fixture.setUpdate(next), status);
const checks = (page: Page) =>
  page.evaluate(() => window.fixture.updateChecks());
const restarts = (page: Page) => page.evaluate(() => window.fixture.restarts());

async function openAbout(page: Page) {
  await page.keyboard.press((await modifier(page)) + "+,");
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("tab", { name: "关于" }).click();
  return dialog;
}

test("「关于」里手动检查，看到下载进度；下载好后状态栏提示重启", async ({
  page,
}) => {
  await openFixture(page);
  const restart = page.locator("#update-ready");
  await expect(restart).toBeHidden();

  const about = await openAbout(page);
  await about.getByRole("button", { name: "检查更新" }).click();
  await expect.poll(() => checks(page)).toEqual([true]);

  await setUpdate(page, { state: "checking" });
  await expect(about.locator("#update-text")).toHaveText("正在检查更新…");
  await expect(about.getByRole("button", { name: "检查更新" })).toBeHidden();
  await setUpdate(page, {
    state: "downloading",
    version: "0.2.0",
    received: 400,
    total: 1000,
  });
  await expect(about.locator("#update-text")).toHaveText(
    "正在下载 0.2.0…  40%",
  );
  await setUpdate(page, { state: "ready", version: "0.2.0" });
  await expect(about.locator("#update-text")).toHaveText(
    "0.2.0 已下载好，重新启动后生效。",
  );
  await expect(about.getByRole("button", { name: "重新启动" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(restart).toBeVisible();
  await expect(restart).toHaveText("重启以更新");
  await expect(restart).toHaveAttribute("title", "重新启动，更新到 0.2.0");

  // Failures say why and offer another try.
  await setUpdate(page, { state: "failed", message: "无法检查更新：超时" });
  await expect(restart).toBeHidden();
  await openAbout(page);
  await expect(about.locator("#update-text")).toHaveText("无法检查更新：超时");
  await about.getByRole("button", { name: "重试" }).click();
  await expect.poll(() => checks(page)).toEqual([true, true]);
});

test("重启时照常询问未保存的编辑；留下编辑就不重启", async ({ page }) => {
  await openFixture(page);
  await setUpdate(page, { state: "ready", version: "0.2.0" });
  await page.getByRole("button", { name: "全部文件", exact: true }).click();
  await page.getByRole("treeitem", { name: "example.txt" }).click();
  await page.locator(".cm-content").click();
  await page.keyboard.insertText("draft ");
  await expect(page.locator("#status")).toHaveText("尚未保存");

  await page.evaluate(() => window.fixture.answerConfirm(false));
  await page.locator("#update-ready").click();
  await expect
    .poll(() => page.evaluate(() => window.fixture.prompts()))
    .toBe(1);
  await expect.poll(() => restarts(page)).toEqual({ asked: 1, cancelled: 1 });
  await expect(page.locator("#status")).toHaveText("尚未保存");
  expect(await page.evaluate(() => window.fixture.calls())).not.toContain(
    "plugin:window|destroy",
  );

  await page.evaluate(() => window.fixture.answerConfirm(true));
  await page.locator("#update-ready").click();
  await expect
    .poll(() => page.evaluate(() => window.fixture.calls()))
    .toContain("plugin:window|destroy");
  expect(await restarts(page)).toEqual({ asked: 2, cancelled: 1 });
});

test("后台定期检查；关掉自动更新就只在手动时检查", async ({ page }) => {
  await page.clock.install();
  await openFixture(page);
  expect(await checks(page)).toEqual([]);
  await page.clock.fastForward("00:21");
  await expect.poll(() => checks(page)).toEqual([false]);
  await page.clock.fastForward("30:00");
  await expect.poll(() => checks(page)).toEqual([false, false]);

  const about = await openAbout(page);
  await about.getByRole("tab", { name: "通用" }).click();
  const setting = about.getByRole("checkbox", { name: "自动更新" });
  await expect(setting).toBeChecked();
  await setting.uncheck();
  await page.keyboard.press("Escape");
  await page.clock.fastForward("02:00:00");
  expect(await checks(page)).toEqual([false, false]);
});

test("开发版本说明不检查更新", async ({ page }) => {
  await openFixture(page);
  await setUpdate(page, { state: "unsupported" });
  const about = await openAbout(page);
  await expect(about.locator("#update-text")).toHaveText(
    "开发版本不检查更新。",
  );
  await expect(about.getByRole("button", { name: "检查更新" })).toBeHidden();
});
