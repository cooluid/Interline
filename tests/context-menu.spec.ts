import { test, expect, type Locator, type Page } from "@playwright/test";
import { loadFixture, openFixture } from "./fixture";

const shownMenu = (page: Page) => page.evaluate(() => window.fixture.menu());
const choose = (page: Page, label: string) =>
  page.evaluate((item) => window.fixture.chooseMenu(item), label);
const clipboard = (page: Page) =>
  page.evaluate(() => window.fixture.clipboard());
const lastCall = (page: Page, command: string) =>
  page.evaluate((c) => window.fixture.lastCall(c), command);

/** Right-clicks `target` and waits for its menu, whose entries `fixture.menu()` lists. */
async function menuOf(page: Page, target: Locator) {
  await page.evaluate(() => window.fixture.closeMenu());
  await target.click({ button: "right" });
  await expect.poll(() => shownMenu(page)).not.toBeNull();
  return (await shownMenu(page))!;
}

/** What the menus call copying and the file manager on the system the tests run on. */
async function words(page: Page) {
  const platform = await page.evaluate(() => navigator.platform);
  const mac = platform.includes("Mac");
  return {
    copy: mac ? "拷贝" : "复制",
    reveal: mac
      ? "在访达中显示"
      : platform.includes("Win")
        ? "在资源管理器中显示"
        : "打开所在文件夹",
  };
}

const EXTERNAL = "在 Visual Studio Code 中打开";
const SHORTCUT = "\tCmdOrCtrl+Shift+A";

test("右键改动里的文件：外部编辑器、访达、拷贝路径和放弃改动", async ({
  page,
}) => {
  await openFixture(page);
  const { copy, reveal } = await words(page);
  // The first change opens by itself; the right-click is on another file.
  await expect(page.locator("#filename")).toHaveText("short.txt");
  const row = page.locator('#tree [data-path="large.txt"]');
  expect(await menuOf(page, row)).toEqual([
    "新建文件…",
    "-",
    EXTERNAL,
    reveal,
    "-",
    `${copy}路径`,
    `${copy}相对路径`,
    "-",
    "放弃改动…",
  ]);
  await choose(page, `${copy}路径`);
  await expect.poll(() => clipboard(page)).toBe("/interline-test/large.txt");

  await menuOf(page, row);
  await choose(page, `${copy}相对路径`);
  await expect.poll(() => clipboard(page)).toBe("large.txt");

  await menuOf(page, row);
  await choose(page, EXTERNAL);
  await expect
    .poll(() => lastCall(page, "open_in_editor"))
    .toEqual({
      root: "/interline-test",
      path: "large.txt",
      editor: "vscode",
      line: null,
      column: null,
    });

  await menuOf(page, row);
  await choose(page, reveal);
  await expect
    .poll(() => lastCall(page, "reveal_file"))
    .toEqual({ root: "/interline-test", path: "large.txt" });

  await menuOf(page, row);
  await choose(page, "放弃改动…");
  await expect
    .poll(() => lastCall(page, "discard_changes"))
    .toEqual({ root: "/interline-test", paths: ["large.txt"] });
  expect(await page.evaluate(() => window.fixture.lastPrompt())).toContain(
    "放弃“large.txt”的改动？",
  );
  await expect(row).toHaveCount(0);
  // The open file stays open.
  await expect(page.locator("#filename")).toHaveText("short.txt");
  await expect(page.locator("#document")).toBeVisible();
});

test("右键文件夹放弃里面所有的改动", async ({ page }) => {
  await openFixture(page);
  await page.evaluate(async () => {
    for (const path of ["feature/a.ts", "feature/deep/b.ts", "other/c.ts"]) {
      window.fixture.setDisk(path, "new\n");
      window.fixture.setChange(path, { status: "A", oldPath: null });
    }
    window.fixture.setChange("feature/both.ts", { status: "U", oldPath: null });
    await window.fixture.changed();
  });
  await page.getByRole("button", { name: "以树形显示" }).click();
  const folder = page.locator('#tree .directory[data-path="feature"]');
  const menu = await menuOf(page, folder);
  expect(menu[menu.length - 1]).toBe("放弃这个文件夹里的改动…");
  await choose(page, "放弃这个文件夹里的改动…");
  await expect
    .poll(() => lastCall(page, "discard_changes"))
    .toEqual({
      root: "/interline-test",
      paths: ["feature/a.ts", "feature/deep/b.ts"],
    });
  expect(await page.evaluate(() => window.fixture.lastPrompt())).toContain(
    "放弃这 2 个文件的改动？",
  );
  await expect(page.locator('#tree [data-path="other/c.ts"]')).toBeVisible();
  await expect(
    page.locator('#tree [data-path="feature/both.ts"]'),
  ).toBeVisible();

  // A folder with nothing that can be discarded has no such entry.
  const left = await menuOf(page, folder);
  expect(left).not.toContain("放弃这个文件夹里的改动…");
});

