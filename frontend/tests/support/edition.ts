import type { Page } from "@playwright/test";

/** Kretsrom is the standard edition. Tests that measure the editorial frame
 * choose it the way a person does: as a preference in this browser. */
export async function useEditorialEdition(page: Page): Promise<void> {
  await page.addInitScript(() => {
    if (localStorage.getItem("sproyt.design.kretsrom.v1") === null) localStorage.setItem("sproyt.design.kretsrom.v1", "off");
  });
}
