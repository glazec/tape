import { createRoot } from "react-dom/client";
import { MobileMeetingRecorder } from "@/components/mobile-meeting-recorder";
import { UploadDropzone } from "@/components/upload-dropzone";

const sample = new File(["synthetic audio"], "sample.webm", { type: "audio/webm" });
let active = false;
Object.defineProperty(navigator, "mediaDevices", { value: {
  async getUserMedia() {
    if (active) throw new Error("Recorder already open");
    active = true;
    return { getTracks: () => [{ stop() { active = false; } }] };
  },
}});
class Recorder extends EventTarget {
  static isTypeSupported(type: string) { return type.startsWith("audio/webm"); }
  mimeType = sample.type;
  state = "inactive";
  start() { this.state = "recording"; }
  stop() {
    this.state = "inactive";
    this.dispatchEvent(new BlobEvent("dataavailable", { data: sample }));
    this.dispatchEvent(new Event("stop"));
  }
}
Object.defineProperty(window, "MediaRecorder", { value: Recorder });
window.fetch = async (url, init) => {
  if (url === "/api/meetings/demo/uploads/audio") {
    if (active || !(init?.body instanceof FormData) || !init.body.get("meeting-audio")) {
      throw new Error("Recorder not released or missing audio");
    }
  }
  if (document.querySelector<HTMLInputElement>("#offline")?.checked) return new Response(null, { status: 503 });
  if (url === "/api/upload") return Response.json({ uploadId: "demo", uploadUrl: "/storage" });
  return Response.json({ meetingId: "demo", candidates: [], meetings: [] });
};
function drop() {
  const dataTransfer = new DataTransfer();
  dataTransfer.items.add(sample);
  document.querySelector('[name="meeting-audio"]')?.dispatchEvent(new DragEvent("drop", { bubbles: true, dataTransfer }));
}
createRoot(document.getElementById("root")!).render(<>
  <label><input type="checkbox" id="offline" />Offline</label>
  <button onClick={drop}>Drop sample recording</button>
  <UploadDropzone />
  <MobileMeetingRecorder meetingId="demo" meetingTitle="Sample" />
</>);
