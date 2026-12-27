import { createRoot } from "react-dom/client";
import { TranscriptViewer } from "@/components/transcript-viewer";
import { moveRecordingTimestampToAppendedTimeline } from "@/lib/recording-part-offsets";

const parts = [0, 2000, null].map((start) => ({
  startedAt: start === null ? null : new Date(start).toISOString(),
  durationMs: 1000,
}));

// Three seconds of silent 8-bit PCM. No external audio service.
const bytes = new Uint8Array(44 + 24_000).fill(128);
bytes.set([82,73,70,70,228,93,0,0,87,65,86,69,102,109,116,32,16,0,0,0,
  1,0,1,0,64,31,0,0,64,31,0,0,1,0,8,0,100,97,116,97,192,93,0,0]);
const audioUrl = URL.createObjectURL(new Blob([bytes], { type: "audio/wav" }));

createRoot(document.getElementById("root")!).render(
  <TranscriptViewer
    audioUrl={audioUrl}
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
