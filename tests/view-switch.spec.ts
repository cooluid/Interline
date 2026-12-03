import { test, expect } from "@playwright/test";

test.beforeEach(async ({ page }) => {
  await page.route("**/index.html", async (route) => {
    const html = await route.fetch();
    await route.fulfill({
      response: html,
      body: (await html.text()).replace(
        'src="/src/main.ts"',
        'src="/tests/workspace.ts"',
      ),
    });
  });
  await page.goto("/index.html");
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
  const mod = platform.includes("Mac") ? "Meta" : "Control";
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
  const bounds = () =>
    scroller.evaluate((el) => ({
      left: el.querySelector(".cm-content")!.getBoundingClientRect().left,
      width: el.clientWidth,
    }));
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
  expect(await bounds()).toEqual(short);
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
    expect(await bounds()).toEqual(short);
  }
  await page.locator("#diff-mode").click();
  expect(await bounds()).toEqual(short);
  await openChanged("short.txt");
  expect(await bounds()).toEqual(short);
});
