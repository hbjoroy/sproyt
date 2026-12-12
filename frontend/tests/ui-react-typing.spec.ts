import { expect, test, type Page } from "@playwright/test";

test("channel typing is transient, excludes the sender and disappears on delivery", async ({ page, browser }) => {
  test.setTimeout(60_000);
  const other = await browser.newContext({ baseURL: test.info().project.use.baseURL });
  const reader = await other.newPage();
  const field = (p: Page) => p.locator("#sproyt-react-preview").getByRole("textbox", { name: "Skriv melding", exact: true });
  const status = (p: Page) => p.locator("#sproyt-react-preview .sp-typing");
  const suffix = Date.now();
  try {
    await page.goto(`/?participant=writer-${suffix}`);
    await expect(field(page)).toBeEnabled();
    const channel = new URL(page.url()).searchParams.get("channel");
    expect(channel).toBeTruthy();
    await reader.goto(`/?participant=reader-${suffix}&channel=${channel}`);
    await expect(field(reader)).toBeEnabled();
    const pulse = page.waitForRequest(request => request.url().includes(`/channels/${channel}/typing`));
    await field(page).fill("Berre eit utkast");
    expect((await pulse).postData()).toBeFalsy();
    await expect(status(reader)).toHaveText("Nokon skriv …");
    await expect(status(page)).toHaveCount(0);
    await expect(reader.getByText("Berre eit utkast")).toHaveCount(0);
    await expect(status(reader)).toHaveCount(0, { timeout: 6500 });
    await field(page).fill(`Send no ${suffix}`);
    await expect(status(reader)).toBeVisible();
    await page.locator("#sproyt-react-preview").getByRole("button", { name: /^Send(?:\s|$)/ }).click();
    await expect(reader.locator("#sproyt-react-preview .sp-message-content").filter({ hasText: String(suffix) })).toBeVisible();
    await expect(status(reader)).toHaveCount(0, { timeout: 1000 });
  } finally {
    await other.close();
  }
});
