import { test, expect } from "@playwright/test";
import { modifier, openFixture } from "./fixture";

test.beforeEach(async ({ page }) => {
  await openFixture(page);
  await expect(page.locator("#branch")).toHaveText("main");
});

test("切换视图时正文对齐，并保留选区、阅读位置和撤销历史", async ({ page }) => {
  await page.getByRole("button", { name: "全部文件", exact: true }).click();
  await page.getByRole("treeitem", { name: "example.txt" }).click();

  const lines = page.locator(".cm-line");
  const scroller = page.locator(".cm-scroller");
  const contentLeft = () =>
    page
      .locator(".cm-content")
      .evaluate((el) => el.getBoundingClientRect().left);
  const lineHeight = await lines
    .first()
    .evaluate((el) => el.getBoundingClientRect().height);
  await scroller.evaluate((el, height) => {
    el.scrollTop = 73 * height;
  }, lineHeight);
  await lines.filter({ hasText: /^Line 80$/ }).click();
  await page.keyboard.press("End");
  await page.keyboard.insertText(" mark");
  for (let i = 0; i < 4; i++) await page.keyboard.press("Shift+ArrowLeft");
  const selected = () =>
    page.evaluate(() => {
      const s = getSelection()!;
      return {
        text: s.toString(),
        anchor: s.anchorOffset,
        head: s.focusOffset,
      };
    });
  await expect.poll(async () => (await selected()).text).toBe("mark");
  const selection = await selected();
  const scrollTop = () => scroller.evaluate((el) => el.scrollTop);
  const top = await scrollTop();
  const editLeft = await contentLeft();
  const diff = page.getByRole("button", { name: "改动对照" });
  const edit = page.getByRole("button", { name: "文件内容" });
  await diff.click();
  await expect(page.locator(".cm-content")).toHaveAttribute(
    "contenteditable",
    "false",
  );
  await expect(page.locator(".cm-changedLine")).toContainText("Line 80 mark");
  expect(await contentLeft()).toBe(editLeft);
  await page.locator(".cm-changedLine").click();
  await page.keyboard.press("ArrowLeft");
  const reviewCursor = await page.locator("#cursor").textContent();

  await edit.click();
  await expect.poll(selected).toEqual(selection);
  expect(await contentLeft()).toBe(editLeft);
  await expect
    .poll(async () => Math.abs((await scrollTop()) - top))
    .toBeLessThan(2);
  await diff.click();
  await expect(page.locator("#cursor")).toHaveText(reviewCursor!);
  await edit.click();
  const platform = await page.evaluate(() => navigator.platform);
  const mod = await modifier(page);
  await page.keyboard.press(mod + "+z");
  await expect(lines.filter({ hasText: /^Line 80$/ })).toBeVisible();
  await expect(page.locator("#save")).toBeDisabled();
  await page.keyboard.press(
    platform.includes("Win") ? "Control+y" : mod + "+Shift+z",
  );
  await expect(lines.filter({ hasText: /^Line 80 mark$/ })).toBeVisible();
  await expect(page.locator("#save")).toBeEnabled();
});

test("短文件和四位数行号文件的正文左右边界一致", async ({ page }) => {
  const scroller = page.locator(".cm-scroller");
  // After CodeMirror's next layout pass, which widens the line numbers for longer files.
  const bounds = () =>
    scroller.evaluate(async (el) => {
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
      return {
        left: el.querySelector(".cm-content")!.getBoundingClientRect().left,
        width: el.clientWidth,
      };
    });
  async function openChanged(name: string) {
    await page.locator('[data-path="' + name + '"]').click();
    await expect(page.locator("#filename")).toHaveText(name);
    await expect(page.locator("#diff-mode")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  }

  await openChanged("short.txt");
  const short = await bounds();
  await openChanged("large.txt");
  await expect.poll(bounds).toEqual(short);
  await page.locator("#edit-mode").click();
  for (const line of [985, 1010]) {
    await scroller.evaluate(async (el, target) => {
      await new Promise(requestAnimationFrame);
      const height = el
        .querySelector(".cm-line")!
        .getBoundingClientRect().height;
      el.scrollTop = (target - 2) * height;
    }, line);
    await expect(
      page.locator(".cm-lineNumbers").getByText(String(line), { exact: true }),
    ).toBeInViewport();
    await expect.poll(bounds).toEqual(short);
  }
  await page.locator("#diff-mode").click();
  await expect.poll(bounds).toEqual(short);
  await openChanged("short.txt");
  await expect.poll(bounds).toEqual(short);
});

test("切到全部文件立即切换，旧列表先显示，新列表读到后再更新", async ({
  page,
}) => {
  const files = page.getByRole("button", { name: "全部文件", exact: true });
  await page.evaluate(() => window.fixture.holdNext("list_files"));
  await files.click();
  // The tab changes before the list arrives.
  await expect(files).toHaveClass(/active/);
  await expect(page.locator("#tree-message")).toHaveText("正在读取文件列表…");
  await page.evaluate(() => window.fixture.finishHeld());
  await expect(page.locator('[data-path="example.txt"]')).toBeVisible();
  // A new file is not in the backend's list of tracked files, but shows all the same.
  await expect(page.locator('[data-path="short.txt"]')).toBeVisible();

  await page.getByRole("button", { name: /^改动/ }).first().click();
  await page.evaluate(() => {
    window.fixture.setDisk("later.txt", "new\n");
    window.fixture.holdNext("list_files");
  });
  await files.click();
  // The last list shows straight away; the new file joins once the list is read.
  await expect(page.locator('[data-path="example.txt"]')).toBeVisible();
  await expect(page.locator('[data-path="later.txt"]')).toHaveCount(0);
  await page.evaluate(() => window.fixture.finishHeld());
  await expect(page.locator('[data-path="later.txt"]')).toBeVisible();
});

test("切换视图后不再运行旧视图的测量请求", async ({ page }) => {
  const reads = await page.evaluate(async () => {
    const url = "/src/document-editor.ts";
    const { DocumentEditor }: typeof import("../src/document-editor") =
      await import(url);
    const parent = document.createElement("div");
    document.body.append(parent);
    const editor = new DocumentEditor(
      parent,
      [],
      "one\ntwo\n",
      "edit",
      "one\ntwo\n",
      () => {},
    );
    // TypeScript 的 private 在运行时仍是普通属性，这里直接检查 CodeMirror 的队列。
    const view = Reflect.get(
      editor,
      "view",
    ) as import("@codemirror/view").EditorView;
    let count = 0;
    const request = {
      read() {
        count++;
        // 限制次数，避免在旧版上测试自身形成无限测量循环。
        if (count < 4) view.requestMeasure(request);
      },
      write() {},
    };
    view.requestMeasure(request);
    editor.show("diff", "one\ntwo\n");
    await new Promise((resolve) => setTimeout(resolve, 150));
    editor.destroy();
    parent.remove();
    return count;
  });
  expect(reads).toBe(0);
});