test("右键打开的文件显示快捷键；删除的文件不能在访达中显示", async ({
  page,
}) => {
  await openFixture(page);
  const { copy } = await words(page);
  const menu = await menuOf(
    page,
    page.locator('#tree [data-path="short.txt"]'),
  );
  expect(menu.slice(0, 3)).toEqual(["新建文件…", "-", EXTERNAL + SHORTCUT]);
  expect(menu[menu.length - 1]).toBe("删除新文件…");

  await page.evaluate(async () => {
    window.fixture.setChange("gone.txt", { status: "D", oldPath: null });
    await window.fixture.changed();
  });
  expect(
    await menuOf(page, page.locator('#tree [data-path="gone.txt"]')),
  ).toEqual([
    "新建文件…",
    "-",
    `${copy}路径`,
    `${copy}相对路径`,
    "-",
    "恢复文件…",
  ]);

  // The file's name in the title bar stands for the open file, as an editor tab does.
  expect(await menuOf(page, page.locator("#file-location"))).toEqual(
    menu.slice(2),
  );
});

test("Git 操作进行时不能从右键菜单放弃改动；文件夹只拷贝路径和显示", async ({
  page,
}) => {
  await openFixture(page);
  const { copy, reveal } = await words(page);
  await page.evaluate(() => window.fixture.holdNext("fetch_remote"));
  await page.locator("#fetch").click();
  await expect(page.locator("#cancel-operation")).toBeVisible();
  const menu = await menuOf(
    page,
    page.locator('#tree [data-path="large.txt"]'),
  );
  expect(menu[menu.length - 1]).toBe("(放弃改动…)");
  await page.evaluate(() => window.fixture.finishHeld());
  await expect(page.locator("#cancel-operation")).toBeHidden();

  await page.evaluate(async () => {
    window.fixture.setDisk("docs/guide.md", "# Guide\n");
    await window.fixture.changed();
  });
  await page.getByRole("button", { name: "全部文件", exact: true }).click();
  const folder = page.locator('#tree [data-path="docs"]');
  expect(await menuOf(page, folder)).toEqual([
    "新建文件…",
    "-",
    reveal,
    "-",
    `${copy}路径`,
    `${copy}相对路径`,
  ]);
  await choose(page, `${copy}相对路径`);
  await expect.poll(() => clipboard(page)).toBe("docs");
});

test("编辑器的右键菜单：剪贴板、全选、查找和外部编辑器", async ({ page }) => {
  await openFixture(page);
  await page.getByRole("button", { name: "全部文件", exact: true }).click();
  await page.getByRole("treeitem", { name: "example.txt" }).click();
  const content = page.locator("#editor .cm-content");
  await content.click();
  const editing = await menuOf(page, content);
  expect(editing).toEqual([
    "[Cut]",
    "[Copy]",
    "[Paste]",
    "-",
    "全选\tCmdOrCtrl+A",
    "查找…\tCmdOrCtrl+F",
    "-",
    EXTERNAL + SHORTCUT,
  ]);
  // The whole file, not only the lines the page holds.
  await choose(page, "全选");
  await expect(page.locator("#cursor")).toHaveText(/^行 180\s+·\s+列 9/);

  // With text selected, Copy is still there once.
  expect(await menuOf(page, content)).toEqual(editing);
  await choose(page, "查找…");
  await expect(page.locator("#editor .cm-search")).toBeVisible();

  // The comparison is read-only: nothing to cut or paste.
  await page.locator("#changes").click();
  await page.locator('#tree [data-path="large.txt"]').click();
  await expect(page.locator("#diff-mode")).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  expect(await menuOf(page, content)).toEqual([
    "[Copy]",
    "-",
    "全选\tCmdOrCtrl+A",
    "查找…\tCmdOrCtrl+F",
    "-",
    EXTERNAL + SHORTCUT,
  ]);
});

test("文本框有撤销和剪贴板；别处不显示网页自带的菜单", async ({ page }) => {
  await openFixture(page);
  const message = page.locator("#commit-message");
  await message.fill("Draft message");
  expect(await menuOf(page, message)).toEqual([
    "[Undo]",
    "[Redo]",
    "-",
    "[Cut]",
    "[Copy]",
    "[Paste]",
    "-",
    "全选\tCmdOrCtrl+A",
  ]);
  await choose(page, "全选");
  expect(
    await message.evaluate((field: HTMLTextAreaElement) => [
      field.selectionStart,
      field.selectionEnd,
    ]),
  ).toEqual([0, "Draft message".length]);

  // The status bar has no menu, and the web view's own, with Reload, stays away.
  await page.evaluate(() => window.fixture.closeMenu());
  const prevented = await page.locator("#status").evaluate((node) => {
    const event = new MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
    });
    node.dispatchEvent(event);
    return event.defaultPrevented;
  });
  expect(prevented).toBe(true);
  await page.waitForTimeout(100);
  expect(await shownMenu(page)).toBeNull();
});

