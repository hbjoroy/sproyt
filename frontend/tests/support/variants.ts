import { expect, test, type Page } from "@playwright/test";

type Theme = "light" | "dark";
const desktop = 1000;
const iphone = () => test.info().project.name === "webkit-iphone";

/** Chromium covers the desktop widths. The iPhone suite keeps phones and tablets. */
export function skipDesktopOnIphone(width: number): void {
  test.skip(iphone() && width >= desktop, "Chromium covers desktop widths");
}

/** The sizes this engine is responsible for, from a list shared by both. */
export function sizesHere<T extends { readonly width: number }>(sizes: readonly T[]): readonly T[] {
  return iphone() ? sizes.filter(size => size.width < desktop) : sizes;
}

/** Shows an open page in another size and theme, so checks of layout can share one
 * page load. The theme goes through the app's own switch, which updates React too. */
export async function showAs(page: Page, { width, height, theme }: { width: number; height: number; theme?: Theme }): Promise<void> {
  await page.setViewportSize({ width, height });
  if (theme) {
    await page.evaluate(wanted => {
      const chosen = () => document.documentElement.dataset.theme === wanted;
      for (let turn = 0; turn < 3 && !chosen(); turn += 1) document.querySelector<HTMLElement>("#theme-mode-toggle")!.click();
    }, theme);
    const surface = page.locator("#sproyt-react-preview .sp-theme").first();
    await expect(surface).toHaveAttribute("data-theme", theme);
    await expect(surface).toHaveCSS("color-scheme", theme);
  }
  // Resize observers, media queries and colour transitions settle before anything is measured.
  await page.evaluate(async () => {
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    const ending = document.getAnimations().filter(animation => animation.effect?.getComputedTiming().endTime !== Infinity);
    await Promise.allSettled(ending.map(animation => animation.finished));
  });
}
