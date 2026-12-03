import { test, expect, type Page } from "@playwright/test";
import { modifier, openFixture } from "./fixture";

const GBK = "这是 GBK 编码的说明。\n第二行。";
const AS_BIG5 = "涴岆 GBK 晤鎢腔佽隴﹝\n菴媼俴﹝";

test.beforeEach(async ({ page }) => {
  await openFixture(page);
  await expect(page.locator("#branch")).toHaveText("main");
  await page.evaluate(
    ([gbk, big5]) => {
      window.fixture.setEncoded("legacy.txt", "GBK", { GBK: gbk, Big5: big5 });
      window.fixture.setEncoded("wide.txt", null, { "UTF-16LE": "wide text" });
      window.fixture.setEncoded(
        "marked.txt",
        "UTF-8",
        { "UTF-8": "marked" },
        true,
      );
    },
    [GBK, AS_BIG5],
  );
});

async function open(page: Page, name: string) {
  await page.getByRole("button", { name: "全部文件", exact: true }).click();
  await page.getByRole("treeitem", { name }).click();
  await expect(page.locator("#filename")).toHaveText(name);
}

const menu = (page: Page) => page.getByRole("combobox", { name: "文件编码" });
const current = (page: Page) => page.locator("#encoding-current");
const firstLine = (page: Page) => page.locator(".cm-line").first();

test("状态栏显示文件编码，保存时按原编码写回", async ({ page }) => {
  await open(page, "example.txt");
  await expect(menu(page)).toBeVisible();
  await expect(current(page)).toHaveJSProperty("textContent", "UTF-8");
  await open(page, "marked.txt");
  await expect(current(page)).toHaveJSProperty("textContent", "UTF-8 BOM");

  await open(page, "legacy.txt");
  await expect(current(page)).toHaveJSProperty("textContent", "GBK");
  await expect(firstLine(page)).toHaveText("这是 GBK 编码的说明。");
  await page.locator(".cm-content").click();
  await page.keyboard.press((await modifier(page)) + "+End");
  await page.keyboard.insertText("改动");
  await page.keyboard.press((await modifier(page)) + "+s");
  await expect(page.locator("#status")).toHaveText("已保存");
  expect(
    await page.evaluate(() => window.fixture.lastCall("save_document")),
  ).toMatchObject({
    after: GBK + "改动",
    stored: { encoding: "GBK", bom: false },
    saveAs: null,
  });
});

test("换一种编码重新打开；编码不对时保留原来的内容", async ({ page }) => {
  await open(page, "legacy.txt");
  await menu(page).selectOption("reopen:Big5");
  await expect(firstLine(page)).toHaveText("涴岆 GBK 晤鎢腔佽隴﹝");
  await expect(current(page)).toHaveJSProperty("textContent", "Big5");
  await expect(menu(page)).toHaveValue("");

  await menu(page).selectOption("reopen:UTF-8");
  await expect(page.locator("#error span")).toHaveText(
    "这个文件不是有效的 UTF-8 文本，没有改用这个编码打开",
  );
  await expect(firstLine(page)).toHaveText("涴岆 GBK 晤鎢腔佽隴﹝");
  await expect(current(page)).toHaveJSProperty("textContent", "Big5");
});

test("认不出编码的文件可以指定编码打开", async ({ page }) => {
  await open(page, "wide.txt");
  await expect(page.locator("#file-info")).toContainText("编码菜单");
  await expect(current(page)).toHaveJSProperty("textContent", "编码未知");
  await expect(page.locator("#encoding-convert")).toHaveJSProperty(
    "disabled",
    true,
  );
  await menu(page).selectOption("reopen:UTF-16LE");
  await expect(firstLine(page)).toHaveText("wide text");
  await expect(page.locator("#file-info")).toBeHidden();
  await expect(current(page)).toHaveJSProperty("textContent", "UTF-16 LE");
});

test("转换为 UTF-8 并保存，未保存的编辑一起写入", async ({ page }) => {
  await open(page, "legacy.txt");
  await page.locator(".cm-content").click();
  await page.keyboard.press((await modifier(page)) + "+End");
  await page.keyboard.insertText("😀");
  await expect(page.locator("#status")).toHaveText("尚未保存");
  await menu(page).selectOption("save:UTF-8");
  await expect(page.locator("#status")).toHaveText("已保存");
  await expect(current(page)).toHaveJSProperty("textContent", "UTF-8");
  expect(
    await page.evaluate(() => window.fixture.lastCall("save_document")),
  ).toMatchObject({
    before: GBK,
    after: GBK + "😀",
    stored: { encoding: "GBK", bom: false },
    saveAs: { encoding: "UTF-8", bom: false },
  });
});

test("有未保存的编辑时换编码重新打开要先确认", async ({ page }) => {
  await open(page, "legacy.txt");
  await page.locator(".cm-content").click();
  await page.keyboard.insertText("草稿");
  await page.evaluate(() => window.fixture.answerConfirm(false));
  await menu(page).selectOption("reopen:Big5");
  await expect
    .poll(() => page.evaluate(() => window.fixture.prompts()))
    .toBe(1);
  await expect(page.locator("#status")).toHaveText("尚未保存");
  await expect(current(page)).toHaveJSProperty("textContent", "GBK");
  await expect(page.locator(".cm-content")).toContainText("草稿");
});