test("历史：拷贝提交编号和说明，以及提交里文件的路径", async ({ page }) => {
  await openFixture(page);
  const { copy } = await words(page);
  await page.getByRole("button", { name: "历史", exact: true }).click();
  const first = page.locator(".commit-row").first();
  await expect(page.locator("#commit-title")).toHaveText(
    "Add the history view",
  );
  expect(await menuOf(page, first)).toEqual([
    `${copy}提交编号`,
    `${copy}提交说明`,
  ]);
  await choose(page, `${copy}提交编号`);
  // The full hash, as the fake history numbers its commits.
  await expect.poll(() => clipboard(page)).toBe("3e8".padStart(40, "0"));

  await menuOf(page, page.locator(".commit-row").nth(1));
  await choose(page, `${copy}提交说明`);
  await expect
    .poll(() => clipboard(page))
    .toBe("Commit 259\n\nWhy commit 259.");

  const file = page.locator('#commit-files [data-path="src/app.ts"]');
  expect(await menuOf(page, file)).toEqual([`${copy}路径`, `${copy}相对路径`]);
  await choose(page, `${copy}相对路径`);
  await expect.poll(() => clipboard(page)).toBe("src/app.ts");
});

test("Markdown 预览：打开或拷贝链接，选中的文字可以拷贝", async ({ page }) => {
  await openFixture(page);
  const { copy } = await words(page);
  await page.evaluate(async () => {
    window.fixture.setDisk(
      "docs/README.md",
      "# Guide\n\nRead [the docs](https://example.com/docs) first.\n\nPlain words here.\n",
    );
    window.fixture.setChange("docs/README.md", { status: "M", oldPath: null });
    await window.fixture.changed();
  });
  await page.locator('#tree [data-path="docs/README.md"]').click();
  await page.locator("#preview-mode").click();
  const link = page.locator("#markdown-view a");
  expect(await menuOf(page, link)).toEqual(["打开链接", `${copy}链接地址`]);
  await choose(page, `${copy}链接地址`);
  await expect.poll(() => clipboard(page)).toBe("https://example.com/docs");
  await menuOf(page, link);
  await choose(page, "打开链接");
  await expect
    .poll(() => lastCall(page, "open_link"))
    .toEqual({ url: "https://example.com/docs" });

  const plain = page.locator("#markdown-view p", { hasText: "Plain words" });
  await plain.selectText();
  expect(await menuOf(page, plain)).toEqual(["[Copy]"]);
});

test("最近打开的项目可以在新窗口中打开，也可以从列表中移除", async ({
  page,
}) => {
  await openFixture(page);
  const { copy } = await words(page);
  await page.evaluate(() =>
    localStorage.setItem(
      "interline.recent",
      JSON.stringify([
        { root: "/interline-test", name: "Fixture" },
        { root: "/work/other", name: "other" },
        { root: "/work/third", name: "third" },
      ]),
    ),
  );
  await page.locator("#project-switcher").click();
  const projects = page.getByRole("menu", { name: "项目" });
  const other = projects.getByRole("menuitem", { name: /^other/ });
  expect(await menuOf(page, other)).toEqual([
    "在新窗口中打开",
    `${copy}路径`,
    "-",
    "从最近打开中移除",
  ]);
  await choose(page, "从最近打开中移除");
  await expect(other).toHaveCount(0);
  await expect(projects).toBeVisible();
  await expect(
    projects.getByRole("menuitem", { name: /^third/ }),
  ).toBeVisible();

  // The welcome page of a new window lists them too.
  await loadFixture(page, "?second");
  const recent = page.getByRole("region", { name: "最近打开" });
  const third = recent.getByRole("button", { name: /^third/ });
  await menuOf(page, third);
  await choose(page, "在新窗口中打开");
  expect(await lastCall(page, "new_window")).toEqual({ path: "/work/third" });
  await menuOf(page, third);
  await choose(page, "从最近打开中移除");
  await expect(third).toHaveCount(0);
  await expect(recent.getByRole("button", { name: /^Fixture/ })).toBeVisible();
});

test("从普通文件夹单独打开直接下级的 SVN 工作副本", async ({ page }) => {
  await openFixture(page, "?git-missing&children");
  const row = page.locator('#tree [data-path="child"]');
  await expect(row.locator(".tree-badge")).toHaveText("SVN");
  const action = "在新窗口打开 SVN 工作副本";
  expect(await menuOf(page, row)).toContain(action);
  await choose(page, action);
  await expect
    .poll(() => lastCall(page, "new_window"))
    .toEqual({ path: "/interline-test/child" });
  await expect(page.locator("#branch")).toHaveText("本地文件夹");
});
