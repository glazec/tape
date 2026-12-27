import { createRoot } from "react-dom/client";
import { OrganizationSwitcher } from "@/components/organization-switcher";
import { MeetingShareButton } from "@/components/share-dialog";

const organizations = ["red", "blue"].map(teamId => ({ teamId, teamName: teamId }));
let teamId = "red";
const recipients = new Set<string>();
window.fetch = async (url, init) => {
  const body = JSON.parse(String(init?.body ?? "{}"));
  if (url === "/api/organizations") {
    if (init?.method === "POST") teamId = body.teamId;
    return Response.json({ organizations, teamId });
  }
  const target = new URL(String(url), "https://example.invalid");
  if (target.pathname !== "/api/meetings/demo/share") return new Response(null, { status: 404 });
  if (teamId !== "red") throw new Error("Old workspace share request");
  if (init?.method === "POST" && body.email && !body.preview) recipients.add(body.email);
  if (init?.method === "DELETE") recipients.delete(target.searchParams.get("email") ?? "");
  return Response.json({ email: body.email, shares: Array.from(recipients, email => ({ email, id: email, scope: "meeting" })) });
};
const root = createRoot(document.getElementById("root")!);
function render() {
  root.render(<>
    <OrganizationSwitcher />
    {teamId === "red" && <MeetingShareButton instanceId="demo" meetingId="demo"
      initialAccessPeople={[]} initialShares={[]} teamMembers={[{ email: "alex@example.invalid", name: "Alex" }]} />}
  </>);
}
window.addEventListener("navigate", render);
render();
