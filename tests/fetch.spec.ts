import { test, expect, type Page } from "@playwright/test";
import { openFixture } from "./fixture";

const fetchButton = (page: Page) => page.locator("#fetch");
const backgroundFetches = (page: Page) =>
  page.evaluate(() => window.fixture.backgroundFetches());

test("打开项目时在后台获取一次，更新待拉取数和上次获取时间", async ({
  page,
}) => {
  await openFixture(page, "?remote=3");
  await expect.poll(() => backgroundFetches(page)).toBe(1);
  await expect(page.locator("#behind")).toHaveText("3");
  await expect(fetchButton(page)).toHaveAttribute(
    "title",
    "获取远程更新（上次获取：刚刚）",
  );
  await expect(page.locator("#error")).toBeHidden();
  // A background fetch is not an operation of the user's: nothing is locked meanwhile.
  expect(await page.evaluate(() => window.fixture.calls())).toEqual([]);
});

test("手动获取：转圈、显示正在获取，可以取消，失败时报错", async ({ page }) => {
  await openFixture(page);
  await expect.poll(() => backgroundFetches(page)).toBe(1);
  await page.evaluate(() => {
    window.fixture.setRemoteCommits(2);
    window.fixture.holdNext("fetch_remote");
  });
  await fetchButton(page).click();
  await expect(page.locator("#status")).toHaveText("正在获取…");
  await expect(fetchButton(page)).toHaveClass(/spinning/);
  await expect(fetchButton(page)).toBeDisabled();
  await expect(page.locator("#cancel-operation")).toBeVisible();
  await page.evaluate(() => window.fixture.finishHeld());
  await expect(page.locator("#behind")).toHaveText("2");
  await expect(fetchButton(page)).not.toHaveClass(/spinning/);
  expect(await page.evaluate(() => window.fixture.calls())).toEqual([
    "fetch_remote",
  ]);

  // Cancelled midway: quietly back to normal.
  await page.evaluate(() => window.fixture.holdNext("fetch_remote"));
  await fetchButton(page).click();
  await page.locator("#cancel-operation").click();
  await expect(fetchButton(page)).not.toHaveClass(/spinning/);
  await expect(page.locator("#status")).not.toHaveText("正在获取…");
  await expect(page.locator("#error")).toBeHidden();

  const reason = "获取失败：无法连接远程仓库，请检查网络。";
  await page.evaluate(
    (text) => window.fixture.failNext("fetch_remote", text),
    reason,
  );
  await fetchButton(page).click();
  await expect(page.locator("#error")).toContainText(reason);
});

test("后台获取失败不弹错误，写在按钮提示里；关掉设置就不再自动获取", async ({
  page,
}) => {
  await page.clock.install();
  await openFixture(page);
  await expect.poll(() => backgroundFetches(page)).toBe(1);

  const reason = "自动获取失败：无法连接远程仓库，请检查网络。";
  await page.evaluate(
    (text) => window.fixture.failNext("fetch_in_background", text),
    reason,
  );
  // Not due yet a minute later; due once five minutes have passed.
  await page.clock.fastForward("01:10");
  expect(await backgroundFetches(page)).toBe(1);
  await page.clock.fastForward("05:00");
  await expect.poll(() => backgroundFetches(page)).toBe(2);
  await expect(fetchButton(page)).toHaveAttribute("title", new RegExp(reason));
  await expect(page.locator("#error")).toBeHidden();

  await page.keyboard.press(
    (await page.evaluate(() => navigator.platform)).includes("Mac")
      ? "Meta+,"
      : "Control+,",
  );
  const setting = page.getByRole("checkbox", { name: "自动获取远程更新" });
  await expect(setting).toBeChecked();
  await setting.uncheck();
  await page.keyboard.press("Escape");
  await page.clock.fastForward("12:00");
  expect(await backgroundFetches(page)).toBe(2);
});
