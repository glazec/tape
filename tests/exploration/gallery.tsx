import { createRoot } from "react-dom/client";
import { TranscriptViewer } from "@/components/transcript-viewer";
import { moveRecordingTimestampToAppendedTimeline } from "@/lib/recording-part-offsets";

const parts = [0, 2000, null].map((start) => ({
  startedAt: start === null ? null : new Date(start).toISOString(),
  durationMs: 1000,
}));

createRoot(document.getElementById("root")!).render(
  <TranscriptViewer
    segments={[{ id: "intro", speaker: "Alex", startMs: 0, endMs: 3000, text: "Weekly review" }]}
    visualAssets={[0, 2000, 3000].map((time, index) => ({
      id: String(index),
      capturedAt: null,
      timestampMs: moveRecordingTimestampToAppendedTimeline(parts, time),
      url: `data:image/svg+xml,${encodeURIComponent(
        `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"><text x="20" y="90">Slide ${index + 1}</text></svg>`,
      )}`,
    }))}
  />,
);
