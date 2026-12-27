import { chromium, expect } from "@playwright/test";

// Require the core transition even when the random walk never selects it.
export async function checkScene(scene, url) {
  const browser = await chromium.launch({ channel: "chrome" });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(url);
    const button = name => page.getByRole("button", { name, exact: true });
    switch (scene) {
      case "gallery":
        await button("Browse all captured images").click();
        await expect(button("Open image from 0:01")).toBeVisible();
        await page.keyboard.press("Escape");
        await button("Play audio").click();
        await expect(button("Pause audio")).toBeVisible();
        break;
      case "dashboard":
        await page.getByLabel("Search meetings").fill("会议 & notes");
        await button("Search").click();
        await expect(page.locator("#query")).toHaveText(new URLSearchParams({ q: "会议 & notes" }).toString());
        break;
      case "sharing":
        await button("Share").click();
        await page.keyboard.press("Escape");
        await page.getByLabel("Organization", { exact: true }).selectOption("blue");
        await expect(page.locator("body")).toHaveAttribute("data-route", "/dashboard");
        await expect(button("Share")).toHaveCount(0);
        break;
      case "notes": {
        const editor = page.getByRole("textbox", { name: "My notes", exact: true });
        await editor.fill("Saved locally");
        await expect(page.locator("body")).toHaveAttribute("data-saved", "Saved locally");
        await page.reload();
        await expect(editor).toHaveValue("Saved locally");
        await page.getByLabel("Offline").check();
        await editor.fill("Recovered draft");
        await page.reload();
        await expect(editor).toHaveValue("Recovered draft");
        break;
      }
      case "capture":
        await button("Drop sample recording").click();
        await expect(page.getByText("sample.webm", { exact: true }).first()).toBeVisible();
        await button("Start recording").click();
        await button("Stop and upload").click();
        await expect(page.locator("body")).toHaveAttribute("data-route", "/meetings/demo");
        break;
      default: throw new Error("Unknown scene");
    }
    expect(errors).toEqual([]);
  } finally {
    await browser.close();
  }
}
