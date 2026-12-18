import { test, expect, type Page } from "@playwright/test";
import { openFixture, modifier } from "./fixture";

async function edit(page: Page, path: string, text: string) {
  await openFixture(page, "?svn");
  await page.evaluate(
    ([path, text]) => {
      window.fixture.setDisk(path, text);
      window.fixture.setHead(path, text);
      window.fixture.setChange(path, { status: "M", oldPath: null });
      return window.fixture.changed();
    },
    [path, text],
  );
  await page.locator('#tree [data-path="' + path + '"]').click();
  await expect(page.locator("#format")).toBeHidden();
  await page.locator("#edit-mode").click();
  await expect(page.locator("#format")).toBeVisible();
}

test("格式化当前草稿，单独撤销，手动保存后保留 CRLF", async ({ page }) => {
  const original = "const a={x:1,y:2}\r\n";
  await edit(page, "app.ts", original);
  const line = page.locator("#editor .cm-line").first();
  await line.click();
  await page.keyboard.press("End");
  await page.keyboard.insertText(" // 草稿");
  await page.keyboard.press("Alt+Shift+f");
  const formatted = "const a = { x: 1, y: 2 }; // 草稿";
  await expect(line).toHaveText(formatted);
  expect(await page.evaluate(() => window.fixture.disk("app.ts"))).toBe(
    original,
  );
  await page.keyboard.press((await modifier(page)) + "+z");
  await expect(line).toHaveText("const a={x:1,y:2} // 草稿");
  await page.locator("#format").click();
  await expect(line).toHaveText(formatted);
  await page.locator("#diff-mode").click();
  await expect(page.locator("#editor .cm-changedLine")).toHaveText(formatted);
  await page.locator("#save").click();
  await expect
    .poll(() => page.evaluate(() => window.fixture.disk("app.ts")))
    .toBe(formatted + "\r\n");
});

test("格式化错误不改变正文或磁盘", async ({ page }) => {
  await edit(page, "bad.js", "const = ;");
  await page.locator("#format").click();
  await expect(page.locator("#error span")).toContainText("格式化失败");
  await expect(page.locator("#editor .cm-line")).toHaveText("const = ;");
  await expect(page.locator("#save")).toBeDisabled();
  expect(await page.evaluate(() => window.fixture.disk("bad.js"))).toBe(
    "const = ;",
  );
});

test("格式化期间继续编辑，旧结果不能覆盖输入", async ({ page }) => {
  await edit(page, "app.js", "const x=1");
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/format-worker.ts*", async (route) => {
    await gate;
    await route.continue();
  });
  await page.locator("#format").click();
  await expect(page.locator("#status")).toHaveText("正在格式化…");
  await page.locator("#editor .cm-line").first().click();
  await page.keyboard.press("End");
  await page.keyboard.insertText("2");
  release();
  await expect(page.locator("#status")).toHaveText("尚未保存");
  await expect(page.locator("#editor .cm-line")).toHaveText("const x=12");
});
