import { test, expect, type Page } from "@playwright/test";
import { openFixture } from "./fixture";

const files: Record<string, string> = {
  "main.go": 'package main\n\n// Entry point.\nfunc main() { println("hi") }\n',
  "deploy.yaml": "name: app # the service\nreplicas: 3\n",
  Dockerfile: "FROM node:22\nRUN npm ci\n",
  ".env": "# local only\nTOKEN=abc\n",
  Makefile: "# build everything\nall:\n\techo done\n",
  "README.md": "# Title\n\n```js\nconst answer = 42;\n```\n",
  "notes.xyz": "package main\n",
};

test.beforeEach(async ({ page }) => {
  await openFixture(page);
  await expect(page.locator("#branch")).toHaveText("main");
  await page.evaluate((entries) => {
    for (const [path, text] of Object.entries(entries))
      window.fixture.setDisk(path, text);
  }, files);
  await page.getByRole("button", { name: "全部文件", exact: true }).click();
});

async function open(page: Page, name: string) {
  await page.getByRole("treeitem", { name, exact: true }).click();
  await expect(page.locator("#filename")).toHaveText(name);
}

/** The colour CSS gives `var(name)`, to compare with highlighted text. */
function paletteColor(page: Page, name: string) {
  return page.evaluate((variable) => {
    const probe = document.createElement("span");
    probe.style.color = `var(${variable})`;
    document.body.append(probe);
    const color = getComputedStyle(probe).color;
    probe.remove();
    return color;
  }, name);
}

/** The colour of the innermost highlighted span whose text is exactly `text`. */
function tokenColor(page: Page, text: string) {
  return page
    .locator(".cm-content span")
    .filter({ hasText: new RegExp(`^${text}$`) })
    .last()
    .evaluate((span) => getComputedStyle(span).color);
}

test("按文件名和扩展名识别语言并高亮", async ({ page }) => {
  const keyword = await paletteColor(page, "--syntax-key");
  const string = await paletteColor(page, "--syntax-str");
  const muted = await paletteColor(page, "--muted");

  await open(page, "main.go");
  expect(await tokenColor(page, "package")).toBe(keyword);
  expect(await tokenColor(page, '"hi"')).toBe(string);
  expect(await tokenColor(page, "// Entry point.")).toBe(muted);

  await open(page, "deploy.yaml");
  expect(await tokenColor(page, "# the service")).toBe(muted);

  await open(page, "Dockerfile");
  expect(await tokenColor(page, "FROM")).toBe(keyword);

  await open(page, ".env");
  expect(await tokenColor(page, "# local only")).toBe(muted);

  await open(page, "Makefile");
  expect(await tokenColor(page, "# build everything")).toBe(muted);
});

test("Markdown 里的代码块按代码块的语言高亮", async ({ page }) => {
  await open(page, "README.md");
  expect(await tokenColor(page, "const")).toBe(
    await paletteColor(page, "--syntax-key"),
  );
});

test("认不出的文件按纯文本显示", async ({ page }) => {
  await open(page, "notes.xyz");
  await expect(page.locator(".cm-line").first()).toHaveText("package main");
  await expect(page.locator(".cm-line").first().locator("span")).toHaveCount(0);
});

test("文件树的图标按文件类型区分", async ({ page }) => {
  const icon = (name: string) =>
    page.locator(`[data-path="${name}"] svg`).last();
  await expect(icon("main.go")).toHaveClass(/icon-script/);
  await expect(icon("deploy.yaml")).toHaveClass(/icon-config/);
  await expect(icon("Dockerfile")).toHaveClass(/icon-config/);
  await expect(icon("README.md")).toHaveClass(/icon-text/);
  await expect(icon("notes.xyz")).toHaveClass(/icon-text/);
});
