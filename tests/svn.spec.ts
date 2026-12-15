import { test, expect, type Page } from "@playwright/test";
import { openFixture } from "./fixture";

const last = (page: Page, command: string) =>
  page.evaluate((c) => window.fixture.lastCall(c), command);
const calls = (page: Page) => page.evaluate(() => window.fixture.calls());

test.beforeEach(async ({ page }) => {
  await openFixture(page, "?svn");
  await expect(page.locator("#branch")).toHaveText("trunk · r42");
});

test("SVN 工作副本显示工作副本的位置和更新按钮，可读历史，没有分支和推送", async ({
  page,
}) => {
  const switcher = page.locator("#branch-button");
  await expect(switcher).toBeDisabled();
  await expect(switcher).toHaveAttribute(
    "title",
    "SVN 工作副本：https://svn.example/repo/trunk\n版本 r42",
  );
  await expect(page.locator("#changes")).toHaveClass(/active/);
  await expect(page.locator("#history")).toBeEnabled();
  for (const id of ["#push", "#pull", "#fetch", "#diverged", "#publish-label"])
    await expect(page.locator(id)).toBeHidden();
  const update = page.locator("#update");
  await expect(update).toBeVisible();
  await expect(update).toHaveAccessibleName(
    "从服务器更新工作副本（svn update）",
  );
});

test("还没加入版本控制的文件列出来，但默认不勾选", async ({ page }) => {
  await expect(page.locator("#selected-count")).toHaveText("已选 4 / 5");
  const unversioned = page.getByRole("checkbox", {
    name: "提交时包含 notes/todo.txt",
  });
  await expect(unversioned).not.toBeChecked();
  await expect(
    page.locator('[data-path="notes/todo.txt"] .tree-badge'),
  ).toHaveAttribute("title", /还没有加入版本控制/);
  await page.locator('[data-path="notes/todo.txt"]').click();
  await expect(page.locator("#change-label")).toHaveText("未受控");
  await unversioned.check();
  await expect(page.locator("#selected-count")).toHaveText("已选 5 / 5");
  // Still chosen after the next refresh.
  await page.evaluate(() => window.fixture.changed());
  await expect(page.locator("#selected-count")).toHaveText("已选 5 / 5");
  await expect(unversioned).toBeChecked();
});

test("整体移动的文件夹里的文件一起勾选、一起提交", async ({ page }) => {
  const first = page.getByRole("checkbox", { name: "提交时包含 lib/a.ts" });
  const second = page.getByRole("checkbox", { name: "提交时包含 lib/b.ts" });
  await first.uncheck();
  await expect(second).not.toBeChecked();
  await expect(page.locator("#selected-count")).toHaveText("已选 2 / 5");
  await page
    .getByRole("checkbox", { name: "提交时包含 notes/todo.txt" })
    .check();
  await page.locator("#commit-message").fill("Add notes");
  await page.locator("#commit").click();
  await expect
    .poll(() => last(page, "commit_changes"))
    .toEqual({
      root: "/interline-test",
      paths: ["short.txt", "large.txt", "notes/todo.txt"],
      message: "Add notes",
    });
  await expect(page.locator('[data-path="lib/a.ts"]')).toBeVisible();
  await expect(page.locator('[data-path="notes/todo.txt"]')).toHaveCount(0);
});

test("放弃整体移动的文件夹里的一个文件时，一并放弃整个文件夹", async ({
  page,
}) => {
  await page.locator('[data-path="lib/a.ts"]').click();
  await expect(page.locator("#change-label")).toHaveText("重命名");
  await page.locator("#discard").click();
  await expect
    .poll(() => last(page, "discard_changes"))
    .toEqual({ root: "/interline-test", paths: ["lib/a.ts", "lib/b.ts"] });
  const prompt = await page.evaluate(() => window.fixture.lastPrompt());
  expect(prompt).toContain("lib/a.ts");
  expect(prompt).toContain("lib/b.ts");
  await expect(page.locator('[data-path="lib/b.ts"]')).toHaveCount(0);
});

