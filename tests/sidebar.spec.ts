import { test, expect, type Page } from "@playwright/test";
import { modifier, openFixture } from "./fixture";

const sidebar = (page: Page) => page.locator("#workspace > aside");
const width = async (page: Page) =>
  Math.round((await sidebar(page).boundingBox())!.width);

test("⌘B 和标题栏按钮隐藏侧栏，重新打开后保持", async ({ page }) => {
  await openFixture(page);
  const main = page.locator("#workspace > main");
  const before = (await main.boundingBox())!.width;

  await page.keyboard.press((await modifier(page)) + "+b");
  await expect(sidebar(page)).toBeHidden();
  const toggle = page.locator("#toggle-sidebar");
  await expect(toggle).toHaveAccessibleName(/^显示侧栏/);
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  // The document takes the room the sidebar gave up.
  expect((await main.boundingBox())!.width).toBeGreaterThan(before + 150);

  await page.reload();
  await expect(page.locator("#project-name")).toHaveText("Fixture");
  await expect(sidebar(page)).toBeHidden();
  await toggle.click();
  await expect(sidebar(page)).toBeVisible();
  await expect(toggle).toHaveAccessibleName(/^隐藏侧栏/);
});

test("拖动侧栏边缘调整宽度并记住，方向键微调，双击恢复默认", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await openFixture(page);
  const initial = await width(page);
  const handle = page.locator("#sidebar-resizer");
  const box = (await handle.boundingBox())!;
  const y = box.y + box.height / 2;
  await page.mouse.move(box.x + box.width / 2, y);
  await page.mouse.down();
  await page.mouse.move(initial + 60, y, { steps: 4 });
  await page.mouse.move(initial + 120, y, { steps: 4 });
  await page.mouse.up();
  expect(await width(page)).toBe(initial + 120);

  await page.reload();
  await expect(page.locator("#project-name")).toHaveText("Fixture");
  expect(await width(page)).toBe(initial + 120);

  await handle.focus();
  await page.keyboard.press("ArrowLeft");
  expect(await width(page)).toBe(initial + 104);
  await expect(handle).toHaveAttribute("aria-valuenow", String(initial + 104));

  // Never narrower than the floor, however far it is dragged.
  const now = (await handle.boundingBox())!;
  await page.mouse.move(now.x + now.width / 2, y);
  await page.mouse.down();
  await page.mouse.move(20, y, { steps: 4 });
  await page.mouse.up();
  expect(await width(page)).toBe(200);

  await handle.dblclick();
  expect(await width(page)).toBe(initial);
});

test("提交说明空着时只占一行，聚焦或写了字才展开", async ({ page }) => {
  await openFixture(page);
  const message = page.locator("#commit-message");
  const height = async () => Math.round((await message.boundingBox())!.height);
  await expect.poll(height).toBeLessThan(40);
  await message.click();
  await expect.poll(height).toBeGreaterThan(70);
  await message.fill("Fix the thing");
  await page.locator("#select-all").focus();
  await expect.poll(height).toBeGreaterThan(70);
  await message.fill("");
  await page.locator("#select-all").focus();
  await expect.poll(height).toBeLessThan(40);
});

test("切换改动、全部文件、历史和搜索时，四个标签不动，高亮滑到选中的标签下", async ({
  page,
}) => {
  await openFixture(page);
  const tabs = ["#changes", "#files", "#history", "#search"];
  const boxes = () =>
    Promise.all(
      tabs.map(async (tab) => {
        const box = (await page.locator(tab).boundingBox())!;
        return [box.x, box.width].map(Math.round);
      }),
    );
  // Where the highlight, the tabs' ::before, starts.
  const highlight = () =>
    page.evaluate(() => {
      const tabs = document.getElementById("scope-tabs")!;
      const style = getComputedStyle(tabs, "::before");
      const moved = new DOMMatrix(style.transform).m41;
      return Math.round(
        tabs.getBoundingClientRect().left + parseFloat(style.left) + moved,
      );
    });
  await expect(page.locator("#changes-view")).toBeVisible();
  const inChanges = await boxes();
  expect(await highlight()).toBe(inChanges[0][0]);
  for (const [index, tab] of [
    [1, "#files"],
    [2, "#history"],
    [3, "#search"],
    [0, "#changes"],
  ] as const) {
    await page.locator(tab).click();
    await expect(page.locator(tab)).toHaveClass(/active/);
    expect(await boxes()).toEqual(inChanges);
    await expect.poll(highlight).toBe(inChanges[index][0]);
  }
});

