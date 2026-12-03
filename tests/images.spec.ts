import { test, expect, type Page } from "@playwright/test";
import { openFixture } from "./fixture";
import { BLUE, RED } from "./pictures";
import type { Change, ImageCopy } from "../src/api";

async function addPicture(
  page: Page,
  path: string,
  status: Change["status"] | null,
  current: ImageCopy | null,
  base: ImageCopy | null = null,
) {
  await page.evaluate(
    async ({ path, status, current, base }) => {
      window.fixture.setImage(path, current, base);
      if (status) window.fixture.setChange(path, { status, oldPath: null });
      await window.fixture.changed();
    },
    { path, status, current, base },
  );
}

const figures = (page: Page) => page.locator("#image-view figure");

test("改动的图片左右对照，标出尺寸和大小", async ({ page }) => {
  await openFixture(page);
  await addPicture(page, "art/logo.png", "M", BLUE, RED);
  const row = page.locator('[data-path="art/logo.png"]');
  await expect(row.locator("svg").first()).toHaveClass(/icon-image/);
  await row.click();

  await expect(page.locator("#image-view")).toBeVisible();
  await expect(page.locator("#editor")).toBeHidden();
  await expect(page.locator("#file-note")).toBeHidden();
  await expect(page.locator("#view-modes")).toBeHidden();
  await expect(page.locator("#encoding-picker")).toBeHidden();
  await expect(figures(page)).toHaveCount(2);
  const [before, after] = [figures(page).first(), figures(page).last()];
  await expect(before.locator("figcaption")).toHaveText("改动前40 × 30118 B");
  await expect(after.locator("figcaption")).toHaveText(
    "改动后60 × 20114 B (−4 B)",
  );
  await expect(after.getByRole("img")).toHaveAttribute(
    "alt",
    "logo.png · 改动后",
  );
  // Discarding works on pictures as on any changed file.
  await expect(page.locator("#discard")).toBeVisible();
});

test("新增、删除、没改过和超大的图片", async ({ page }) => {
  await openFixture(page);
  await addPicture(page, "art/new.png", "A", RED);
  await addPicture(page, "art/old.png", "D", null, BLUE);
  await addPicture(page, "art/huge.png", "M", { data: null, bytes: 25e6 }, RED);
  await addPicture(page, "art/same.png", "M", RED, RED);

  await page.locator('[data-path="art/new.png"]').click();
  await expect(figures(page)).toHaveCount(1);
  await expect(figures(page).locator("figcaption")).toHaveText(
    "新增40 × 30118 B",
  );

  await page.locator('[data-path="art/old.png"]').click();
  await expect(figures(page).locator("figcaption")).toHaveText(
    "已删除60 × 20114 B",
  );
  await expect(page.locator("#status")).toHaveText("文件已删除");

  await page.locator('[data-path="art/huge.png"]').click();
  await expect(figures(page)).toHaveCount(2);
  await expect(figures(page).last().locator(".picture-note")).toHaveText(
    "超过 20 MB，没有显示",
  );
  await expect(figures(page).last().locator("figcaption")).toHaveText(
    "改动后24 MB (+24 MB)",
  );

  await page.locator('[data-path="art/same.png"]').click();
  await expect(figures(page)).toHaveCount(1);
  await expect(figures(page).locator("figcaption")).toHaveText(
    "40 × 30118 B图片内容没有变化",
  );

  // A picture that was not changed, opened from the full file list.
  await page.evaluate((red) => {
    window.fixture.setDisk("art/plain.png", "");
    window.fixture.setImage("art/plain.png", red);
  }, RED);
  await page.getByRole("button", { name: "全部文件", exact: true }).click();
  // The folder of the open picture is already expanded.
  await page.locator('[data-path="art/plain.png"]').click();
  await expect(figures(page).locator("figcaption")).toHaveText("40 × 30118 B");
});

test("图片在磁盘上变了才重新读取", async ({ page }) => {
  await openFixture(page);
  await addPicture(page, "art/logo.png", "M", BLUE, RED);
  await page.locator('[data-path="art/logo.png"]').click();
  await expect(figures(page).last().locator("figcaption")).toContainText(
    "60 × 20",
  );
  const reads = () => page.evaluate(() => window.fixture.pictureReads());
  expect(await reads()).toEqual({ full: 1, unchanged: 0 });

  await page.evaluate(() => window.fixture.changed());
  await expect.poll(reads).toEqual({ full: 1, unchanged: 1 });

  await addPicture(page, "art/logo.png", "M", RED, RED);
  await expect(figures(page)).toHaveCount(1);
  await expect(figures(page).locator("figcaption")).toContainText(
    "图片内容没有变化",
  );
  expect((await reads()).full).toBe(2);
});

test("SVG 可以切到图片预览，未保存的修改也会显示", async ({ page }) => {
  await openFixture(page);
  const svg = (width: number) =>
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="10"><rect width="${width}" height="10" fill="red"/></svg>\n`;
  await page.evaluate(
    async ({ before, after }) => {
      window.fixture.setDisk("icons/star.svg", after);
      window.fixture.setHead("icons/star.svg", before);
      window.fixture.setChange("icons/star.svg", {
        status: "M",
        oldPath: null,
      });
      await window.fixture.changed();
    },
    { before: svg(10), after: svg(24) },
  );
  await page.locator('[data-path="icons/star.svg"]').click();
  await expect(page.locator("#editor")).toBeVisible();
  const image = page.locator("#preview-mode");
  await expect(image).toBeVisible();
  await image.click();
  await expect(image).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("#diff-mode")).toHaveAttribute(
    "aria-pressed",
    "false",
  );
  await expect(page.locator("#editor")).toBeHidden();
  await expect(figures(page).first().locator("figcaption")).toContainText(
    "改动前10 × 10",
  );
  await expect(figures(page).last().locator("figcaption")).toContainText(
    "改动后24 × 10",
  );

  // An unsaved edit shows in the picture too.
  await page.locator("#edit-mode").click();
  await expect(page.locator("#editor")).toBeVisible();
  await page.locator(".cm-content").click();
  await page.keyboard.press("ControlOrMeta+a");
  // Typed in one go: auto-closing quotes would otherwise double them.
  await page.keyboard.insertText(svg(31).trim());
  await image.click();
  await expect(figures(page).last().locator("figcaption")).toContainText(
    "改动后31 × 10",
  );
  await expect(page.locator("#status")).toHaveText("尚未保存");
  await page.locator("#diff-mode").click();
  await expect(page.locator("#image-view")).toBeHidden();
  await expect(page.locator("#editor")).toBeVisible();
});
