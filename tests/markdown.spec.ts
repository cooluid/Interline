import { test, expect, type Page } from "@playwright/test";
import { openFixture } from "./fixture";
import { RED } from "./pictures";

const README = [
  "# Interline Guide",
  "",
  "Some **bold** text, `code`, and a [web link](https://example.com/docs).",
  "",
  "- [x] done",
  "- [ ] open",
  "",
  "| Left | Right |",
  "|:-----|------:|",
  "| a | b |",
  "",
  "```js",
  "const answer = 42;",
  "```",
  "",
  "See [the guide](guide.md), [a missing page](missing.md) and [part two](#section-two).",
  "",
  "![logo](img/logo.png) ![remote](https://example.com/badge.svg)",
  "",
  ...Array.from({ length: 60 }, (_, i) => `Filler paragraph ${i + 1}.\n`),
  "## Section Two",
  "",
  "The end.",
  "",
].join("\n");

async function openReadme(page: Page, text = README) {
  await openFixture(page);
  await page.evaluate(
    async ({ text, red }) => {
      window.fixture.setDisk("docs/README.md", text);
      window.fixture.setHead("docs/README.md", "# Old\n");
      window.fixture.setChange("docs/README.md", {
        status: "M",
        oldPath: null,
      });
      window.fixture.setDisk("docs/guide.md", "# Guide\n");
      window.fixture.setImage("docs/img/logo.png", red);
      await window.fixture.changed();
    },
    { text, red: RED },
  );
  await page.locator('[data-path="docs/README.md"]').click();
  await expect(page.locator("#editor")).toBeVisible();
  const preview = page.locator("#preview-mode");
  await expect(preview).toHaveText("预览");
  await preview.click();
  await expect(preview).toHaveAttribute("aria-pressed", "true");
  return page.locator("#markdown-view");
}

test("Markdown 切到预览：标题、任务列表、表格、代码高亮", async ({ page }) => {
  const view = await openReadme(page);
  await expect(view).toBeVisible();
  await expect(page.locator("#editor")).toBeHidden();
  await expect(page.locator("#cursor")).toHaveText("");
  await expect(view.getByRole("heading", { level: 1 })).toHaveText(
    "Interline Guide",
  );
  await expect(view.locator("strong")).toHaveText("bold");
  const boxes = view.getByRole("checkbox");
  await expect(boxes).toHaveCount(2);
  await expect(boxes.first()).toBeChecked();
  await expect(boxes.first()).toBeDisabled();
  await expect(view.locator("th").last()).toHaveAttribute("align", "right");
  // Fenced code is coloured in its language once that has loaded.
  await expect(view.locator("pre code span").first()).toBeVisible();
  await expect(view.locator("pre code")).toHaveText("const answer = 42;");

  await page.locator("#diff-mode").click();
  await expect(view).toBeHidden();
  await expect(page.locator("#editor")).toBeVisible();
});

test("预览不执行文件里的脚本，也不保留事件属性、样式和 id", async ({
  page,
}) => {
  const view = await openReadme(
    page,
    [
      "# Safe",
      "",
      '<div id="commit" style="color:red" onclick="window.pwned=1">styled</div>',
      "",
      '<img src="x.png" onerror="window.pwned=2"><script>window.pwned=3</script>',
      "",
      '<iframe src="https://example.com"></iframe><style>body{display:none}</style>',
      "",
      '[js](javascript:window.pwned=4) <a href="javascript:window.pwned=5">raw js</a>',
      "",
    ].join("\n"),
  );
  await expect(view.getByRole("heading")).toHaveText("Safe");
  await expect(view.getByText("styled")).toBeVisible();
  await expect(
    view.locator("script, iframe, style, [onclick], [onerror], [style], [id]"),
  ).toHaveCount(0);
  // The app's own Commit button is still the only element with that id.
  await expect(page.locator("[id=commit]")).toHaveCount(1);
  await view.getByText("raw js").click();
  await view.getByText("js", { exact: true }).click();
  expect(await page.evaluate(() => (window as { pwned?: number }).pwned)).toBe(
    undefined,
  );
  expect(await page.evaluate(() => window.fixture.calls())).not.toContain(
    "open_link",
  );
});

test("链接：网页地址在浏览器打开，项目文件在这里打开，锚点在页内跳转", async ({
  page,
}) => {
  const view = await openReadme(page);
  await view.getByRole("link", { name: "web link" }).click();
  await expect
    .poll(() => page.evaluate(() => window.fixture.lastCall("open_link")))
    .toEqual({ url: "https://example.com/docs" });

  const heading = view.getByRole("heading", { name: "Section Two" });
  await expect(heading).not.toBeInViewport();
  await view.getByRole("link", { name: "part two" }).click();
  await expect(heading).toBeInViewport();

  await view.getByRole("link", { name: "a missing page" }).click();
  await expect(page.locator("#error")).toContainText(
    "项目里找不到 docs/missing.md",
  );

  await view.getByRole("link", { name: "the guide" }).click();
  await expect(page.locator("#filename")).toHaveText("guide.md");
});

test("图片：项目里的显示出来，网络图片只显示占位", async ({ page }) => {
  const view = await openReadme(page);
  const logo = view.getByRole("img", { name: "logo" });
  await expect(logo).toHaveAttribute("src", /^data:image\/png;base64,/);
  await expect
    .poll(() => logo.evaluate((image: HTMLImageElement) => image.naturalWidth))
    .toBe(40);
  await expect(view.locator(".markdown-placeholder")).toHaveText(
    "remote · 网络图片未加载",
  );
});

test("预览显示未保存的修改", async ({ page }) => {
  const view = await openReadme(page);
  await page.locator("#edit-mode").click();
  await page.locator(".cm-content").click();
  await page.keyboard.press("ControlOrMeta+Home");
  await page.keyboard.insertText("## Draft heading\n\n");
  await page.locator("#preview-mode").click();
  await expect(view.getByRole("heading", { level: 2 }).first()).toHaveText(
    "Draft heading",
  );
  await expect(page.locator("#status")).toHaveText("尚未保存");
});
