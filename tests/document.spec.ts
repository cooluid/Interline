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
  // One line across the top, not a panel taking room from the editor.
  expect((await conflict.boundingBox())!.height).toBeLessThan(60);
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
  await expect(page.locator("#view-modes")).toBeHidden();
  await expect(page.locator("#save")).toBeHidden();
  // A code editor can still open it.
  await expect(page.locator("#open-external")).toBeVisible();
});

test("Git LFS 没有提交时内容的文件：直接看当前内容，并说明原因", async ({
  page,
}) => {
  await openFixture(page);
  await page.evaluate(async () => {
    window.fixture.setLfsElsewhere("large.txt");
    await window.fixture.changed();
  });
  await page.locator('[data-path="large.txt"]').click();
  await expect(page.locator("#lfs-notice")).toBeVisible();
  await expect(page.locator("#lfs-notice")).toContainText("Git LFS");
  await expect(page.locator("#diff-mode")).toBeHidden();
  await expect(page.locator("#edit-mode")).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(page.locator(".cm-line").first()).toHaveText("Line 1");
  // Another file has nothing to say about LFS.
  await page.locator('[data-path="short.txt"]').click();
  await expect(page.locator("#lfs-notice")).toBeHidden();
});

test("保存时保留文件原来的换行方式", async ({ page }) => {
  await openFixture(page);
  await page.evaluate(() => {
    window.fixture.setDisk("windows.txt", "Line 1\r\nLine 2\r\n");
    window.fixture.setDisk("mixed.txt", "Line 1\r\nLine 2\nLine 3\n");
  });
  for (const [name, expected] of [
    ["windows.txt", "Line 1\r\nLine 2 edited\r\n"],
    // Not every line ends in CRLF: lines end in line feeds, and the rest stays as it was.
    ["mixed.txt", "Line 1\r\nLine 2 edited\nLine 3\n"],
  ]) {
    await openFile(page, name);
    await page
      .locator(".cm-line")
      .filter({ hasText: /^Line 2$/ })
      .click();
    await page.keyboard.press("End");
    await page.keyboard.insertText(" edited");
    await page.keyboard.press((await modifier(page)) + "+s");
    await expect(page.locator("#status")).toHaveText("已保存");
    expect(await page.evaluate((file) => window.fixture.disk(file), name)).toBe(
      expected,
    );
  }
});

test("切换文件的读取尚未完成时，保留原编辑器中的新输入", async ({ page }) => {
  await openFile(page, "example.txt");
  await page.evaluate(() => window.fixture.holdNext("read_document"));
  await page.locator('#tree [data-path="short.txt"]').click();
  await expect(page.locator("#status")).toHaveText("正在读取…");
  await page.locator("#editor .cm-line").first().click();
  await page.keyboard.press("End");
  await page.keyboard.insertText(" edited");
  await page.evaluate(() => window.fixture.finishHeld());
  await expect(page.locator("#status")).toHaveText("尚未保存");
  await expect(page.locator("#filename")).toHaveText("example.txt");
  await expect(page.locator("#editor .cm-line").first()).toHaveText(
    "Line 1 edited",
  );
  await page.keyboard.press((await modifier(page)) + "+z");
  await expect(page.locator("#status")).toHaveText("已保存");
});

test("只改正文时复用文件列表，同批有新增文件时重新列出", async ({ page }) => {
  await openFile(page, "example.txt");
  const before = await page.evaluate(() => {
    window.fixture.setDisk("example.txt", "edited elsewhere");
    void window.fixture.changed(false);
    return window.fixture.fileListings();
  });
  await expect(page.locator("#editor .cm-line").first()).toHaveText(
    "edited elsewhere",
  );
  expect(await page.evaluate(() => window.fixture.fileListings())).toBe(before);
  await page.evaluate(async () => {
    window.fixture.setDisk("created.txt", "new");
    await window.fixture.changed();
    await window.fixture.changed(false);
  });
  await expect(page.locator('#tree [data-path="created.txt"]')).toBeVisible();
  expect(await page.evaluate(() => window.fixture.fileListings())).toBe(
    before + 1,
  );
});
