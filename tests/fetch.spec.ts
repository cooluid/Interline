import { test, expect, type Page } from "@playwright/test";
import { openFixture } from "./fixture";

const fetchButton = (page: Page) => page.locator("#fetch");
const remoteChecks = (page: Page) =>
  page.evaluate(() => window.fixture.remoteChecks());

test("后台只提示远端变化，手动获取才显示准确的提交数", async ({ page }) => {
  await openFixture(page, "?remote=3");
  await expect(page.locator("#behind")).toHaveText("●");
  await expect(page.locator("#pull")).toHaveAccessibleName(/远端分支有变化/);
  await expect(fetchButton(page)).toHaveAttribute("title", /还没有获取过/);
  expect(await page.evaluate(() => window.fixture.calls())).toEqual([]);
  await fetchButton(page).click();
  await expect(page.locator("#behind")).toHaveText("3");
  await expect(fetchButton(page)).toHaveAttribute(
    "title",
    "获取远程更新（上次获取：刚刚）",
  );
  expect(await page.evaluate(() => window.fixture.calls())).toEqual([
    "fetch_remote",
  ]);
});

test("后台发现变化后可以直接拉取，随后清掉圆点", async ({ page }) => {
  await openFixture(page, "?remote=3");
  await expect(page.locator("#behind")).toHaveText("●");
  await page.locator("#pull").click();
  await expect(page.locator("#behind")).toBeHidden();
  expect(await page.evaluate(() => window.fixture.calls())).toEqual([
    "pull_branch",
  ]);
});

test("切换到无上游分支就清掉旧提示，仍可手动获取", async ({ page }) => {
  await openFixture(page, "?remote=3");
  await expect(page.locator("#behind")).toHaveText("●");
  await page.evaluate(async () => {
    window.fixture.setBranch({
      branch: "topic",
      upstream: null,
      publication: { remote: "origin" },
    });
    await window.fixture.changed();
  });
  await expect(page.locator("#behind")).toBeHidden();
  await expect(fetchButton(page)).toBeEnabled();
  expect(await remoteChecks(page)).toBe(1);
});

test("手动获取：转圈、显示正在获取，可以取消，失败时报错", async ({ page }) => {
  await openFixture(page);
  await expect.poll(() => remoteChecks(page)).toBe(1);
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

test("后台检查失败不弹错误，写在按钮提示里；关掉设置就不再自动检查", async ({
  page,
}) => {
  await page.clock.install();
  await openFixture(page);
  await expect.poll(() => remoteChecks(page)).toBe(1);

  const reason = "自动检查失败：无法连接远程仓库，请检查网络。";
  await page.evaluate(
    (text) => window.fixture.failNext("check_upstream", text),
    reason,
  );
  // Not due yet a minute later; due once five minutes have passed.
  await page.clock.fastForward("01:10");
  expect(await remoteChecks(page)).toBe(1);
  await page.clock.fastForward("05:00");
  await expect.poll(() => remoteChecks(page)).toBe(2);
  await expect(fetchButton(page)).toHaveAttribute("title", new RegExp(reason));
  await expect(page.locator("#error")).toBeHidden();

  await page.keyboard.press(
    (await page.evaluate(() => navigator.platform)).includes("Mac")
      ? "Meta+,"
      : "Control+,",
  );
  const setting = page.getByRole("checkbox", { name: "自动检查远程更新" });
  await expect(setting).toBeChecked();
  await setting.uncheck();
  await page.keyboard.press("Escape");
  await page.clock.fastForward("12:00");
  expect(await remoteChecks(page)).toBe(2);
});
