import { createRoot } from "react-dom/client";
import { MeetingNotes } from "@/components/meeting-notes";

window.fetch = async (url, init) => {
  if (url !== "/api/meetings/demo/notes") return new Response(null, { status: 503 });
  const note = JSON.parse(sessionStorage.getItem("server") ?? '{"version":0,"content":"Draft"}');
  if (init?.method === "PUT") {
    if (document.querySelector<HTMLInputElement>("#offline")?.checked) {
      return new Response(null, { status: 503 });
    }
    const body = JSON.parse(String(init.body));
    if (body.version !== note.version) return new Response(null, { status: 409 });
    Object.assign(note, body, { version: note.version + 1 });
    sessionStorage.setItem("server", JSON.stringify(note));
  }
  document.body.dataset.saved = note.content;
  return Response.json(note);
};

createRoot(document.getElementById("root")!).render(<>
  <label><input type="checkbox" id="offline" />Offline</label>
  <button onClick={() => location.reload()}>Reopen notes</button>
  <MeetingNotes meetingId="demo" userId="tester" />
</>);
