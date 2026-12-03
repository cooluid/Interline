import { test, expect } from "@playwright/test";
import { openFixture, modifier } from "./fixture";

test("首次生成明确同意服务地址，只发勾选项，结果可以编辑", async ({ page }) => {
  await openFixture(page);
  await page.getByRole("checkbox", { name: "提交时包含 large.txt" }).uncheck();
  await page.getByRole("button", { name: "生成说明" }).click();
  const dialog = page.getByRole("dialog", { name: "设置" });
  await expect(dialog).toBeVisible();
  await dialog.getByLabel("服务商").selectOption("custom");
  await dialog.getByLabel("API 基础地址").fill("https://model.example/v1");
  await dialog.getByLabel("模型", { exact: true }).fill("my-model");
  await dialog.getByLabel("API Key").fill("fixture-only");
  await expect(dialog.locator("#send-notice")).toContainText(
    "https://model.example/v1",
  );
  await dialog.getByRole("button", { name: "保存并生成" }).click();
  await expect(page.locator("#commit-message")).toHaveValue("调整所选文件");
  expect(
    await page.evaluate(() =>
      window.fixture.lastCall("generate_commit_message"),
    ),
  ).toMatchObject({ paths: ["short.txt"], settings: { model: "my-model" } });
  expect(await page.evaluate(() => window.fixture.calls())).not.toContain(
    "commit_changes",
  );
  await page.locator("#commit-message").fill("用自己的标题");
  await page.locator("#generate-message").click();
  await expect(page.locator("#suggested-text")).toHaveText("调整所选文件");
  await expect(page.locator("#commit-message")).toHaveValue("用自己的标题");
  await page.locator("#apply-suggestion").click();
  await expect(page.locator("#commit-message")).toHaveValue("调整所选文件");
});

test("设置快捷键支持更新与移除配置，设置操作不发送代码", async ({ page }) => {
  await openFixture(page, "?model");
  await page.keyboard.press((await modifier(page)) + "+,");
  // Settings open where the user last was: the General section the first time.
  await expect(page.getByRole("tab", { name: "通用" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await page.getByRole("tab", { name: "提交说明" }).click();
  await expect(page.locator("#model-key")).toHaveValue("");
  await page.getByLabel("模型", { exact: true }).fill("other");
  await page.getByRole("button", { name: "保存设置" }).click();
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await expect(page.locator("#model-name")).toHaveValue("other");
  await page.getByRole("button", { name: "移除配置" }).click();
  await page.getByRole("button", { name: "生成说明" }).click();
  await expect(page.getByRole("button", { name: "保存并生成" })).toBeVisible();
  await page.keyboard.press("Escape");
  expect(await page.evaluate(() => window.fixture.calls())).not.toContain(
    "generate_commit_message",
  );
});

test("服务失败保留手写消息，仍能正常提交", async ({ page }) => {
  await openFixture(page, "?model");
  await page.locator("#commit-message").fill("手写标题");
  await page.evaluate(() =>
    window.fixture.failNext("generate_commit_message", "模型服务返回 401"),
  );
  await page.locator("#generate-message").click();
  await expect(page.locator("#error")).toContainText("401");
  await expect(page.locator("#commit-message")).toHaveValue("手写标题");
  await page.locator("#commit").click();
  await expect
    .poll(() => page.evaluate(() => window.fixture.lastCall("commit_changes")))
    .toMatchObject({ message: "手写标题" });
});

test("生成途中改选文件，旧请求不会写回提交框", async ({ page }) => {
  await openFixture(page, "?model");
  await page.evaluate(() => window.fixture.holdNext("generate_commit_message"));
  await page.locator("#generate-message").click();
  await expect
    .poll(() => page.evaluate(() => window.fixture.calls()))
    .toContain("generate_commit_message");
  await page.getByRole("checkbox", { name: "提交时包含 large.txt" }).uncheck();
  await page.locator("#commit-message").fill("新的选择");
  await page.evaluate(() => window.fixture.finishHeld());
  await expect(page.locator("#generate-message")).toBeEnabled();
  await expect(page.locator("#commit-message")).toHaveValue("新的选择");
  await expect(page.locator("#suggestion")).toBeHidden();
});
