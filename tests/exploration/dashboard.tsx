import { createRoot } from "react-dom/client";
import { MeetingLibrarySearch } from "@/components/meeting-library-search";

window.fetch = async () => new Response(null, { status: 204 });
createRoot(document.getElementById("root")!).render(
  <MeetingLibrarySearch controls={<>
    <input name="q" type="search" aria-label="Search meetings" />
    <select name="status"><option value="all">All</option><option value="ready">Ready</option></select>
    <button>Search</button>
  </>}>
    <output id="query" />
  </MeetingLibrarySearch>,
);
window.addEventListener("navigate", () => {
  const params = new URLSearchParams(document.body.dataset.route?.split("?")[1]);
  const field = document.querySelector<HTMLInputElement>('[name="q"]')!;
  if ((params.get("q") ?? "") !== field.value.trim()) throw new Error("Search text changed");
  document.getElementById("query")!.textContent = params.toString();
});
