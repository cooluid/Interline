import { test, expect, type Locator, type Page } from "@playwright/test";
import { openFixture } from "./fixture";

const choose = (page: Page, label: string) =>
  page.evaluate((item) => window.fixture.chooseMenu(item), label);
const lastCall = (page: Page, command: string) =>
  page.evaluate((c) => window.fixture.lastCall(c), command);
const nameField = (page: Page) =>
  page.getByRole("textbox", { name: "新文件名" });
const row = (page: Page, path: string) =>
  page.locator(`#tree [data-path="${path}"]`);
/** Where a row stands in the list, by its offset: the changes wrap each row with its checkbox. */
const top = (locator: Locator) =>
  locator.evaluate((node) =>
    parseInt(node.closest<HTMLElement>("#tree > *")!.style.top),
  );

async function menuOf(
  page: Page,
  target: Locator,
  position?: { x: number; y: number },
) {
  await page.evaluate(() => window.fixture.closeMenu());
  await target.click({ button: "right", position });
  await expect
    .poll(() => page.evaluate(() => window.fixture.menu()))
    .not.toBeNull();
  return (await page.evaluate(() => window.fixture.menu()))!;
}

test("右键文件夹新建文件：名字写在文件夹下，回车后新建并打开", async ({
  page,
}) => {
  await openFixture(page);
  await page.evaluate(async () => {
    window.fixture.setDisk("docs/guide.md", "# Guide\n");
    await window.fixture.changed();
  });
  await page.getByRole("button", { name: "全部文件", exact: true }).click();
  const docs = row(page, "docs");
  const menu = await menuOf(page, docs);
  expect(menu.slice(0, 2)).toEqual(["新建文件…", "-"]);
  await choose(page, "新建文件…");

  // The folder opens, and the name goes first in it.
  const field = nameField(page);
  await expect(field).toBeFocused();
  await expect(docs).toHaveAttribute("aria-expanded", "true");
  const naming = page.locator("#tree .tree-naming");
  expect(await top(naming)).toBe((await top(docs)) + 29);
  expect(await top(row(page, "docs/guide.md"))).toBe((await top(docs)) + 58);

  await field.fill("notes.md");
  await field.press("Enter");
  expect(await lastCall(page, "create_file")).toEqual({
    root: "/interline-test",
    path: "docs/notes.md",
  });
  await expect(field).toHaveCount(0);
  await expect(page.locator("#filename")).toHaveText("notes.md");
  await expect(row(page, "docs/notes.md")).toHaveClass(/selected/);
  await expect(page.locator("#editor .cm-content")).toBeFocused();
});

test("名字不能用时说明原因，Esc 放弃并回到原来的行", async ({ page }) => {
  await openFixture(page);
  const short = row(page, "short.txt");
  await menuOf(page, short);
  await choose(page, "新建文件…");
  const field = nameField(page);
  const message = page.locator(".tree-naming-message");
  await expect(message).toBeHidden();

  const problems: [string, string][] = [
    ["short.txt", "已经有名为“short.txt”的文件"],
    ["a//b.txt", "/ 的前后都要有名字"],
    ["/a.txt", "/ 的前后都要有名字"],
    ["docs/", "/ 的前后都要有名字"],
    ["../a.txt", "不能用 . 或 .. 作名字"],
    [".git/hooks/x", "不能在 .git 文件夹里新建文件"],
    ["large.txt/inner.txt", "“large.txt”是文件，不是文件夹"],
  ];
  for (const [name, problem] of problems) {
    await field.fill(name);
    await expect(message).toHaveText(problem);
    await expect(field).toHaveAttribute("aria-invalid", "true");
    await field.press("Enter");
  }
  expect(await lastCall(page, "create_file")).toBeUndefined();

  // A name the backend refuses stays, with its reason, to be put right.
  await page.evaluate(() =>
    window.fixture.failNext("create_file", "无法新建文件：没有访问权限"),
  );
  await field.fill("locked.txt");
  await expect(message).toBeHidden();
  await field.press("Enter");
  await expect(message).toHaveText("无法新建文件：没有访问权限");
  await expect(field).toBeFocused();
  await expect(field).toHaveValue("locked.txt");

  await field.press("Escape");
  await expect(field).toHaveCount(0);
  await expect(short).toBeFocused();
  // The open file stays open.
  await expect(page.locator("#filename")).toHaveText("short.txt");
});

test("平铺的改动列表、空白处和子文件夹；点别处就放弃", async ({ page }) => {
  await openFixture(page);
  // The changes list is flat by default: the name goes under the row clicked.
  const large = row(page, "large.txt");
  await menuOf(page, large);
  await choose(page, "新建文件…");
  const naming = page.locator("#tree .tree-naming");
  expect(await top(naming)).toBe((await top(large)) + 29);

  // The tree drawn again, as files change, leaves the name being typed alone.
  const field = nameField(page);
  await field.fill("src/deep/ne");
  await page.evaluate(async () => {
    window.fixture.setDisk("added.txt", "added\n");
    window.fixture.setChange("added.txt", { status: "A", oldPath: null });
    await window.fixture.changed();
  });
  await expect(row(page, "added.txt")).toBeVisible();
  await expect(field).toBeFocused();
  await field.pressSequentially("w.ts");
  await expect(field).toHaveValue("src/deep/new.ts");
  await field.press("Enter");
  expect(await lastCall(page, "create_file")).toEqual({
    root: "/interline-test",
    path: "src/deep/new.ts",
  });
  await expect(page.locator("#filename")).toHaveText("new.ts");
  await expect(row(page, "src/deep/new.ts")).toHaveClass(/selected/);

  // Below the rows, a new file goes at the top of the project.
  const area = page.locator("#tree-area");
  const box = (await area.boundingBox())!;
  expect(
    await menuOf(page, area, { x: box.width / 2, y: box.height - 10 }),
  ).toEqual(["新建文件…"]);
  await choose(page, "新建文件…");
  expect(await top(naming)).toBe(0);
  await nameField(page).fill("unused.txt");
  await page.locator("#commit-message").click();
  await expect(nameField(page)).toHaveCount(0);
  const calls = await page.evaluate(() => window.fixture.calls());
  expect(calls.filter((call) => call === "create_file")).toHaveLength(1);

  // The history lists commits, not files.
  await page.getByRole("button", { name: "历史", exact: true }).click();
  await page.evaluate(() => window.fixture.closeMenu());
  await area.dispatchEvent("contextmenu");
  await page.waitForTimeout(100);
  expect(await page.evaluate(() => window.fixture.menu())).toBeNull();
});
