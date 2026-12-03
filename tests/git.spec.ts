import { test, expect, type Page } from "@playwright/test";
import { modifier, openFixture } from "./fixture";

const fixture = (page: Page) => ({
  calls: () => page.evaluate(() => window.fixture.calls()),
  last: (command: string) =>
    page.evaluate((c) => window.fixture.lastCall(c), command),
});

test.beforeEach(async ({ page }) => {
  await openFixture(page);
  await expect(page.locator("#branch")).toHaveText("main");
});

test("只提交勾选的文件，提交后清空信息并显示待推送数", async ({ page }) => {
  const panel = page.locator("#commit-panel");
  const commit = page.locator("#commit");
  await expect(panel).toBeVisible();
  await expect(page.locator("#selected-count")).toHaveText("已选 2 / 2");
  await page.getByRole("checkbox", { name: "提交时包含 large.txt" }).uncheck();
  await expect(page.locator("#selected-count")).toHaveText("已选 1 / 2");
  await expect(page.locator("#select-all")).toHaveJSProperty(
    "indeterminate",
    true,
  );
  await expect(commit).toBeDisabled();
  await page.locator("#commit-message").fill("Add short file");
  await expect(commit).toHaveText("提交 1 个文件");
  await commit.click();

  await expect
    .poll(() => fixture(page).last("commit_changes"))
    .toEqual({
      root: "/interline-test",
      paths: ["short.txt"],
      message: "Add short file",
    });
  await expect(page.locator("#commit-message")).toHaveValue("");
  await expect(page.locator('[data-path="short.txt"]')).toHaveCount(0);
  await expect(page.locator('[data-path="large.txt"]')).toBeVisible();
  await expect(page.locator("#selected-count")).toHaveText("已选 0 / 1");
  await expect(page.locator("#ahead")).toHaveText("1");
  await expect(page.locator("#push")).toBeEnabled();
});

test("快捷键提交时先保存打开文件的草稿", async ({ page }) => {
  await page.locator('[data-path="large.txt"]').click();
  await page.locator("#edit-mode").click();
  await page
    .locator(".cm-line")
    .filter({ hasText: /^Line 1$/ })
    .click();
  await page.keyboard.press("End");
  await page.keyboard.insertText(" draft");
  await expect(page.locator("#status")).toHaveText("尚未保存");
  await page.locator("#commit-message").fill("Edit large");
  await page
    .locator("#commit-message")
    .press((await modifier(page)) + "+Enter");
  await expect
    .poll(() => fixture(page).calls())
    .toEqual(["plugin:dialog|message", "save_document", "commit_changes"]);
  expect(await page.evaluate(() => window.fixture.disk("large.txt"))).toMatch(
    /^Line 1 draft\n/,
  );
});

test("取消保存草稿的询问时不提交", async ({ page }) => {
  await page.locator('[data-path="large.txt"]').click();
  await page.locator("#edit-mode").click();
  await page.locator(".cm-content").click();
  await page.keyboard.insertText("x");
  await page.evaluate(() => window.fixture.answerConfirm(false));
  await page.locator("#commit-message").fill("Edit large");
  await page.locator("#commit").click();
  await expect
    .poll(() => page.evaluate(() => window.fixture.prompts()))
    .toBe(1);
  expect(await fixture(page).calls()).toEqual(["plugin:dialog|message"]);
  await expect(page.locator("#commit-message")).toHaveValue("Edit large");
});

test("每个按钮只显示自己的提交数，零值隐藏", async ({ page }) => {
  const push = page.locator("#push"),
    pull = page.locator("#pull");
  const ahead = push.locator("#ahead"),
    behind = pull.locator("#behind");
  await expect(push).toBeDisabled();
  await expect(pull).toBeEnabled();
  await expect(ahead).toBeHidden();
  await expect(behind).toBeHidden();

  await page.evaluate(async () => {
    window.fixture.setBranch({ behind: 3 });
    await window.fixture.changed();
  });
  await expect(behind).toHaveText("3");
  await expect(pull).toHaveAccessibleName(/origin\/main.*3 个/);
  await pull.click();
  await expect(behind).toBeHidden();
  await page.evaluate(async () => {
    window.fixture.setBranch({ ahead: 2 });
    await window.fixture.changed();
  });
  await expect(ahead).toHaveText("2");
  await expect(push).toHaveAccessibleName("推送 2 个提交到 origin/main");
  await push.click();
  await expect(ahead).toBeHidden();
  expect(await fixture(page).calls()).toEqual(["pull_branch", "push_branch"]);
});

test("已分叉时保留两个计数，并解释为什么不能快进", async ({ page }) => {
  await page.evaluate(async () => {
    window.fixture.setBranch({ ahead: 2, behind: 3 });
    await window.fixture.changed();
  });
  await expect(page.locator("#diverged")).toBeVisible();
  await expect(page.locator("#pull #behind")).toHaveText("3");
  await expect(page.locator("#push #ahead")).toHaveText("2");
  for (const action of ["#push", "#pull"]) {
    await expect(page.locator(action)).toBeDisabled();
    await expect(page.locator(action)).toHaveAccessibleName(
      /已分叉.*合并或变基/,
    );
  }
  await page.evaluate(async () => {
    window.fixture.setBranch({ behind: 0 });
    await window.fixture.changed();
  });
  await expect(page.locator("#diverged")).toBeHidden();
  await expect(page.locator("#push")).toBeEnabled();
});

