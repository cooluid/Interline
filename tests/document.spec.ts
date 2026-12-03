import { test, expect, type Page } from "@playwright/test";
import { modifier, openFixture } from "./fixture";

async function openFile(page: Page, name: string) {
  await page.getByRole("button", { name: "全部文件", exact: true }).click();
  await page.getByRole("treeitem", { name }).click();
  await expect(page.locator("#filename")).toHaveText(name);
}

async function editFirstLine(page: Page) {
  await page
    .locator(".cm-line")
    .filter({ hasText: /^Line 1$/ })
    .click();
  await page.keyboard.press("End");
  await page.keyboard.insertText(" edited");
  await expect(page.locator("#status")).toHaveText("尚未保存");
}

test.beforeEach(async ({ page }) => {
  await openFixture(page);
  await expect(page.locator("#branch")).toHaveText("main");
});

test("保存写入当前文本，并回到已同步状态", async ({ page }) => {
  await openFile(page, "example.txt");
  await editFirstLine(page);
  await expect(page.locator("#save")).toBeEnabled();
  await page.keyboard.press((await modifier(page)) + "+s");
  await expect(page.locator("#status")).toHaveText("已保存");
  await expect(page.locator("#save")).toBeDisabled();
  const saved = await page.evaluate(() => window.fixture.disk("example.txt"));
  expect(saved).toMatch(/^Line 1 edited\nLine 2\n/);
});

test("没有编辑时，磁盘改动直接载入", async ({ page }) => {
  await openFile(page, "example.txt");
  await page.evaluate(async () => {
    window.fixture.setDisk("example.txt", "Line 1 from disk\nLine 2");
    await window.fixture.changed();
  });
  await expect(page.locator(".cm-line").first()).toHaveText("Line 1 from disk");
  await expect(page.locator("#conflict")).toBeHidden();
  await expect(page.locator("#status")).toHaveText("已保存");
});

test("刷新时文件没变就不再重新读取", async ({ page }) => {
  await openFile(page, "example.txt");
  const reads = () => page.evaluate(() => window.fixture.documentReads());
  await expect(page.locator(".cm-line").first()).toHaveText("Line 1");
  // Opening the project refreshes a few times; count from when that has settled.
  await page.waitForTimeout(400);
  const before = await reads();
  // A file event elsewhere, or the window coming back: the open file is unchanged.
  await page.evaluate(() => window.fixture.changed());
  await expect
    .poll(async () => (await reads()).unchanged)
    .toBeGreaterThan(before.unchanged);
  expect((await reads()).full).toBe(before.full);
  await page.evaluate(async () => {
    window.fixture.setDisk("example.txt", "Edited elsewhere\n");
    await window.fixture.changed();
  });
  await expect(page.locator(".cm-line").first()).toHaveText("Edited elsewhere");
  expect((await reads()).full).toBe(before.full + 1);
});

test("有草稿时磁盘被改：保留草稿、提示冲突，确认后才重新载入", async ({
  page,
}) => {
  await openFile(page, "example.txt");
  await editFirstLine(page);
  await page.evaluate(async () => {
    window.fixture.setDisk("example.txt", "Changed on disk\n");
    await window.fixture.changed();
  });
  const conflict = page.locator("#conflict");
  const draft = page.locator(".cm-line").filter({ hasText: /^Line 1 edited$/ });
  await expect(conflict).toBeVisible();
  await expect(page.locator("#status")).toHaveText("磁盘内容已变化");
  await expect(page.locator("#save")).toBeDisabled();
  await expect(draft).toBeVisible();

  await page.evaluate(() => window.fixture.answerConfirm(false));
  await page.getByRole("button", { name: "重新载入" }).click();
  await expect
    .poll(() => page.evaluate(() => window.fixture.prompts()))
    .toBe(1);
  await expect(conflict).toBeVisible();
  await expect(draft).toBeVisible();

  await page.evaluate(() => window.fixture.answerConfirm(true));
  await page.getByRole("button", { name: "重新载入" }).click();
  await expect(conflict).toBeHidden();
  await expect(page.locator(".cm-line").first()).toHaveText("Changed on disk");
  await expect(page.locator("#status")).toHaveText("已保存");
});

test("磁盘在刷新前已变化时，保存被拒绝并显示原因", async ({ page }) => {
  await openFile(page, "example.txt");
  await editFirstLine(page);
  await page.evaluate(() => window.fixture.setDisk("example.txt", "other"));
  await page.keyboard.press((await modifier(page)) + "+s");
  await expect(page.locator("#error")).toBeVisible();
  await expect(page.locator("#error span")).toHaveText(/磁盘上的文件已变化/);
  expect(await page.evaluate(() => window.fixture.disk("example.txt"))).toBe(
    "other",
  );
});

test("超过大小上限的文件只显示提示", async ({ page }) => {
  await openFile(page, "huge.log");
  await expect(page.locator("#file-info")).toBeVisible();
  await expect(page.locator("#file-info")).toContainText("文本文件");
  await expect(page.locator("#file-info")).toContainText("10 MB");
  await expect(page.locator("#editor")).toBeHidden();
  await expect(page.locator("#file-tools")).toBeHidden();
});
