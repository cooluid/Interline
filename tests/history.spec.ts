import { test, expect, type Page } from "@playwright/test";
import { openFixture } from "./fixture";

const list = (page: Page) => page.getByRole("listbox", { name: "提交历史" });
const rows = (page: Page) => list(page).getByRole("option");
const files = (page: Page) => page.locator("#commit-files");

async function openHistory(page: Page) {
  await openFixture(page);
  await page.getByRole("button", { name: "历史", exact: true }).click();
  await expect(rows(page).first()).toBeVisible();
}

test("历史列出提交，选中的提交显示说明、文件和改动", async ({ page }) => {
  await openHistory(page);
  const first = rows(page).first();
  await expect(first.locator(".commit-subject")).toHaveText(
    "Add the history view",
  );
  await expect(first.getByRole("img", { name: "尚未推送" })).toBeVisible();
  await expect(first.locator(".commit-ref")).toHaveText("main");
  await expect(rows(page).nth(1).locator(".commit-ref")).toHaveText([
    "origin/main",
    "v1.0",
  ]);
  // Fewer rows than commits are in the page.
  expect(await rows(page).count()).toBeLessThan(80);

  // The newest commit is chosen to begin with.
  await expect(first).toHaveAttribute("aria-selected", "true");
  await expect(page.locator("#commit-title")).toHaveText(
    "Add the history view",
  );
  await expect(page.locator("#commit-body")).toHaveText(
    "Why add the history view.",
  );
  await expect(page.locator("#commit-meta")).toContainText("Ada");
  await expect(page.locator("#commit-meta")).toContainText("000000000000");
  await expect(page.locator("#commit-count")).toHaveText("6 个文件改动");
  await expect(page.locator("#file-tools")).toBeHidden();
  await expect(page.locator("#commit-panel")).toBeHidden();
  await expect(page.locator("#status")).toHaveText("提交历史");

  // Its first file is a picture: shown side by side.
  await expect(page.locator("#commit-file")).toHaveText("art/logo.png");
  await expect(page.locator("#commit-images figure")).toHaveCount(2);

  await files(page).locator('[data-path="src/app.ts"]').click();
  await expect(page.locator("#commit-file")).toHaveText("src/app.ts");
  await expect(
    page.locator("#commit-editor .cm-changedLine").first(),
  ).toBeVisible();
  await expect(page.locator("#commit-editor .cm-content")).toContainText(
    "export { answer };",
  );

  await files(page).locator('[data-path="src/renamed.ts"]').click();
  await expect(page.locator("#commit-file")).toHaveText(
    "src/original.ts → src/renamed.ts",
  );

  await files(page).locator('[data-path="bin/tool"]').click();
  const info = page.locator("#commit-info");
  await expect(info.locator("dl")).toHaveText("改动前1 KB改动后2 KB (+1 KB)");
  // A file as it was in a commit is not in the Finder.
  await expect(info.getByRole("button")).toHaveCount(0);

  await files(page).locator('[data-path="old.txt"]').click();
  await expect(page.locator("#commit-editor .cm-deletedChunk")).toContainText(
    "gone",
  );

  // Back to the changes: the document is as it was.
  await page.getByRole("button", { name: /^改动/ }).first().click();
  await expect(page.locator("#history-view")).toBeHidden();
  await expect(page.locator("#document")).toBeVisible();
});

test("方向键在提交间移动；滚到底读下一页", async ({ page }) => {
  await openHistory(page);
  await rows(page).first().focus();
  await page.keyboard.press("ArrowDown");
  await expect(rows(page).nth(1)).toHaveAttribute("aria-selected", "true");
  await expect(page.locator("#commit-title")).toHaveText("Commit 259");
  await expect(rows(page).nth(1)).toBeFocused();

  const area = page.locator("#tree-area");
  for (let i = 0; i < 6; i++) {
    await area.evaluate((node) => (node.scrollTop = node.scrollHeight));
    await page.waitForTimeout(50);
  }
  const last = list(page).locator(".commit-subject", { hasText: /^Commit 1$/ });
  await expect(last).toBeVisible();
  await last.click();
  await expect(page.locator("#commit-title")).toHaveText("Commit 1");
  // The first commit has no parent: its file is all new.
  await expect(page.locator("#commit-meta")).not.toContainText("父提交");
  await expect(page.locator("#commit-file")).toHaveText("README.md");
});

test("提交以后，历史的最上面是新的提交", async ({ page }) => {
  await openFixture(page);
  await page.locator("#commit-message").fill("Write the history tests");
  await page.locator("#commit").click();
  await expect(page.locator("#commit-message")).toHaveValue("");
  await page.getByRole("button", { name: "历史", exact: true }).click();
  await expect(rows(page).first().locator(".commit-subject")).toHaveText(
    "Write the history tests",
  );
  await expect(page.locator("#commit-title")).toHaveText(
    "Write the history tests",
  );
});

test("推送不改变 HEAD 也会刷新远程标记，保留当前对照", async ({ page }) => {
  await openHistory(page);
  await page.evaluate(async () => {
    window.fixture.aheadBy(250);
    await window.fixture.changed();
  });
  const area = page.locator("#tree-area");
  await area.evaluate((el) => (el.scrollTop = el.scrollHeight));
  await expect
    .poll(() => page.evaluate(() => window.fixture.historyReads().pages.length))
    .toBeGreaterThanOrEqual(2);
  await area.evaluate((el) => (el.scrollTop = el.scrollHeight));
  const previous = rows(page).filter({
    has: page.locator(".commit-subject", { hasText: /^Commit 10$/ }),
  });
  await expect(previous.locator(".commit-ref")).toHaveText("origin/main");
  await previous.click();
  await files(page).locator('[data-path="src/app.ts"]').click();
  await expect(page.locator("#commit-file")).toHaveText("src/app.ts");
  await page.locator("#push").click();
  await expect(previous.locator(".commit-ref")).toHaveCount(0);
  await expect(previous).toHaveAttribute("aria-selected", "true");
  await area.evaluate((el) => (el.scrollTop = 0));
  const top = rows(page).first();
  await expect(top.locator(".commit-unpushed")).toHaveCount(0);
  await expect(top.locator(".commit-ref")).toHaveText(["main", "origin/main"]);
  await expect(rows(page).nth(1).locator(".commit-ref")).toHaveText("v1.0");
  await expect(page.locator("#commit-file")).toHaveText("src/app.ts");
});