test("标题栏放不下完整的名字时只留标志，不显示半个词", async ({ page }) => {
  await openFixture(page);
  await page.evaluate(() => document.body.classList.add("mac"));
  const brand = page.locator(".brand");
  // Where the name and the mark are, as far as they show inside the brand.
  const parts = () =>
    brand.evaluate((brand) => {
      const shown = brand.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(brand.lastChild!);
      const name = range.getBoundingClientRect();
      const mark = brand.querySelector(".brand-lines")!.getBoundingClientRect();
      // A text range is taller than its line, so only its top tells which line it is on.
      return {
        whole: name.top < shown.bottom && name.right <= shown.right + 0.5,
        hidden: name.top >= shown.bottom,
        mark: Math.round(mark.top + mark.height / 2),
      };
    });
  const width = (px: number) =>
    page.evaluate(
      (px) =>
        document.documentElement.style.setProperty(
          "--sidebar-width",
          px + "px",
        ),
      px,
    );
  await width(300);
  const wide = await parts();
  expect(wide).toMatchObject({ whole: true, hidden: false });
  await width(225);
  expect(await parts()).toEqual({
    whole: false,
    hidden: true,
    mark: wide.mark,
  });
  await width(300);
  expect(await parts()).toEqual(wide);
});

test("侧栏窄或改动多时，标签先去掉图标、再去掉文字，不会叠在一起", async ({
  page,
}) => {
  await openFixture(page);
  const tabs = page.locator("#scope-tabs");
  // Where the tabs and the highlight are, and whether any tab is cut or overlaps the next.
  const layout = () =>
    tabs.evaluate((tabs) => {
      const buttons = [...tabs.querySelectorAll("button")];
      const boxes = buttons.map((b) => b.getBoundingClientRect());
      const style = getComputedStyle(tabs, "::before");
      return {
        fit: tabs.dataset.fit,
        clean: buttons.every(
          (b, i) =>
            b.scrollWidth <= b.clientWidth + 1 &&
            (i === 0 || boxes[i].left >= boxes[i - 1].right - 0.5),
        ),
        highlight: Math.round(
          tabs.getBoundingClientRect().left +
            new DOMMatrix(style.transform).m41,
        ),
        active: Math.round(
          boxes[buttons.findIndex((b) => b.classList.contains("active"))].left,
        ),
      };
    });
  // A count that the fixture never reaches; the width that follows fits the tabs again.
  await page.evaluate(
    () => (document.getElementById("total")!.textContent = "1763"),
  );
  const order = ["full", "words", "icons"];
  let last = 0;
  for (const px of [560, 400, 320, 280, 240, 200]) {
    await page.evaluate(
      (px) =>
        document.documentElement.style.setProperty(
          "--sidebar-width",
          px + "px",
        ),
      px,
    );
    await expect.poll(async () => (await layout()).clean).toBe(true);
    const now = await layout();
    expect(order.indexOf(now.fit!)).toBeGreaterThanOrEqual(last);
    last = order.indexOf(now.fit!);
    await expect.poll(async () => (await layout()).highlight).toBe(now.active);
  }
  expect((await layout()).fit).toBe("icons");
  // Out of sight, the words still name the tabs and show on hover.
  const files = page.getByRole("button", { name: "全部文件" });
  await expect(files).toHaveAttribute("title", "全部文件");
  await files.click();
  await expect
    .poll(async () => {
      const now = await layout();
      return now.highlight === now.active;
    })
    .toBe(true);
  await page.evaluate(() =>
    document.documentElement.style.setProperty("--sidebar-width", "560px"),
  );
  await expect.poll(async () => (await layout()).fit).toBe("full");
  await expect(files).not.toHaveAttribute("title");
});
