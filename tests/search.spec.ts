import { test, expect, type Page } from "@playwright/test";
import { modifier, openFixture } from "./fixture";

const box = (page: Page, name = "在文件中搜索") =>
  page.getByRole("textbox", { name });
const results = (page: Page) => page.locator("#search-results");
const files = (page: Page) => page.locator("#search-results .search-file");
const lines = (page: Page) => page.locator("#search-results .search-line");
const summary = (page: Page) => page.locator("#search-summary");
const cursor = (page: Page) => page.locator("#cursor");
const searches = (page: Page) =>
  page.evaluate(
    () =>
      window.fixture.calls().filter((command) => command === "search_files")
        .length,
  );
const HINT = "在项目所有文件的内容中查找。";

/** The fixture, with a couple of files that mention "answer". */
async function open(page: Page, query = "") {
  await openFixture(page, query);
  await page.evaluate(() => {
    window.fixture.setDisk(
      "src/app.ts",
      "const answer = 42;\nfunction twice(answer: number) {\n  return answer * 2;\n}\n",
    );
    window.fixture.setDisk("docs/notes.md", "# Notes\n\nThe Answer is here.\n");
  });
}

async function findInFiles(page: Page, name?: string) {
  await page.keyboard.press((await modifier(page)) + "+Shift+F");
  await expect(box(page, name)).toBeFocused();
}

/** ⌥⌘ and a letter on a Mac, Alt and the letter elsewhere: a switch beside the box. */
async function optionKey(page: Page, letter: string) {
  const mac = (await modifier(page)) === "Meta";
  await page.keyboard.press((mac ? "Meta+Alt+Key" : "Alt+Key") + letter);
}

test("⇧⌘F 或 Ctrl+Shift+F 在侧栏搜索所有文件，按文件列出匹配的行，点一行跳过去", async ({
  page,
}) => {
  await open(page);
  await findInFiles(page);
  await expect(page.locator("#search")).toHaveClass(/active/);
  await expect(page.locator("#tree")).toBeHidden();
  await expect(page.locator("#commit-panel")).toBeHidden();
  await expect(summary(page)).toHaveText(HINT);

  await box(page).fill("answer");
  await expect(summary(page)).toHaveText("2 个文件中有 4 处结果");
  await expect(files(page).locator(".row-name")).toHaveText([
    "notes.md",
    "app.ts",
  ]);
  await expect(files(page).locator(".row-folder")).toHaveText(["docs", "src"]);
  await expect(files(page).locator(".search-count")).toHaveText(["1", "3"]);
  await expect(lines(page).locator(".search-number")).toHaveText([
    "3",
    "1",
    "2",
    "3",
  ]);
  // Without the indentation; case doesn't matter until it is switched on.
  await expect(lines(page).locator(".search-text")).toHaveText([
    "The Answer is here.",
    "const answer = 42;",
    "function twice(answer: number) {",
    "return answer * 2;",
  ]);
  await expect(lines(page).locator("mark")).toHaveText([
    "Answer",
    "answer",
    "answer",
    "answer",
  ]);

  await lines(page).nth(3).click();
  await expect(page.locator("#filename")).toHaveText("app.ts");
  // The match is selected: the cursor is at its end.
  await expect(cursor(page)).toHaveText(/行 3\s+·\s+列 16/);
  await expect(page.locator(".cm-content")).toBeFocused();
  await expect(lines(page).nth(3)).toHaveClass(/selected/);
  // The results stay in the sidebar.
  await expect(page.locator("#search")).toHaveClass(/active/);
  await expect(page.locator("#search-panel")).toBeVisible();
});