test("更新工作副本，冲突时给出提示", async ({ page }) => {
  await page.locator("#update").click();
  await expect(page.locator("#branch")).toHaveText("trunk · r43");
  await page.evaluate(() =>
    window.fixture.warnNext(
      "update_working_copy",
      "更新完成，但有 1 项冲突。在改动列表中选择冲突项即可处理。",
    ),
  );
  await page.locator("#update").click();
  await expect(page.locator("#error span")).toHaveText(/1 项冲突/);
  expect(await calls(page)).toEqual([
    "update_working_copy",
    "update_working_copy",
  ]);
});

test("Git 项目不显示更新按钮", async ({ page }) => {
  await openFixture(page);
  await expect(page.locator("#branch")).toHaveText("main");
  await expect(page.locator("#update")).toBeHidden();
  await expect(page.locator("#pull")).toBeVisible();
  await expect(page.locator("#history")).toBeEnabled();
});

test("更新前可以保留草稿取消，也可以先保存再更新", async ({ page }) => {
  await expect(page.locator("#commit")).toHaveText("提交 4 个文件到服务器");
  await page.locator('[data-path="large.txt"]').click();
  await page.locator("#edit-mode").click();
  await page
    .locator(".cm-line")
    .filter({ hasText: /^Line 1$/ })
    .click();
  await page.keyboard.press("End");
  await page.keyboard.insertText(" draft");
  await page.evaluate(() => window.fixture.answerConfirm(false));
  await page.locator("#update").click();
  await expect.poll(() => calls(page)).toEqual(["plugin:dialog|message"]);
  await expect(page.locator("#status")).toHaveText("尚未保存");
  await page.evaluate(() => window.fixture.answerConfirm(true));
  await page.locator("#update").click();
  await expect(page.locator("#branch")).toHaveText("trunk · r43");
  expect(await calls(page)).toEqual([
    "plugin:dialog|message",
    "plugin:dialog|message",
    "save_document",
    "update_working_copy",
  ]);
  expect(await page.evaluate(() => window.fixture.disk("large.txt"))).toMatch(
    /^Line 1 draft\n/,
  );
});

test("刷新后整组保持取消勾选，冲突会锁定整组的提交和放弃", async ({ page }) => {
  const first = page.getByRole("checkbox", { name: "提交时包含 lib/a.ts" });
  await first.uncheck();
  await page.evaluate(() => {
    window.fixture.setChange("lib/c.ts", {
      status: "A",
      oldPath: null,
      group: "lib",
    });
    return window.fixture.changed();
  });
  await expect(page.locator("#selected-count")).toHaveText("已选 2 / 6");
  const added = page.getByRole("checkbox", { name: "提交时包含 lib/c.ts" });
  await expect(added).not.toBeChecked();
  await added.check();
  await page.evaluate(() => {
    window.fixture.setChange("lib/b.ts", {
      status: "U",
      oldPath: null,
      group: "lib",
    });
    return window.fixture.changed();
  });
  await expect(first).toBeDisabled();
  await expect(first).toHaveAttribute("title", /冲突/);
  await expect(page.locator("#selected-count")).toHaveText("已选 2 / 3");
  await page.locator('[data-path="lib/a.ts"]').click();
  await expect(page.locator("#discard")).toBeHidden();
});

test("历史显示修订号，复用文件对照和图片视图", async ({ page }) => {
  await page.locator("#history").click();
  await expect(page.locator("#commit-meta")).toContainText("r260");
  await expect(page.locator("#commit-meta")).toContainText("对照版本 r259");
  await expect(page.locator("#commit-images")).toBeVisible();
  await page.locator('#commit-files [data-path="src/app.ts"]').click();
  await expect(page.locator("#commit-editor .cm-content")).toHaveAttribute(
    "contenteditable",
    "false",
  );
  await page.locator('.commit-row[data-hash="r259"]').click();
  await expect(page.locator("#commit-meta")).toContainText("r258");
  await expect(page.locator("#properties")).toBeVisible();
});