test("有发布目标的新分支明确显示发布操作，发布后回到普通推送", async ({
  page,
}) => {
  await page.evaluate(async () => {
    window.fixture.setBranch({
      upstream: null,
      publication: { remote: "origin" },
    });
    await window.fixture.changed();
  });
  await expect(page.locator("#pull")).toBeDisabled();
  await expect(page.locator("#publish-label")).toBeVisible();
  const push = page.getByRole("button", { name: "发布分支 main 到 origin" });
  await push.click();
  await expect(page.locator("#publish-label")).toBeHidden();
  await expect(page.locator("#push")).toBeDisabled();
  await expect(page.locator("#pull")).toBeEnabled();
  expect(await fixture(page).calls()).toEqual(["push_branch"]);
});

test("分离 HEAD 与没有发布目标分别给出正确提示", async ({ page }) => {
  await page.evaluate(async () => {
    window.fixture.setBranch({ branch: "HEAD (no branch)", upstream: null });
    await window.fixture.changed();
  });
  await expect(page.locator("#branch")).toHaveText("未在分支上");
  await expect(page.locator("#publish-label")).toBeHidden();
  for (const action of ["#pull", "#push"]) {
    await expect(page.locator(action)).toBeDisabled();
    await expect(page.locator(action)).toHaveAccessibleName(/先检出或创建分支/);
  }
  await page.evaluate(async () => {
    window.fixture.setBranch({
      branch: "topic",
      publication: { blocked: "还没有远程仓库" },
    });
    await window.fixture.changed();
  });
  await expect(page.locator("#publish-label")).toBeVisible();
  await expect(page.locator("#push")).toBeDisabled();
  await expect(page.locator("#push")).toHaveAccessibleName(/还没有远程仓库/);
});

test("推送失败时显示原因", async ({ page }) => {
  await page.evaluate(async () => {
    window.fixture.setBranch({ ahead: 1 });
    window.fixture.failNext(
      "push_branch",
      "推送失败：远程有本地还没有的提交，请先拉取。",
    );
    await window.fixture.changed();
  });
  await page.locator("#push").click();
  await expect(page.locator("#error span")).toHaveText(
    "推送失败：远程有本地还没有的提交，请先拉取。",
  );
  await expect(page.locator("#ahead")).toHaveText("1");
});

test("推送进行中锁定其他操作，并可以取消", async ({ page }) => {
  await page.evaluate(async () => {
    window.fixture.setBranch({ ahead: 1 });
    window.fixture.holdNext("push_branch");
    await window.fixture.changed();
  });
  await page.locator("#commit-message").fill("Pending");
  await page.locator("#push").click();
  await expect(page.locator("#status")).toHaveText("正在推送…");
  for (const id of ["#pull", "#push", "#commit", "#open"])
    await expect(page.locator(id)).toBeDisabled();
  await expect(
    page.getByRole("checkbox", { name: "提交时包含 short.txt" }),
  ).toBeDisabled();

  await page.getByRole("button", { name: "取消" }).click();
  await expect(page.locator("#status")).toHaveText("已保存");
  await expect(page.locator("#cancel-operation")).toBeHidden();
  await expect(page.locator("#error")).toBeHidden();
  await expect(page.locator("#ahead")).toHaveText("1");
  await expect(page.locator("#commit")).toBeEnabled();
});

test("放弃改动需要确认，确认后恢复为上次提交的内容", async ({ page }) => {
  await page.locator('[data-path="large.txt"]').click();
  const discard = page.locator("#discard");
  await expect(discard).toHaveAttribute("title", "放弃改动");

  await page.evaluate(() => window.fixture.answerConfirm(false));
  await discard.click();
  await expect
    .poll(() => page.evaluate(() => window.fixture.prompts()))
    .toBe(1);
  expect(await fixture(page).calls()).toEqual(["plugin:dialog|message"]);

  await page.evaluate(() => window.fixture.answerConfirm(true));
  await discard.click();
  await expect
    .poll(() => fixture(page).last("discard_change"))
    .toEqual({ root: "/interline-test", path: "large.txt" });
  await expect(page.locator("#change-label")).toBeHidden();
  await expect(discard).toBeHidden();
  await expect(page.locator('[data-path="large.txt"]')).toHaveCount(0);
});

test("放弃改动同时丢掉该文件未保存的草稿", async ({ page }) => {
  await page.locator('[data-path="large.txt"]').click();
  await page.locator("#edit-mode").click();
  await page
    .locator(".cm-line")
    .filter({ hasText: /^Line 1$/ })
    .click();
  await page.keyboard.press("End");
  await page.keyboard.insertText(" draft");
  await expect(page.locator("#status")).toHaveText("尚未保存");
  await page.locator("#discard").click();
  await expect(page.locator(".cm-line").first()).toHaveText("Line 1");
  await expect(page.locator("#status")).toHaveText("已保存");
  await expect(page.locator("#conflict")).toBeHidden();
});

test("删除新文件后关闭它", async ({ page }) => {
  await page.locator('[data-path="short.txt"]').click();
  await expect(page.locator("#discard")).toHaveAttribute("title", "删除新文件");
  await page.locator("#discard").click();
  await expect(page.locator("#no-file")).toBeVisible();
  await expect(page.locator("#filename")).toHaveText("");
});

test("空格键在改动树里切换勾选", async ({ page }) => {
  const row = page.locator('[data-path="short.txt"]');
  await row.focus();
  await page.keyboard.press(" ");
  await expect(page.locator("#selected-count")).toHaveText("已选 1 / 2");
  await expect(row).toBeFocused();
});
