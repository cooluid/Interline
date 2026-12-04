import { test, expect, type Page } from "@playwright/test";
import { openFixture } from "./fixture";

const panel = (page: Page) => page.getByRole("dialog", { name: "分支" });
const options = (page: Page) => panel(page).getByRole("option");
const switched = (page: Page) =>
  page.evaluate(() => window.fixture.lastCall("switch_branch"));

async function openBranches(page: Page) {
  await page.locator("#branch-button").click();
  await expect(panel(page)).toBeVisible();
  await expect(options(page).first()).toBeVisible();
}

test("点分支名列出本地和远程分支，可以查找", async ({ page }) => {
  await openFixture(page);
  await expect(page.locator("#branch-button")).toHaveAttribute(
    "title",
    "切换或新建分支（当前：main）",
  );
  await openBranches(page);
  await expect(
    page.getByRole("searchbox", { name: "查找或新建分支" }),
  ).toBeFocused();
  await expect(panel(page).locator(".menu-heading")).toHaveText([
    "本地分支",
    "远程分支",
  ]);
  // The current branch first, marked; remote branches that have a local one are left out.
  await expect(options(page).locator(".branch-name")).toHaveText([
    "main",
    "feature/login",
    "old-idea",
    "origin/release-1.0",
  ]);
  await expect(options(page).first()).toHaveAttribute("aria-selected", "true");
  await expect(
    panel(page).locator('[data-branch="feature/login"] .branch-meta'),
  ).toContainText("↑2");
  await expect(
    panel(page).locator('[data-branch="old-idea"] .branch-meta'),
  ).toContainText("远程已删除");

  await page.keyboard.type("rel");
  await expect(options(page).locator(".branch-name")).toHaveText([
    "origin/release-1.0",
    "新建分支“rel”",
  ]);
  await page.keyboard.press("Escape");
  await expect(panel(page)).toBeHidden();
  await expect(page.locator("#branch-button")).toBeFocused();
});

test("切换到本地分支、远程分支，或新建分支", async ({ page }) => {
  await openFixture(page);
  await openBranches(page);
  await panel(page).locator('[data-branch="feature/login"]').click();
  await expect(page.locator("#branch")).toHaveText("feature/login");
  expect(await switched(page)).toMatchObject({
    target: { kind: "local", name: "feature/login" },
  });

  // Enter takes the first match, not the offer to create a branch.
  await openBranches(page);
  await page.keyboard.type("release");
  await page.keyboard.press("Enter");
  await expect(page.locator("#branch")).toHaveText("release-1.0");
  expect(await switched(page)).toMatchObject({
    target: { kind: "remote", name: "origin/release-1.0" },
  });

  await openBranches(page);
  await page.keyboard.type("topic/new-thing");
  await options(page).filter({ hasText: "新建分支" }).click();
  await expect(page.locator("#branch")).toHaveText("topic/new-thing");
  expect(await switched(page)).toMatchObject({
    target: { kind: "new", name: "topic/new-thing" },
  });
});

test("有未保存的编辑时先确认，取消就不切换", async ({ page }) => {
  await openFixture(page);
  await page.locator("#edit-mode").click();
  await page.locator(".cm-content").click();
  await page.keyboard.insertText("draft ");
  await expect(page.locator("#status")).toHaveText("尚未保存");
  await page.evaluate(() => window.fixture.answerConfirm(false));
  await openBranches(page);
  await panel(page).locator('[data-branch="feature/login"]').click();
  await expect
    .poll(() => page.evaluate(() => window.fixture.prompts()))
    .toBe(1);
  expect(await switched(page)).toBeUndefined();
  await expect(page.locator("#branch")).toHaveText("main");
  await expect(page.locator("#status")).toHaveText("尚未保存");
});
