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
    "hotfix",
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
  // A remote branch's name, short or in full, picks that branch; it is not made anew.
  for (const name of ["release-1.0", "origin/release-1.0"]) {
    await page.getByRole("searchbox").fill(name);
    await expect(options(page).locator(".branch-name")).toHaveText([
      "origin/release-1.0",
    ]);
  }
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

test("切换会覆盖未提交的改动时，可以把改动留在当前分支，切回来再恢复", async ({
  page,
}) => {
  await openFixture(page);
  const changed = page.getByRole("treeitem", { name: "large.txt" });
  await expect(changed).toBeVisible();
  await page.evaluate(() =>
    window.fixture.blockSwitch(["large.txt", "short.txt"]),
  );
  await openBranches(page);
  await panel(page).locator('[data-branch="feature/login"]').click();
  await expect(page.locator("#branch")).toHaveText("feature/login");
  expect(await page.evaluate(() => window.fixture.prompts())).toBe(1);
  const question = await page.evaluate(() => window.fixture.lastPrompt());
  expect(question).toContain(
    "切换到 feature/login 会覆盖这些文件里尚未提交的改动：\n· large.txt\n· short.txt",
  );
  expect(question).toContain("留在 main 上");
  expect(await switched(page)).toMatchObject({
    target: { kind: "local", name: "feature/login" },
    leave: true,
  });
  await expect(changed).toBeHidden();

  // The branch shows that changes wait on it; switching back brings them, without asking.
  await openBranches(page);
  await expect(
    panel(page).locator('[data-branch="main"] .branch-meta'),
  ).toContainText("留有改动");
  await panel(page).locator('[data-branch="main"]').click();
  await expect(page.locator("#branch")).toHaveText("main");
  await expect(changed).toBeVisible();
  expect(await page.evaluate(() => window.fixture.prompts())).toBe(1);
  expect(await switched(page)).toMatchObject({ leave: false });
});

test("不愿留下改动就不切换", async ({ page }) => {
  await openFixture(page);
  await page.evaluate(() => {
    window.fixture.blockSwitch(["large.txt"]);
    window.fixture.answerConfirm(false);
  });
  await openBranches(page);
  await panel(page).locator('[data-branch="feature/login"]').click();
  await expect
    .poll(() => page.evaluate(() => window.fixture.prompts()))
    .toBe(1);
  expect(
    (await page.evaluate(() => window.fixture.calls())).filter(
      (command) => command === "switch_branch",
    ),
  ).toHaveLength(1);
  await expect(page.locator("#branch")).toHaveText("main");
  await expect(page.getByRole("treeitem", { name: "large.txt" })).toBeVisible();
});

test("留下的改动没能恢复时说明原因", async ({ page }) => {
  await openFixture(page);
  const kept =
    "留在 feature/login 上的改动没有恢复：分支在那之后有了新的提交。";
  await page.evaluate(
    (message) => window.fixture.warnNext("switch_branch", message),
    kept,
  );
  await openBranches(page);
  await panel(page).locator('[data-branch="feature/login"]').click();
  await expect(page.locator("#branch")).toHaveText("feature/login");
  await expect(page.locator("#error")).toContainText(kept);
});

test("分支太多时说明只列出了一部分", async ({ page }) => {
  await openFixture(page);
  await page.evaluate(() => window.fixture.truncateBranches());
  await openBranches(page);
  const note = panel(page).locator(".branch-note");
  await expect(note).toHaveText("分支太多，只列出了最近有提交的一部分。");
  // Also when nothing listed matches, since the branch may be among those left out.
  await page.keyboard.type("zzz");
  await expect(note).toHaveText(["分支太多，只列出了最近有提交的一部分。"]);
  await expect(options(page)).toHaveText(["新建分支“zzz”"]);
});

test("在另一个工作树里检出的分支，点一下打开那个文件夹", async ({ page }) => {
  await openFixture(page);
  await openBranches(page);
  const hotfix = panel(page).locator('[data-branch="hotfix"]');
  await expect(hotfix.locator(".branch-meta")).toContainText("在另一个工作树");
  await expect(hotfix).toHaveAttribute(
    "title",
    /已在另一个工作树中检出：\/work\/demo-hotfix/,
  );
  await hotfix.click();
  await expect(panel(page)).toBeHidden();
  expect(
    await page.evaluate(() => window.fixture.lastCall("new_window")),
  ).toEqual({ path: "/work/demo-hotfix" });
  expect(await switched(page)).toBeUndefined();
  await expect(page.locator("#branch")).toHaveText("main");
});

test("工作树文件夹已经不在时，确认后清理记录再切换", async ({ page }) => {
  await openFixture(page);
  await page.evaluate(() => {
    window.fixture.loseWorktree("hotfix");
    window.fixture.answerConfirm(false);
  });
  await openBranches(page);
  const hotfix = panel(page).locator('[data-branch="hotfix"]');
  await expect(hotfix.locator(".branch-meta")).toContainText(
    "工作树文件夹已不存在",
  );
  await hotfix.click();
  await expect
    .poll(() => page.evaluate(() => window.fixture.prompts()))
    .toBe(1);
  expect(await page.evaluate(() => window.fixture.lastPrompt())).toContain(
    "/work/demo-hotfix",
  );
  expect(await page.evaluate(() => window.fixture.calls())).not.toContain(
    "prune_worktrees",
  );
  await expect(page.locator("#branch")).toHaveText("main");

  await page.evaluate(() => window.fixture.answerConfirm(true));
  await openBranches(page);
  await hotfix.click();
  await expect(page.locator("#branch")).toHaveText("hotfix");
  const calls = await page.evaluate(() => window.fixture.calls());
  expect(calls.slice(-2)).toEqual(["prune_worktrees", "switch_branch"]);
  expect(calls).not.toContain("new_window");
});

test("切换受阻后取消，保留等待期间新增的编辑", async ({ page }) => {
  await openFixture(page);
  await page.locator("#edit-mode").click();
  await page.evaluate(() => {
    window.fixture.holdNext("switch_branch");
    window.fixture.blockSwitch(["large.txt"]);
    window.fixture.answerConfirm(false);
  });
  await openBranches(page);
  await panel(page).locator('[data-branch="feature/login"]').click();
  await expect(page.locator("#status")).toHaveText("正在切换分支…");
  await page.locator("#editor .cm-line").first().click();
  await page.keyboard.insertText("pending");
  await page.evaluate(() => window.fixture.finishHeld());
  await expect
    .poll(() => page.evaluate(() => window.fixture.prompts()))
    .toBe(1);
  await expect(page.locator("#branch")).toHaveText("main");
  await expect(page.locator("#status")).toHaveText("尚未保存");
  await expect(page.locator("#editor .cm-content")).toContainText("pending");
});

test("切换完成只放弃确认过的草稿", async ({ page }) => {
  await openFixture(page);
  await page.locator("#edit-mode").click();
  const line = page.locator("#editor .cm-line").first();
  await line.click();
  await page.keyboard.insertText("before");
  await page.evaluate(() => window.fixture.holdNext("switch_branch"));
  await openBranches(page);
  await panel(page).locator('[data-branch="feature/login"]').click();
  await expect(page.locator("#status")).toHaveText("正在切换分支…");
  await line.click();
  await page.keyboard.press("End");
  await page.keyboard.insertText("after");
  await page.evaluate(() => window.fixture.finishHeld());
  await expect(page.locator("#branch")).toHaveText("feature/login");
  await expect(page.locator("#status")).toHaveText("尚未保存");
  await expect(line).toContainText("after");
});
