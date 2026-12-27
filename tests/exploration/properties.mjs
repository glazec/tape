import { always } from "@antithesishq/bombadil";
import { extract, weighted } from "@antithesishq/bombadil/browser";
import { defaultActions } from "@antithesishq/bombadil/browser/defaults";
export * from "@antithesishq/bombadil/browser/defaults/properties";

// Dialogs may temporarily leave no actionable elements during focus changes.
export const explore = weighted([[100, defaultActions], [1, "Reload"]]);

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

const audio = extract(({ document }) => {
  const player = document.querySelector('[data-scene="gallery"] audio');
  return !player || (!player.error && player.currentTime >= 0 && player.currentTime <= 3.01);
});
export const playableRecording = always(() => audio.current);

const saved = extract(({ document }) => {
  const editor = document.querySelector('textarea[aria-label="My notes"]');
  const confirmed = Array.from(document.querySelectorAll("span")).some(el => el.textContent.trim() === "Saved");
  return !editor || !confirmed || document.querySelectorAll("textarea").length !== 1 ||
    editor.value === document.body.dataset.saved;
});
export const confirmedNoteMatchesServer = always(() => saved.current);
