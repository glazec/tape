import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import ResearchPage from "@/app/research/page";

const mocks = vi.hoisted(() => ({
  getOrCreateWorkspaceForSessionUser: vi.fn(),
  researchMeetingIds: vi.fn(),
  getComposedMeetingForFollowup: vi.fn(),
  readMeetingResearch: vi.fn(),
}));
vi.mock("@/lib/auth-guards", () => ({ requireCurrentUser: async () => ({}) }));
vi.mock("@/lib/workspace", () => mocks);
vi.mock("@/db/client", () => mocks);
vi.mock("@/lib/meeting-composition", () => mocks);
vi.mock("@/components/app-shell", () => ({ AppShell: ({ children }: { children: React.ReactNode }) => children }));
vi.mock("@/lib/meeting-followup-source", () => ({
  getCurrentMeetingFollowup: () => ({ research: [{ question: "Visible?" }] }),
  getFollowupSourceHash: () => "current",
}));

it("rechecks composed access and current questions before rendering company research", async () => {
  mocks.getOrCreateWorkspaceForSessionUser.mockResolvedValue({ teamId: "team", userId: "reader" });
  mocks.researchMeetingIds.mockResolvedValue(["revoked", "shared"]);
  mocks.getComposedMeetingForFollowup.mockResolvedValueOnce(null).mockResolvedValueOnce({ title: "Shared meeting" });
  mocks.readMeetingResearch.mockResolvedValue([
    { question: "Old question", answer: "Private", status: "completed" },
    { question: "Visible?", answer: "Visible answer", status: "completed" },
  ]);
  const html = renderToStaticMarkup(await ResearchPage({ searchParams: Promise.resolve({}) }));
  expect(mocks.readMeetingResearch).toHaveBeenCalledOnce();
  expect(mocks.readMeetingResearch).toHaveBeenCalledWith("shared", "current");
  expect(html).toContain("Visible answer");
  expect(html).toContain("/meetings/shared#research-0");
  expect(html).not.toContain("Private");
});