test("修改、删除和恢复目录属性，提交只带勾选项", async ({ page }) => {
  await openFixture(page, "?svn&props");
  await page.locator('[data-path="assets/"]').click();
  await expect(page.locator("#property-path")).toHaveValue("assets");
  await expect(page.locator("#property-base")).toHaveValue("*.tmp\n");
  await expect(page.locator("#property-value")).toHaveValue("*.tmp\n*.o\n");
  await page.locator("#property-revert").click();
  await expect(page.locator("#property-value")).toHaveValue("*.tmp\n");
  await page.locator("#property-delete").click();
  await expect(page.locator("#property-value")).toHaveValue("");
  await page.locator("#property-add").click();
  await page.locator("#property-name").fill("custom:tag");
  await page.locator("#property-value").fill("名称 & 值");
  await page.locator("#property-apply").click();
  await expect(page.locator("#property-list")).toContainText("custom:tag");
  await page.locator("#property-close").click();
  await page.locator("#select-all").check();
  await page.locator("#select-all").uncheck();
  await page.getByRole("checkbox", { name: "提交时包含 assets/" }).check();
  await page.locator("#commit-message").fill("props");
  await page.locator("#commit").click();
  await expect
    .poll(() => last(page, "commit_changes"))
    .toEqual({ root: "/interline-test", paths: ["assets/"], message: "props" });
  await expect(page.locator('[data-path="large.txt"]')).toBeVisible();
});

test("可视化合并逐段选择，取消不写磁盘，确认后恢复可提交状态", async ({
  page,
}) => {
  await page.evaluate(() => {
    window.fixture.setChange("large.txt", { status: "U", oldPath: null });
    return window.fixture.changed();
  });
  const box = page.getByRole("checkbox", { name: "提交时包含 large.txt" });
  await expect(box).toBeDisabled();
  const victim = page.locator('[data-path="large.txt"]');
  await victim.click();
  await expect(page.locator("#merge-next")).toContainText("剩余 2");
  await expect(page.locator("#resolve-apply")).toBeDisabled();
  await page.locator("#resolve-cancel").click();
  await expect(page.locator("#resolve-dialog")).toBeHidden();
  expect(await calls(page)).not.toContain("resolve_conflict");
  await victim.click();
  await page.locator("#merge-left").click();
  await expect(page.locator("#merge-next")).toContainText("剩余 1");
  await page.locator("#merge-right").click();
  await expect(page.locator("#resolve-apply")).toBeEnabled();
  await page.locator("#resolve-apply").click();
  await expect(box).toBeEnabled();
  expect(await last(page, "resolve_conflict")).toEqual({
    root: "/interline-test",
    path: "large.txt",
    stamp: "version1",
    resolution: { choice: "merge", result: "local\nshared\nright\n" },
  });
});

test("历史按需翻页，同一修订的文件对照只读一次", async ({ page }) => {
  await page.locator("#history").click();
  const file = page.locator('#commit-files [data-path="src/app.ts"]');
  const reads = () => page.evaluate(() => window.fixture.historyReads());
  await file.click();
  await expect(page.locator("#commit-editor .cm-content")).toBeVisible();
  await page.locator('#commit-files [data-path="art/logo.png"]').click();
  await file.click();
  await expect(page.locator("#commit-editor .cm-content")).toBeVisible();
  expect(await reads()).toEqual({ pages: [null], documents: 1 });
  await page
    .locator("#tree-area")
    .evaluate((el) => (el.scrollTop = el.scrollHeight));
  await expect.poll(async () => (await reads()).pages).toEqual([null, "r229"]);
  await page.locator('.commit-row[data-hash="r228"]').click();
  await expect(page.locator("#commit-meta")).toContainText("r228");
  await file.click();
  await expect.poll(async () => (await reads()).documents).toBe(2);
});