test("改过的文件也打开文件内容并跳到那一行，而不是改动对照", async ({
  page,
}) => {
  await open(page);
  // The fixture opens its first change, short.txt, in the comparison.
  await expect(page.locator("#filename")).toHaveText("short.txt");
  await expect(page.locator("#diff-mode")).toHaveClass(/active/);
  await findInFiles(page);
  await box(page).fill("Line 7");
  await expect(files(page).locator(".row-name")).toHaveText([
    "example.txt",
    "large.txt",
    "short.txt",
  ]);
  await page.locator('.search-line[data-path="short.txt"]').click();
  await expect(page.locator("#edit-mode")).toHaveClass(/active/);
  await expect(cursor(page)).toHaveText(/行 7\s+·\s+列 7/);

  await box(page).fill("Line 3000");
  await expect(lines(page)).toHaveCount(1);
  await lines(page).click();
  await expect(page.locator("#filename")).toHaveText("large.txt");
  await expect(page.locator("#edit-mode")).toHaveClass(/active/);
  await expect(cursor(page)).toHaveText(/行 3000\s+·\s+列 10/);
  await expect(
    page.locator(".cm-line", { hasText: /^Line 3000$/ }),
  ).toBeInViewport();
});

test("区分大小写、全字匹配和正则表达式三个开关，也能用快捷键切换", async ({
  page,
}) => {
  await open(page);
  await page.evaluate(() =>
    window.fixture.setDisk("words.txt", "Needle needle needles\nneedle_x\n"),
  );
  await findInFiles(page);
  await box(page).fill("needle");
  await expect(summary(page)).toHaveText("1 个文件中有 4 处结果");

  const matchCase = page.getByRole("button", { name: /^区分大小写/ });
  const wholeWord = page.getByRole("button", { name: /^全字匹配/ });
  const regex = page.getByRole("button", { name: /^使用正则表达式/ });
  const mac = (await modifier(page)) === "Meta";
  await expect(matchCase).toHaveAttribute(
    "title",
    mac ? "区分大小写 (⌥⌘C)" : "区分大小写 (Alt+C)",
  );
  await matchCase.click();
  await expect(matchCase).toHaveAttribute("aria-pressed", "true");
  await expect(summary(page)).toHaveText("1 个文件中有 3 处结果");

  await box(page).focus();
  await optionKey(page, "W");
  await expect(wholeWord).toHaveAttribute("aria-pressed", "true");
  await expect(summary(page)).toHaveText("1 个文件中有 1 处结果");
  expect(
    await page.evaluate(() => window.fixture.lastCall("search_files")),
  ).toEqual({
    root: "/interline-test",
    query: {
      pattern: "needle",
      caseSensitive: true,
      wholeWord: true,
      regex: false,
    },
  });

  await optionKey(page, "C");
  await optionKey(page, "W");
  await optionKey(page, "R");
  await expect(matchCase).toHaveAttribute("aria-pressed", "false");
  await expect(wholeWord).toHaveAttribute("aria-pressed", "false");
  await expect(regex).toHaveAttribute("aria-pressed", "true");
  await box(page).fill("need(le)?s");
  await expect(summary(page)).toHaveText("1 个文件中有 1 处结果");
  await expect(lines(page).locator("mark")).toHaveText("needles");

  // A broken expression says why, in place of the results.
  await box(page).fill("need(");
  await expect(summary(page)).toHaveText("正则表达式有误：unclosed group");
  await expect(summary(page)).toHaveClass(/failed/);
  await expect(files(page)).toHaveCount(0);
  await expect(page.locator("#error")).toBeHidden();
});

