import { always } from "@antithesishq/bombadil";
import { extract } from "@antithesishq/bombadil/browser";
export * from "@antithesishq/bombadil/browser/defaults";

const labels = extract(({ document }) => {
  const overview = document.querySelector('[aria-label="Captured image overview"]');
  if (!overview) return null;
  return Array.from(overview.querySelectorAll('[aria-label^="Open image from"]'),
    (button) => button.getAttribute("aria-label"));
});

export const gaplessImageTimes = always(() =>
  labels.current === null ||
  labels.current.join(",") === "Open image from 0:00,Open image from 0:01,Open image from 0:02"
);
