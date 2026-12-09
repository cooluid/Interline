import { test, expect, type Page } from "@playwright/test";
import { modifier, openFixture } from "./fixture";

async function generalSettings(page: Page) {
  await page.keyboard.press((await modifier(page)) + "+,");
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("tab", { name: "通用" }).click();
  return dialog;
}

test("访达双击文件时，在开着这个项目的窗口里选中它", async ({ page }) => {
  await openFixture(page);
  await page.evaluate(() => window.fixture.openFile("example.txt"));
  await expect(page.locator("#filename")).toHaveText("example.txt");
  // Not a change, so it is found in the full file list.
  await expect(
    page.getByRole("button", { name: "全部文件", exact: true }),
  ).toHaveClass(/active/);
  await expect(
    page.getByRole("treeitem", { name: "example.txt" }),
  ).toHaveAttribute("aria-selected", "true");
});

test("有未保存修改时，打开别的项目的文件前先确认", async ({ page }) => {
  await openFixture(page);
  await page.getByRole("button", { name: "全部文件", exact: true }).click();
  await page.getByRole("treeitem", { name: "example.txt" }).click();
  await page.locator(".cm-content").click();
  await page.keyboard.type("draft ");
  await page.evaluate(() => window.fixture.answerConfirm(false));
  await page.evaluate(() =>
    window.fixture.openFile("notes.md", "/elsewhere/project"),
  );
  await expect
    .poll(() => page.evaluate(() => window.fixture.lastPrompt()))
    .toContain("example.txt");
  await expect(page.locator("#project-name")).toHaveText("Fixture");
  await expect(page.locator("#status")).toHaveText("尚未保存");

  // Leaving the draft opens the other project, with the file selected.
  await page.evaluate(() => window.fixture.answerConfirm(true));
  await page.evaluate(() =>
    window.fixture.openFile("notes.md", "/elsewhere/project"),
  );
  await expect(page.locator("#project-name")).toHaveText("project");
});

test("应用为一个文件启动时，打开它所在的项目并选中它", async ({ page }) => {
  // Encoded, so the page route that swaps in the fake backend still matches.
  await openFixture(
    page,
    "?open=" + encodeURIComponent("/interline-test") + "&file=large.txt",
  );
  await expect(page.locator("#filename")).toHaveText("large.txt");
  await expect(page.locator('[data-path="large.txt"]')).toHaveAttribute(
    "aria-selected",
    "true",
  );
});

test("窗口刚启动时访达送来的文件也会打开", async ({ page }) => {
  await openFixture(page, "?finder=example.txt");
  await expect(page.locator("#filename")).toHaveText("example.txt");
  await expect(
    page.getByRole("treeitem", { name: "example.txt" }),
  ).toHaveAttribute("aria-selected", "true");
});

test("设置里设为默认打开方式，也能恢复原来的", async ({ page }) => {
  await openFixture(page);
  const dialog = await generalSettings(page);
  const make = dialog.getByRole("button", { name: "设为默认" });
  const restore = dialog.getByRole("button", { name: "恢复原来的打开方式" });
  await expect(dialog.locator("#default-app-kinds")).toHaveText(
    ".txt .md .js .ts .json",
  );
  await expect(restore).toBeHidden();
  await make.click();
  await expect(dialog.getByRole("button", { name: "已是默认" })).toBeDisabled();
  await expect(dialog.locator("#default-app-state")).toContainText(
    "下面这 5 种文件",
  );
  await restore.click();
  await expect(restore).toBeHidden();
  await expect(make).toBeEnabled();
});

test("设为默认失败时说明原因", async ({ page }) => {
  await openFixture(page);
  await page.evaluate(() =>
    window.fixture.failNext(
      "make_default_app",
      "有些文件类型没能改：\n.ts: 拒绝",
    ),
  );
  const dialog = await generalSettings(page);
  await dialog.getByRole("button", { name: "设为默认" }).click();
  await expect(dialog.getByRole("alert")).toContainText(".ts: 拒绝");
});

test("开发版不能设为默认，其他系统上不显示这一项", async ({ page }) => {
  await openFixture(page, "?dev-build");
  let dialog = await generalSettings(page);
  await expect(dialog.getByRole("button", { name: "设为默认" })).toBeDisabled();
  await expect(dialog.locator("#default-app-state")).toContainText(
    "只有安装好的 Interline",
  );

  await openFixture(page, "?no-default-app");
  dialog = await generalSettings(page);
  await expect(dialog.getByText("自动更新", { exact: true })).toBeVisible();
  await expect(dialog.locator("#default-app")).toBeHidden();
});
