import { test, expect } from "@playwright/test";
import { modifier, openFixture } from "./fixture";

test("超长行在改动和历史里独立翻页，切回普通文件可继续编辑", async ({
  page,
}) => {
  await openFixture(page, "?svn&paged");
  await page.locator('#tree [data-path="main.min.js"]').click();
  const work = page.locator("#working-large");
  await expect(work.locator("article")).toHaveCount(8);
  await expect(page.locator("#save")).toBeHidden();
  await expect(page.locator("#editor .cm-editor")).toHaveCount(0);
  await work.locator(".ld-next").click();
  await expect(work.locator("article.active .ld-old span")).toHaveText("old8");
  await page.keyboard.press("Alt+F5");
  await expect(work.locator("article.active .ld-new span")).toHaveText("new9");
  await page.locator("#history").click();
  const history = page.locator("#commit-large");
  await expect(history.locator("article.active .ld-new span")).toHaveText(
    "new0",
  );
  await history.locator("input[type=number]").fill("3");
  await history.locator("input[type=number]").press("Enter");
  await expect(history.locator("article")).toHaveCount(3);
  await expect(history.locator(".ld-next")).toBeDisabled();
  await page.locator("#changes").click();
  await expect(work.locator("article.active .ld-new span")).toHaveText("new9");
  await page.locator('#tree [data-path="short.txt"]').click();
  await page.locator("#edit-mode").click();
  await expect(page.locator("#editor .cm-content")).toHaveAttribute(
    "contenteditable",
    "true",
  );
  await expect(work).toBeHidden();
});

test("按改动内容筛选，高亮匹配，过期页面不会覆盖新结果", async ({ page }) => {
  await openFixture(page, "?paged");
  await page.locator('#tree [data-path="main.min.js"]').click();
  const work = page.locator("#working-large");
  await page.evaluate(() => window.fixture.holdNext("read_diff_page"));
  await work.locator(".ld-next").click();
  await expect(work).toHaveAttribute("aria-busy", "true");
  await page.keyboard.press((await modifier(page)) + "+f");
  const search = work.locator("input[type=search]");
  await expect(search).toBeFocused();
  await search.fill("needle");
  await expect(work.locator("mark")).toHaveText("needle");
  await page.evaluate(() => window.fixture.finishHeld());
  await expect(work.locator("article")).toHaveCount(1);
  await expect(work.locator("article script")).toHaveCount(0);
  await search.fill("missing");
  await expect(work.locator(".ld-body")).toHaveText("没有匹配的片段");
  await search.fill("");
  await work.locator(".ld-major").check();
  await work.locator(".ld-expand").check();
  await expect(work.locator(".ld-new")).toContainText(
    "const example = needle <script>",
  );
});
