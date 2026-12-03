import { test, expect, type Page } from "@playwright/test";
import { loadFixture, modifier, openFixture } from "./fixture";

const menu = (page: Page) => page.getByRole("menu", { name: "项目" });
const switcher = (page: Page) => page.locator("#project-switcher");
const projectName = (page: Page) => page.locator("#project-name");

async function openMenu(page: Page) {
  await switcher(page).click();
  await expect(menu(page)).toBeVisible();
  return menu(page);
}

test("项目菜单列出最近的项目，可以切换、在新窗口中打开和新建窗口", async ({
  page,
}) => {
  await openFixture(page);
  let projects = await openMenu(page);
  // Only the open project so far, which the list leaves out.
  await expect(projects.getByText("最近打开")).toHaveCount(0);

  await page.evaluate(() => window.fixture.chooseFolder("/work/other"));
  await projects.getByRole("menuitem", { name: /^打开项目…/ }).click();
  await expect(projectName(page)).toHaveText("other");
  await expect(menu(page)).toBeHidden();

  projects = await openMenu(page);
  await expect(projects.getByText("最近打开")).toBeVisible();
  await expect(projects.getByRole("menuitem", { name: /other/ })).toHaveCount(
    0,
  );
  await projects.getByRole("menuitem", { name: /^Fixture/ }).click();
  await expect(projectName(page)).toHaveText("Fixture");

  projects = await openMenu(page);
  await projects
    .getByRole("menuitem", { name: "在新窗口中打开“other”" })
    .click();
  expect(
    await page.evaluate(() => window.fixture.lastCall("new_window")),
  ).toEqual({ path: "/work/other" });
  // This window keeps its project.
  await expect(projectName(page)).toHaveText("Fixture");

  projects = await openMenu(page);
  await projects.getByRole("menuitem", { name: /^新建窗口/ }).click();
  expect(
    await page.evaluate(() => window.fixture.lastCall("new_window")),
  ).toEqual({ path: null });

  await page.evaluate(() => window.fixture.chooseFolder("/work/third"));
  projects = await openMenu(page);
  await projects.getByRole("menuitem", { name: "在新窗口中打开项目…" }).click();
  await expect
    .poll(() => page.evaluate(() => window.fixture.lastCall("new_window")))
    .toEqual({ path: "/work/third" });
  await expect(projectName(page)).toHaveText("Fixture");
});

test("项目菜单可以只用键盘操作", async ({ page }) => {
  await openFixture(page);
  await page.evaluate(() =>
    localStorage.setItem(
      "interline.recent",
      JSON.stringify([
        { root: "/work/alpha", name: "alpha" },
        { root: "/work/beta", name: "beta" },
      ]),
    ),
  );
  await switcher(page).focus();
  await page.keyboard.press("ArrowDown");
  const projects = menu(page);
  await expect(projects).toBeVisible();
  await expect(switcher(page)).toHaveAttribute("aria-expanded", "true");
  await expect(
    projects.getByRole("menuitem", { name: /^alpha/ }),
  ).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(
    projects.getByRole("menuitem", { name: "在新窗口中打开“alpha”" }),
  ).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("ArrowUp");
  await expect(
    projects.getByRole("menuitem", { name: /^新建窗口/ }),
  ).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(projects).toBeHidden();
  await expect(switcher(page)).toBeFocused();
  await expect(switcher(page)).toHaveAttribute("aria-expanded", "false");

  await page.keyboard.press("Enter");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await expect(projects.getByRole("menuitem", { name: /^beta/ })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(projectName(page)).toHaveText("beta");

  // A click elsewhere closes it too.
  await openMenu(page);
  await page.locator("#workspace > main").click();
  await expect(projects).toBeHidden();
});

test("别的窗口已打开的项目不在这里重复打开；打不开的项目从列表中去掉", async ({
  page,
}) => {
  await openFixture(page);
  await page.evaluate(() => {
    localStorage.setItem(
      "interline.recent",
      JSON.stringify([
        { root: "/work/shown", name: "shown" },
        { root: "/missing/gone", name: "gone" },
      ]),
    );
    window.fixture.openElsewhere("/work/shown");
  });
  let projects = await openMenu(page);
  await projects.getByRole("menuitem", { name: /^shown/ }).click();
  await expect(projectName(page)).toHaveText("Fixture");
  await expect(page.locator("#error")).toBeHidden();

  projects = await openMenu(page);
  await projects.getByRole("menuitem", { name: /^gone/ }).click();
  await expect(page.locator("#error")).toContainText("没有这个文件夹");
  await expect(projectName(page)).toHaveText("Fixture");
  projects = await openMenu(page);
  await expect(projects.getByRole("menuitem", { name: /^gone/ })).toHaveCount(
    0,
  );
  await expect(projects.getByRole("menuitem", { name: /^shown/ })).toHaveCount(
    1,
  );
});

test("新窗口从空白开始，欢迎页列出最近的项目", async ({ page }) => {
  await openFixture(page);
  await loadFixture(page, "?second");
  await expect(page.locator("#welcome")).toBeVisible();
  await expect(projectName(page)).toHaveText("未打开项目");
  const recent = page.getByRole("region", { name: "最近打开" });
  await recent.getByRole("button", { name: /^Fixture/ }).click();
  await expect(projectName(page)).toHaveText("Fixture");
  await expect(page.locator("#welcome")).toBeHidden();
});

test("为项目打开的窗口直接打开那个项目", async ({ page }) => {
  // Encoded, so the page route that swaps in the fake backend still matches.
  await loadFixture(page, "?open=" + encodeURIComponent("/work/other"));
  await expect(projectName(page)).toHaveText("other");
});

test("一个窗口改了设置，其他窗口跟着变", async ({ page, context }) => {
  await openFixture(page);
  const other = await context.newPage();
  await openFixture(other);
  await page.keyboard.press((await modifier(page)) + "+b");
  await expect(page.locator("#workspace > aside")).toBeHidden();
  await expect(other.locator("#workspace > aside")).toBeHidden();
  await expect(other.locator("#toggle-sidebar")).toHaveAccessibleName(
    /^显示侧栏/,
  );
});

test("切换项目时提交说明各归各的", async ({ page }) => {
  await openFixture(page);
  const message = page.locator("#commit-message");
  await message.fill("Half-written message");
  await page.evaluate(() => window.fixture.chooseFolder("/work/other"));
  const projects = await openMenu(page);
  await projects.getByRole("menuitem", { name: /^打开项目…/ }).click();
  await expect(projectName(page)).toHaveText("other");
  await expect(message).toHaveValue("");
  await message.fill("Other project's message");

  await (
    await openMenu(page)
  )
    .getByRole("menuitem", { name: /^Fixture/ })
    .click();
  await expect(projectName(page)).toHaveText("Fixture");
  await expect(message).toHaveValue("Half-written message");
  await (
    await openMenu(page)
  )
    .getByRole("menuitem", { name: /^other/ })
    .click();
  await expect(message).toHaveValue("Other project's message");
});