test("输入停下来才搜索；新的搜索开始时上一次作废；清空搜索框就停下", async ({
  page,
}) => {
  await open(page);
  await findInFiles(page);
  await page.keyboard.type("Line 17", { delay: 30 });
  await expect(summary(page)).toHaveText("2 个文件中有 122 处结果");
  expect(await searches(page)).toBe(1);

  // While the next search runs, the results stay, faded.
  await page.evaluate(() => window.fixture.holdSearch());
  await box(page).fill("Line 18");
  await expect(summary(page)).toHaveText("正在搜索…");
  await expect(results(page)).toHaveClass(/stale/);
  await expect(lines(page).first().locator("mark")).toHaveText("Line 17");
  // A newer search takes over; the one before ends without showing anything.
  await box(page).fill("Line 19");
  await expect(lines(page).first().locator("mark")).toHaveText("Line 19");
  await expect(results(page)).not.toHaveClass(/stale/);
  await page.evaluate(() => window.fixture.finishSearch());
  await expect(lines(page).first().locator("mark")).toHaveText("Line 19");

  // Clearing the box stops the search under way and the results go.
  await page.evaluate(() => window.fixture.holdSearch());
  await box(page).fill("Line 2");
  await expect(summary(page)).toHaveText("正在搜索…");
  await box(page).fill("");
  await expect(summary(page)).toHaveText(HINT);
  await expect(files(page)).toHaveCount(0);
  expect(
    await page.evaluate(() => window.fixture.calls().includes("cancel_search")),
  ).toBe(true);
});

test("每个文件最多列出 100 行；结果太多时只列出一部分并说明", async ({
  page,
}) => {
  await open(page);
  await findInFiles(page);
  await box(page).fill("Line");
  await expect(files(page).locator(".row-name")).toHaveText([
    "example.txt",
    "large.txt",
    "short.txt",
  ]);
  await expect(summary(page)).toHaveText("3 个文件中有 4,284 处结果");
  await expect(page.locator(".search-more")).toHaveText([
    "还有 80 行没有列出",
    "还有 3,996 行没有列出",
  ]);

  await page.evaluate(() => {
    for (let i = 0; i < 25; i++)
      window.fixture.setDisk(
        `many/f${String(i).padStart(2, "0")}.txt`,
        "Line\n".repeat(100),
      );
  });
  // Enter searches again.
  await box(page).press("Enter");
  await expect(summary(page)).toContainText(
    "结果太多，只列出了一部分。换个更具体的词试试。",
  );
  await expect(lines(page)).toHaveCount(2000);
});

test("键盘：↓ 进到结果里，← → 折叠展开，空格打开但留在结果里，回车打开", async ({
  page,
}) => {
  await open(page);
  await findInFiles(page);
  await box(page).fill("answer");
  await expect(lines(page)).toHaveCount(4);

  await page.keyboard.press("ArrowDown");
  await expect(results(page)).toBeFocused();
  await expect(files(page).nth(0)).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("ArrowLeft");
  await expect(files(page).nth(0)).toHaveAttribute("aria-expanded", "false");
  await expect(lines(page)).toHaveCount(3);
  await page.keyboard.press("ArrowRight");
  await expect(lines(page)).toHaveCount(4);
  for (let i = 0; i < 4; i++) await page.keyboard.press("ArrowDown");
  await expect(lines(page).nth(2)).toHaveAttribute("aria-selected", "true");

  await page.keyboard.press(" ");
  await expect(page.locator("#filename")).toHaveText("app.ts");
  await expect(cursor(page)).toHaveText(/行 2\s+·\s+列 22/);
  await expect(results(page)).toBeFocused();

  await page.keyboard.press("ArrowLeft");
  await expect(files(page).nth(1)).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(cursor(page)).toHaveText(/行 1\s+·\s+列 13/);
  await expect(page.locator(".cm-content")).toBeFocused();

  // Up from the first row goes back to the box.
  await results(page).focus();
  await page.keyboard.press("Home");
  await page.keyboard.press("ArrowUp");
  await expect(box(page)).toBeFocused();
});

