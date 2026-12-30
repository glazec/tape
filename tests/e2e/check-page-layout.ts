import { expect, type Page } from "@playwright/test";

export async function checkPageLayout(page: Page) {
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    await expect(page.getByRole("button", { name: "", exact: true })).toHaveCount(0);
    await expect.poll(() => page.evaluate(() =>
      document.documentElement.scrollWidth - document.documentElement.clientWidth,
    ), { message: `Horizontal page overflow at ${width}px` }).toBeLessThanOrEqual(1);
  }
  const controls = page.getByRole("button", { name: /^(Mark done|Undo completion|标为已完成|撤销完成)/ });
  for (const control of await controls.all()) {
    const bounds = await control.boundingBox();
    expect(Math.min(bounds?.width ?? 0, bounds?.height ?? 0)).toBeGreaterThanOrEqual(44);
  }
}
