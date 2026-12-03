import { expect, type Page } from "@playwright/test";

/** Loads the app against the fake backend in `tests/workspace.ts`, and waits for the project. */
export async function openFixture(page: Page, query = "") {
  await loadFixture(page, query);
  await expect(page.locator("#project-name")).toHaveText("Fixture");
}

/** Loads the app against the fake backend, without waiting for a project to open. */
export async function loadFixture(page: Page, query = "") {
  await page.route("**/index.html*", async (route) => {
    const html = await route.fetch();
    await route.fulfill({
      response: html,
      body: (await html.text()).replace(
        'src="/src/main.ts"',
        'src="/tests/workspace.ts"',
      ),
    });
  });
  await page.goto("/index.html" + query);
}

export async function modifier(page: Page) {
  const platform = await page.evaluate(() => navigator.platform);
  return platform.includes("Mac") ? "Meta" : "Control";
}