test("编辑器里选中的文字会填进搜索框，搜索结果选中的匹配不会", async ({
  page,
}) => {
  await open(page);
  await page.locator("#edit-mode").click();
  await page.locator(".cm-line", { hasText: /^Line 2$/ }).click();
  await page.keyboard.press("Home");
  await page.keyboard.press("Shift+End");
  await findInFiles(page);
  await expect(box(page)).toHaveValue("Line 2");
  await expect(summary(page)).toHaveText(/个文件中有/);

  // What a result selects doesn't replace the expression that found it...
  await optionKey(page, "R");
  await box(page).fill("answ.r");
  await expect(lines(page)).toHaveCount(4);
  await lines(page).nth(3).click();
  await expect(page.locator(".cm-content")).toBeFocused();
  await findInFiles(page);
  await expect(box(page)).toHaveValue("answ.r");

  // ...and text selected is looked for as it is, also with expressions on.
  await page.locator(".cm-line", { hasText: "return answer * 2;" }).click();
  await page.keyboard.press("Home");
  await page.keyboard.press("Shift+End");
  await findInFiles(page);
  await expect(box(page)).toHaveValue("return answer \\* 2;");
  await expect(lines(page)).toHaveCount(1);
});

test("侧栏隐藏时 ⇧⌘F 把它打开；换项目后结果清空", async ({ page }) => {
  await open(page);
  await page.keyboard.press((await modifier(page)) + "+b");
  await expect(page.locator("aside")).toBeHidden();
  await findInFiles(page);
  await expect(page.locator("aside")).toBeVisible();
  await box(page).fill("answer");
  await expect(lines(page)).toHaveCount(4);

  await page.evaluate(() => window.fixture.chooseFolder("/work/other"));
  await page.keyboard.press((await modifier(page)) + "+o");
  await expect(page.locator("#project-name")).toHaveText("other");
  await expect(files(page)).toHaveCount(0);
  // The words stay, and the Search tab looks for them in this project.
  await page.locator("#search").click();
  await expect(box(page)).toHaveValue("answer");
  await expect(box(page)).toBeFocused();
  expect(
    await page.evaluate(() => window.fixture.lastCall("search_files")),
  ).toMatchObject({ root: "/work/other" });
});

test("不是 Git 仓库的文件夹也能搜索", async ({ page }) => {
  await open(page, "?git-missing");
  await expect(page.locator("#history")).toBeDisabled();
  await expect(page.locator("#search")).toBeEnabled();
  await page.locator("#search").click();
  await expect(box(page)).toBeFocused();
  await box(page).fill("answer");
  await expect(files(page)).toHaveCount(2);
});

test("右键搜索结果：在外部编辑器打开、拷贝路径", async ({ page }) => {
  await open(page);
  await findInFiles(page);
  await box(page).fill("answer");
  await page.evaluate(() => window.fixture.closeMenu());
  await lines(page).nth(1).click({ button: "right" });
  await expect
    .poll(() => page.evaluate(() => window.fixture.menu()))
    .toEqual(
      expect.arrayContaining([
        "在 Visual Studio Code 中打开",
        expect.stringMatching(/^(拷贝|复制)相对路径$/),
      ]),
    );
  const copy = (await page.evaluate(() => window.fixture.menu()))!.find(
    (entry) => entry.endsWith("相对路径"),
  )!;
  await page.evaluate((label) => window.fixture.chooseMenu(label), copy);
  await expect
    .poll(() => page.evaluate(() => window.fixture.clipboard()))
    .toBe("src/app.ts");
});

test("英文界面的文字", async ({ page }) => {
  await open(page, "?locale=en-US");
  await expect(page.locator("#search")).toHaveText("Search");
  await findInFiles(page, "Search in files");
  await box(page, "Search in files").fill("answer");
  await expect(summary(page)).toHaveText("4 results in 2 files");
  await expect(files(page).nth(1).locator(".search-count")).toHaveAttribute(
    "aria-label",
    "3 results",
  );
  await box(page, "Search in files").fill("Line 3000");
  await expect(summary(page)).toHaveText("1 result in 1 file");
  const mac = (await modifier(page)) === "Meta";
  await expect(
    page.getByRole("button", { name: /^Match Whole Word/ }),
  ).toHaveAttribute(
    "title",
    mac ? "Match Whole Word (⌥⌘W)" : "Match Whole Word (Alt+W)",
  );
});
