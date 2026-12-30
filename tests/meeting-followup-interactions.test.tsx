// @vitest-environment happy-dom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { captureClientAction } from "@/lib/telemetry/client";
vi.mock("@/lib/telemetry/client", () => ({ captureClientAction: vi.fn() }));

const { refresh } = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));
import { MeetingFollowup } from "@/components/meeting-followup";
import { SPEAKER_LABELS_CHANGED, type MeetingConnection } from "@/lib/meeting-connections";

const result = {
  todos: [
    {
      person: "Momir Amidzic",
      text: "Momir Amidzic's team will discuss at IC.",
      timing: "tomorrow",
      evidence: [
        { segmentId: "one", quote: "We will discuss at IC tomorrow." },
      ],
    },
  ],
  research: [],
  dynamics: [
    {
      person: "Kezhen Chen",
      text: "Kezhen Chen's company seeks funding.",
      evidence: [{ segmentId: "two", quote: "We are raising." }],
    },
  ],
};
const props = {
  canGenerate: true,
  initialResult: null,
  meetingId: "meeting-one",
  meetingTitle: "AI Investment Discussion",
  meetingStartedAt: "2026-10-29T01:30:00Z",
  sourceHash: "a".repeat(64),
  segments: [
    { id: "one", startMs: 120000, speaker: "Momir Amidzic", text: "We will discuss at IC tomorrow." },
    { id: "two", startMs: 186000, speaker: "Kezhen Chen" },
  ],
};
const research = {
  question: "What evidence supports the savings claim?",
  context: "Momir requested benchmark evidence before the investment discussion.",
  evidenceToCollect: "Compare cost and success rate on representative tasks.",
  evidence: [{ segmentId: "one", quote: "We will discuss at IC tomorrow." }],
};
// The followup is always open now; keep the helper so each test still reads
// as "open the followup, then act".
const open = () => {
  expect(screen.getByRole("heading", { name: "From the transcript" })).toBeTruthy();
};
beforeEach(() => { vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json([null]))); });
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("meeting followup interaction", () => {
  it("keeps section hierarchy, item spacing and task targets consistent", () => {
    render(<MeetingFollowup {...props} initialResult={{ ...result, research: [research] }}
      todoControls={[{ key: "a".repeat(32), status: "todo", updatedAt: null }]} />);
    for (const name of ["To do list", "Offers and needs", "Research"]) {
      const heading = screen.getByRole("heading", { level: 3, name });
      expect(heading.className.split(" ")).toEqual(expect.arrayContaining([
        "text-[0.9375rem]", "font-semibold", "text-foreground",
      ]));
      expect(heading.closest(".space-y-11")).toBeTruthy();
    }
    const task = screen.getByRole("button", { name: /Mark done: Momir/ });
    expect(task.classList.contains("size-11")).toBe(true);
    expect(task.closest("ul")?.classList.contains("space-y-4")).toBe(true);
    expect(task.dataset.telemetryAction).toBe("todo_complete");
  });

  it("shows an ongoing topic with its participant, factual update and source", () => {
    render(<MeetingFollowup {...props} initialResult={{ ...result, ongoingProjects: [{
      topic: "Fundraising",
      update: "The company is raising a round.",
      evidence: [{ segmentId: "two", quote: "We are raising." }],
    }] }} />);
    expect(screen.getByRole("heading", { name: "Ongoing Project" })).toBeTruthy();
    expect(screen.getByText("Kezhen Chen · Fundraising")).toBeTruthy();
    expect(screen.getByText("The company is raising a round.")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "View source at 3:06" })).toHaveLength(2);
  });

  it("uses the shared item key and saved status on the meeting page", async () => {
    const key = "a".repeat(32);
    const fetch = vi.fn(async () => Response.json({ status: "cancelled" }));
    vi.stubGlobal("fetch", fetch);
    render(<MeetingFollowup {...props} initialResult={result} canGenerate={false}
      todoControls={[{ key, status: "done", updatedAt: null }]} />);
    fireEvent.click(screen.getByRole("button", { name: /More actions: Momir/ }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Cancel task" }));
    await waitFor(() => expect(screen.getByRole("button", { name: /Reopen: Momir/ })).toBeTruthy());
    expect(screen.getByText("All cancelled")).toBeTruthy();
    expect(fetch).toHaveBeenCalledWith("/api/meetings/meeting-one/todos", expect.objectContaining({
      method: "PATCH", body: JSON.stringify({ todoKey: key, status: "cancelled" }),
    }));
  });

  it("only advances the section progress after the server confirms a change", async () => {
    const save = vi.fn()
      .mockResolvedValueOnce(Response.json({ error: "Try later" }, { status: 500 }))
      .mockResolvedValueOnce(Response.json({ status: "done" }));
    vi.stubGlobal("fetch", save);
    const two = { ...result, todos: [...result.todos, { ...result.todos[0], person: "Alex", text: "Alex will follow up." }] };
    render(<MeetingFollowup {...props} initialResult={two} todoControls={[
      { key: "a".repeat(32), status: "done", updatedAt: null },
      { key: "b".repeat(32), status: "todo", updatedAt: null },
    ]} />);
    const markDone = screen.getByRole("button", { name: /Mark done: Alex/ });
    expect(screen.getByText(/1\s*\/\s*2/)).toBeTruthy();
    fireEvent.click(markDone);
    await screen.findByRole("alert");
    expect(screen.getByText(/1\s*\/\s*2/)).toBeTruthy();
    fireEvent.click(markDone);
    await screen.findByText(/2\s*\/\s*2/);
    expect(captureClientAction).toHaveBeenCalledWith("todo_complete_saved");
    expect(captureClientAction).toHaveBeenCalledTimes(1);
  });

  it("uses the latest saved progress when another reader updates the meeting", () => {
    const task = { key: "a".repeat(32), status: "todo" as const, updatedAt: null };
    const { rerender } = render(<MeetingFollowup {...props} initialResult={result} todoControls={[task]} />);
    expect(screen.getByText(/0\s*\/\s*1/)).toBeTruthy();
    rerender(<MeetingFollowup {...props} initialResult={result} todoControls={[
      { ...task, status: "done", updatedAt: "2026-12-30T15:00:00Z" },
    ]} />);
    expect(screen.getByText(/1\s*\/\s*1/)).toBeTruthy();
    expect(screen.getByRole("button", { name: /Undo completion: Momir/ })).toBeTruthy();
  });

  it("does not invent progress for readers without shared task states", () => {
    render(<MeetingFollowup {...props} initialResult={result} canGenerate={false} />);
    expect(screen.getByRole("heading", { name: "To do list" })).toBeTruthy();
    expect(screen.queryByText(/0\s*\/\s*1/)).toBeNull();
    expect(screen.queryByRole("button", { name: /Mark done/ })).toBeNull();
  });

  const connection: MeetingConnection = {
    kind: "team", name: null, company: "Citi", title: null,
    context: "Works with the debt financing team.", relationship: "works_with",
    speakerSegmentId: "one", evidence: [{ segmentId: "one" }],
  };

  it("keeps identical display names in separate identity groups and editor options", () => {
    render(<MeetingFollowup {...props} initialConnectionsRevision={"a".repeat(64)} segments={props.segments.map((segment, index) => ({
      ...segment, speaker: "Alex", meetingSpeakerId: `group${index}`, personId: null,
    }))} initialConnections={[connection, { ...connection, name: "Contact", speakerSegmentId: "two" }]} />);
    expect(screen.getAllByRole("heading", { name: "@Alex" })).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "Edit connection: Citi" }));
    expect(screen.getAllByRole("option", { name: "Alex" })).toHaveLength(2);
    expect((screen.getByLabelText("Mentioned by") as HTMLSelectElement).value).toBe("one");
  });

  it("shows external speakers before the current organization and displays mutual markers", () => {
    render(<MeetingFollowup {...props} initialConnections={[connection, { ...connection, name: "Contact", speakerSegmentId: "two", mutual: true }]} organizationDomains={["internal.test"]} participants={[{ name: "Momir Amidzic", email: "momir@internal.test" }, { name: "Kezhen Chen", email: "kezhen@external.test" }]} />);
    expect(screen.getAllByRole("heading", { level: 4 }).map(element => element.textContent)).toEqual(["@Kezhen Chen", "@Momir Amidzic"]);
    expect(screen.getByText("Mutual connection")).toBeTruthy();
  });

  it("shows every marked introduction before unmarked leads and edits the original index", async () => {
    const leads: MeetingConnection[] = [
      { ...connection, name: "Untracked" },
      ...(["todo", "done", "fail", "todo"] as const).map((progress, i) => ({
        ...connection, name: `Marked ${i}`, progress, speakerSegmentId: i === 0 ? "two" : "one",
      })),
    ];
    const fetcher = vi.fn().mockResolvedValue(Response.json({ connections: leads, revision: "b".repeat(64) }));
    vi.stubGlobal("fetch", fetcher);
    render(<MeetingFollowup {...props} initialConnections={leads} initialConnectionsRevision={"a".repeat(64)} />);
    const names = screen.getAllByRole("link").map(link => link.textContent).filter(name => name?.startsWith("Marked") || name === "Untracked");
    expect(names.at(-1)).toBe("Untracked");
    expect(names).toHaveLength(5);
    fireEvent.click(screen.getByRole("button", { name: "Edit connection: Marked 0" }));
    fireEvent.change(screen.getByLabelText("Introduction progress"), { target: { value: "none" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(fetcher).toHaveBeenCalledOnce());
    expect(JSON.parse(fetcher.mock.calls[0][1].body)).toMatchObject({ index: 1, changes: { progress: "none" } });
  });

  it("saves a correction and moves the connection to the chosen speaker", async () => {
    const corrected = { ...connection, name: "Corrected contact", context: "Corrected description", speakerSegmentId: "two", mutual: true };
    const fetcher = vi.fn().mockResolvedValue(Response.json({ connections: [corrected], revision: "b".repeat(64) }));
    vi.stubGlobal("fetch", fetcher);
    render(<MeetingFollowup {...props} initialConnections={[connection]} initialConnectionsRevision={"a".repeat(64)} />);
    fireEvent.click(screen.getByRole("button", { name: "Edit connection: Citi" }));
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Corrected contact" } });
    fireEvent.change(screen.getByLabelText("Description"), { target: { value: "Corrected description" } });
    fireEvent.change(screen.getByLabelText("Mentioned by"), { target: { value: "two" } });
    fireEvent.click(screen.getByLabelText("Mutual connection"));
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByRole("heading", { name: "@Kezhen Chen" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "@Momir Amidzic" })).toBeNull();
    expect(screen.getByRole("link", { name: "Corrected contact" })).toBeTruthy();
    const input = JSON.parse(fetcher.mock.calls[0][1].body);
    expect(input).toMatchObject({ index: 0, revision: "a".repeat(64), changes: { context: "Corrected description", speakerSegmentId: "two", mutual: true } });
    fireEvent.click(screen.getByRole("button", { name: "Edit connection: Corrected contact" }));
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
    expect(JSON.parse(fetcher.mock.calls[1][1].body).revision).toBe("b".repeat(64));
  });

  it("recovers a conflict with a reordered latest list and keeps the draft through a server refresh", async () => {
    const other = { ...connection, name: "Other contact" };
    const latest = { ...connection, context: "Someone else's correction" };
    const fetcher = vi.fn()
      .mockResolvedValueOnce(Response.json({ error: "Connections changed" }, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ connections: [other, latest], connectionIds: ["other", "target"], revision: "b".repeat(64) }))
      .mockResolvedValueOnce(Response.json({ connections: [other, { ...latest, context: "My draft" }], connectionIds: ["other", "target"], revision: "c".repeat(64) }));
    vi.stubGlobal("fetch", fetcher);
    const input = { ...props, initialConnections: [connection], initialConnectionIds: ["target"], initialConnectionsRevision: "a".repeat(64) };
    const view = render(<MeetingFollowup {...input} />);
    fireEvent.click(screen.getByRole("button", { name: "Edit connection: Citi" }));
    fireEvent.change(screen.getByLabelText("Description"), { target: { value: "My draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await screen.findByRole("alert");
    view.rerender(<MeetingFollowup {...input} initialConnections={[other, latest]} initialConnectionIds={["other", "target"]} initialConnectionsRevision={"b".repeat(64)} />);
    expect((screen.getByLabelText("Description") as HTMLTextAreaElement).value).toBe("My draft");
    fireEvent.click(screen.getByRole("button", { name: "Load latest version" }));
    await screen.findByText("Latest saved version");
    expect((screen.getByLabelText("Description") as HTMLTextAreaElement).value).toBe("My draft");
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(JSON.parse(fetcher.mock.calls[2][1].body)).toMatchObject({ index: 1, revision: "b".repeat(64), changes: { context: "My draft" } });
  });

  it("applies a deferred server snapshot when the user cancels editing", () => {
    const view = render(<MeetingFollowup {...props} initialConnections={[connection]} initialConnectionsRevision={"a".repeat(64)} />);
    fireEvent.click(screen.getByRole("button", { name: "Edit connection: Citi" }));
    view.rerender(<MeetingFollowup {...props} initialConnections={[{ ...connection, name: "New saved name" }]} initialConnectionsRevision={"b".repeat(64)} />);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByRole("button", { name: "Edit connection: New saved name" })).toBeTruthy();
  });

  it("respects another user's speaker rename after the local rename is acknowledged", () => {
    const input = { ...props, initialConnections: [connection] };
    const view = render(<MeetingFollowup {...input} />);
    act(() => window.dispatchEvent(new CustomEvent(SPEAKER_LABELS_CHANGED, { detail: [{ id: "one", speaker: "Local name" }] })));
    view.rerender(<MeetingFollowup {...input} segments={[{ ...props.segments[0], speaker: "Local name" }, props.segments[1]]} />);
    view.rerender(<MeetingFollowup {...input} segments={[{ ...props.segments[0], speaker: "Server name" }, props.segments[1]]} />);
    expect(screen.getByRole("heading", { name: "@Server name" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "@Local name" })).toBeNull();
  });

  it("updates organization order on identification and preserves identity through aliases and rollback", () => {
    render(<MeetingFollowup {...props} segments={[{ ...props.segments[0], speaker: "Speaker 1" }, props.segments[1]]}
      initialConnections={[connection, { ...connection, speakerSegmentId: "two" }]} organizationDomains={["internal.test"]}
      participants={[{ name: "Internal", email: "person@internal.test" }]} />);
    const names = () => screen.getAllByRole("heading", { level: 4 }).map(element => element.textContent);
    const change = (speaker: string, participantEmail?: string) => act(() => window.dispatchEvent(new CustomEvent(SPEAKER_LABELS_CHANGED, { detail: [{ id: "one", speaker, participantEmail }] })));
    change("Internal", "person@internal.test");
    expect(names()).toEqual(["@Kezhen Chen", "@Internal"]);
    change("Nickname");
    expect(names()).toEqual(["@Kezhen Chen", "@Nickname"]);
    change("External", "external@outside.test");
    expect(names()).toEqual(["@External", "@Kezhen Chen"]);
    change("Nickname", "person@internal.test");
    expect(names()).toEqual(["@Kezhen Chen", "@Nickname"]);
  });

  it("keeps an unsaved draft on failure and hides edit controls from readers", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ error: "Connections changed. Reload before saving." }, { status: 409 })));
    const view = render(<MeetingFollowup {...props} initialConnections={[connection]} initialConnectionsRevision={"a".repeat(64)} />);
    fireEvent.click(screen.getByRole("button", { name: "Edit connection: Citi" }));
    fireEvent.change(screen.getByLabelText("Description"), { target: { value: "Keep this draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Connections changed"));
    expect((screen.getByLabelText("Description") as HTMLTextAreaElement).value).toBe("Keep this draft");
    expect(screen.getByText(connection.context)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    view.unmount();
    render(<MeetingFollowup {...props} canGenerate={false} initialConnections={[connection]} initialConnectionsRevision={"a".repeat(64)} />);
    expect(screen.queryByRole("button", { name: "Edit connection: Citi" })).toBeNull();
  });

  it("shows saved connections when other summaries became stale after a rename, including for readers", () => {
    render(<MeetingFollowup {...props} canGenerate={false} initialConnections={[connection]} />);
    expect(screen.getByText("Potential connections")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "@Momir Amidzic" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Unnamed team" }).getAttribute("href")).toBe("#one");
    expect(screen.getByText("Works with")).toBeTruthy();
    expect(screen.queryByText("To do list")).toBeNull();
    expect(screen.queryByRole("button", { name: "Generate followup" })).toBeNull();
  });

  it("updates only referenced speaker groups optimistically, ignores other meetings, and rolls back", () => {
    render(<MeetingFollowup {...props} initialConnections={[connection, { ...connection, name: "Other team", speakerSegmentId: "two" }]} />);
    const update = (id: string, speaker: string) => act(() => {
      window.dispatchEvent(new CustomEvent(SPEAKER_LABELS_CHANGED, { detail: [{ id, speaker }] }));
    });
    update("foreign-segment", "Wrong meeting");
    expect(screen.queryByText("@Wrong meeting")).toBeNull();
    update("one", "Alice");
    expect(screen.getByRole("heading", { name: "@Alice" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "@Kezhen Chen" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "@Momir Amidzic" })).toBeNull();
    update("one", "Momir Amidzic");
    expect(screen.getByRole("heading", { name: "@Momir Amidzic" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "@Alice" })).toBeNull();
  });

  it("keeps long connection lists behind a disclosure and source quotes accessible", async () => {
    render(<MeetingFollowup {...props} initialConnections={Array.from({ length: 5 }, (_, index) => ({ ...connection, name: `Team ${index}` }))} />);
    const summary = screen.getByText("Show 2 more connections");
    expect(summary.closest("details")?.open).toBe(false);
    fireEvent.click(summary);
    expect(summary.closest("details")?.open).toBe(true);
    fireEvent.click(screen.getAllByRole("button", { name: "View source at 2:00" })[0]);
    expect(await screen.findByText("“We will discuss at IC tomorrow.”")).toBeTruthy();
  });

  it("copies a complete research prompt for a shared reader and confirms only after success", async () => {
    let resolve!: () => void;
    const writeText = vi.fn().mockImplementation(() => new Promise<void>((done) => { resolve = done; }));
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    render(<MeetingFollowup {...props} canGenerate={false} initialResult={{ ...result, research: [research] }} />);
    const copyButton = screen.getByRole("button", { name: `Copy research prompt: ${research.question}` });
    expect(document.getElementById(copyButton.getAttribute("aria-describedby")!)?.textContent).toBe(research.evidenceToCollect);
    const liveRegions = screen.getAllByRole("status");
    fireEvent.click(screen.getByRole("button", { name: `Copy research prompt: ${research.question}` }));
    expect(screen.queryByText("Research prompt copied")).toBeNull();
    const copied = writeText.mock.calls[0][0];
    for (const text of [research.question, research.context, research.evidenceToCollect, props.meetingTitle, props.meetingStartedAt, "/meetings/meeting-one", "Momir Amidzic at 2:00", research.evidence[0].quote, "primary sources", "unverified"]) {
      expect(copied).toContain(text);
    }
    expect(copied).not.toContain("We are raising.");
    await act(async () => resolve());
    const status = screen.getByText("Research prompt copied").closest('[role="status"]');
    expect(liveRegions).toContain(status);
    expect(status?.getAttribute("aria-atomic")).toBe("true");
    expect(screen.queryByRole("button", { name: "Regenerate" })).toBeNull();
  });

  it("folds questions after three and starts the original question without logging its text", async () => {
    const questions = Array.from({ length: 5 }, (_, index) => ({ ...research, question: "Private question " + index }));
    const fetch = vi.fn().mockImplementation(async () => Response.json(Array(5).fill(null), { headers: { "X-Research-Start": "yes" } }));
    vi.stubGlobal("fetch", fetch);
    render(<MeetingFollowup {...props} initialResult={{ ...result, research: questions }} />);
    const more = screen.getByText("2 more questions");
    expect(more.closest("details")?.open).toBe(false);
    expect(document.getElementById("research-2")?.closest("details")).toBeNull();
    expect(document.getElementById("research-3")?.closest("details")).toBe(more.closest("details"));
    fireEvent.click(more);
    await waitFor(() => expect(captureClientAction).toHaveBeenCalledWith("research_more_expand"));
    const buttons = await screen.findAllByText("Start research");
    expect(buttons[4].dataset.telemetryAction).toBe("research_start");
    fireEvent.click(buttons[4]);
    await waitFor(() => expect(captureClientAction).toHaveBeenCalledWith("research_start_accepted"));
    expect(fetch).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ method: "POST", body: '{"index":4}' }));
    expect(JSON.stringify(vi.mocked(captureClientAction).mock.calls)).not.toContain("Private question");
  });

  it("combines only missing sections and keeps populated ones", () => {
    const { rerender } = render(<MeetingFollowup {...props} initialResult={{ ...result, todos: [] }} />);
    expect(screen.getByText("No explicit next actions.")).toBeTruthy();
    expect(screen.getByText("Offers and needs")).toBeTruthy();
    expect(screen.queryByText("To do list")).toBeNull();
    rerender(<MeetingFollowup {...props} initialResult={{ ...result, dynamics: [] }} />);
    expect(screen.getByText("No explicit offers or needs.")).toBeTruthy();
    expect(screen.getByText("To do list")).toBeTruthy();
    expect(screen.queryByText("Offers and needs")).toBeNull();
  });

  it("shows results before unstarted questions and keeps the report separate from the prompt", async () => {
    const answer = "Costs fell. The sample is small.";
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json([
      null, { status: "completed", answer, report: answer + "\n---\n# Cost comparison\n\n## Verified figures\nDetails." },
    ])));
    render(<MeetingFollowup {...props} initialResult={{ ...result, research: [
      { ...research, question: "What remains open?" }, research,
    ] }} />);
    await screen.findByText("1/1 complete");
    expect(screen.getByText(answer)).toBeTruthy();
    const heading = screen.getByText("Cost comparison");
    fireEvent.click(heading.closest("summary")!);
    expect(heading.closest("details")?.open).toBe(true);
    expect(heading.closest("details")?.textContent).toContain(research.context);
    const more = screen.getByText("1 more question");
    expect(more.closest("details")?.open).toBe(false);
    fireEvent.click(more);
    expect(screen.getByText("What remains open?")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "View full report" }));
    expect((await screen.findByRole("dialog")).textContent).toContain("Verified figures");
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
  });

  it("reports clipboard failure without claiming success and allows retry", async () => {
    const writeText = vi.fn().mockRejectedValueOnce(new Error("denied")).mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    render(<MeetingFollowup {...props} initialResult={{ ...result, research: [research] }} />);
    const button = screen.getByRole("button", { name: `Copy research prompt: ${research.question}` });
    fireEvent.click(button);
    expect((await screen.findByRole("alert")).textContent).toContain("Could not copy");
    expect(screen.queryByText("Research prompt copied")).toBeNull();
    fireEvent.click(button);
    await screen.findByText("Research prompt copied");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps source controls separate from copying and hides research when empty", async () => {
    const writeText = vi.fn();
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const { rerender } = render(<MeetingFollowup {...props} initialResult={{ todos: [], dynamics: [], research: [research] }} />);
    fireEvent.click(screen.getByRole("button", { name: "View source at 2:00" }));
    await screen.findByRole("dialog");
    expect(writeText).not.toHaveBeenCalled();
    rerender(<MeetingFollowup {...props} key="empty" initialResult={result} />);
    expect(screen.queryByText("Research")).toBeNull();
  });

  it("auto generates once when no followup exists", async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json({ result }));
    vi.stubGlobal("fetch", fetch);
    const { rerender } = render(<MeetingFollowup {...props} autoGenerate />);
    expect(screen.getByText("Writing followup from the transcript…")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Generate followup" })).toBeNull();
    await screen.findByText("@Momir Amidzic");
    rerender(<MeetingFollowup {...props} autoGenerate />);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])("restarts the speaker edit delay and generates once (manual = %s)", async (manual) => {
    vi.useFakeTimers();
    try {
      const fetch = vi.fn().mockResolvedValue(Response.json({ result }));
      vi.stubGlobal("fetch", fetch);
      const firstSave = Date.now();
      const { rerender } = render(<MeetingFollowup {...props} autoGenerate lastSpeakerEditMs={firstSave} />);
      await act(() => vi.advanceTimersByTimeAsync(45_000));
      const sourceHash = "b".repeat(64);
      rerender(<MeetingFollowup {...props} autoGenerate lastSpeakerEditMs={Date.now()} sourceHash={sourceHash} />);
      await act(() => vi.advanceTimersByTimeAsync(59_999));
      expect(fetch).not.toHaveBeenCalled();
      if (manual) {
        await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Generate followup" })); });
        expect(fetch).toHaveBeenCalledTimes(1);
      }
      await act(() => vi.advanceTimersByTimeAsync(60_000));
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(fetch.mock.calls[0][1].body).toBe(JSON.stringify({ sourceHash }));
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits for the background job before generating a just finished transcript", async () => {
    vi.useFakeTimers();
    const fetch = vi.fn().mockResolvedValue(Response.json({ result }));
    vi.stubGlobal("fetch", fetch);
    render(<MeetingFollowup {...props} autoGenerate waitForBackground />);
    expect(screen.getByText("Writing followup from the transcript…")).toBeTruthy();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetch).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(fetch).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it("does not auto generate when a followup already exists", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    render(<MeetingFollowup {...props} autoGenerate initialResult={result} />);
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(fetch).not.toHaveBeenCalled();
  });

  it("generates on demand, displays explicit names and links to transcript evidence", async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json({ result }));
    vi.stubGlobal("fetch", fetch);
    render(<MeetingFollowup {...props} />);
    expect(fetch).not.toHaveBeenCalled();
    open();
    fireEvent.click(screen.getByRole("button", { name: "Generate followup" }));
    await screen.findByText("@Momir Amidzic");
    expect(screen.getByText("To do list")).toBeTruthy();
    expect(screen.getByText("Offers and needs")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "View source at 2:00" }));
    expect(await screen.findByText("“We will discuss at IC tomorrow.”")).toBeTruthy();
    const transcriptLink = screen.getByRole("link", { name: "View in transcript" });
    expect(transcriptLink.getAttribute("href")).toBe("#one");
    fireEvent.click(transcriptLink);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.queryByRole("button", { name: "Regenerate" })).toBeNull();
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({
      sourceHash: props.sourceHash,
    });
    expect(screen.getAllByRole("status").some((status) => status.textContent === "Followup ready.")).toBe(true);
  });

  it("shows the exact source on hover and dismisses with Escape", async () => {
    render(<MeetingFollowup {...props} initialResult={result} />);
    open();
    const source = screen.getByRole("button", { name: "View source at 2:00" });
    fireEvent.pointerEnter(source, { pointerType: "mouse" });
    fireEvent.mouseEnter(source);
    fireEvent.mouseMove(source);
    expect(await screen.findByRole("dialog")).toBeTruthy();
    expect(screen.getByText("“We will discuss at IC tomorrow.”")).toBeTruthy();
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.queryByRole("button", { name: "Regenerate" })).toBeNull();
  });

  it("shows saved results to readers without generation controls", () => {
    render(
      <MeetingFollowup {...props} canGenerate={false} initialResult={result} />,
    );
    open();
    expect(screen.getByText("@Kezhen Chen")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Regenerate" })).toBeNull();
    expect(screen.getByRole("button", { name: "View source at 2:00" })).toBeTruthy();
  });

  it("hides empty followup from readers", () => {
    const { container } = render(
      <MeetingFollowup {...props} canGenerate={false} />,
    );
    expect(container.innerHTML).toBe("");
  });

  it("preserves a previous valid result on provider failure and offers Retry", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          Response.json(
            { error: "Could not generate the followup. Please try again." },
            { status: 502 },
          ),
        ),
    );
    render(<MeetingFollowup {...props} autoGenerate needsTranslation initialResult={result} />);
    open();
    expect((await screen.findByRole("alert")).textContent).toContain(
      "try again",
    );
    expect(screen.getByText("@Momir Amidzic")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
  });

  it("removes stale results and refreshes after a source or access change", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          Response.json({ error: "The transcript changed." }, { status: 409 }),
        ),
    );
    render(<MeetingFollowup {...props} autoGenerate needsTranslation initialResult={result} />);
    open();
    await screen.findByRole("alert");
    expect(screen.queryByText("@Momir Amidzic")).toBeNull();
    expect(refresh).toHaveBeenCalled();
  });

  it("blocks duplicate clicks and cancels UI updates when changing meetings", async () => {
    let resolve!: (value: Response) => void;
    const fetch = vi.fn().mockImplementation(
      () =>
        new Promise<Response>((done) => {
          resolve = done;
        }),
    );
    vi.stubGlobal("fetch", fetch);
    const { unmount } = render(<MeetingFollowup {...props} />);
    open();
    const button = screen.getByRole("button", { name: "Generate followup" });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(
      screen
        .getByRole("button", { name: "Preparing followup…" })
        .hasAttribute("disabled"),
    ).toBe(true);
    unmount();
    expect(fetch.mock.calls[0][1].signal.aborted).toBe(true);
    await act(async () => resolve(Response.json({ result })));
  });

  it("shows truthful empty results", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          Response.json({ result: { todos: [], dynamics: [] } }),
        ),
    );
    render(<MeetingFollowup {...props} />);
    open();
    fireEvent.click(screen.getByRole("button", { name: "Generate followup" }));
    await waitFor(() =>
      expect(screen.getByText("No explicit next actions, offers or needs.")).toBeTruthy(),
    );
    expect(screen.queryByText("Offers and needs")).toBeNull();
  });
});

it("localizes followup controls and relationship labels for Chinese readers", async () => {
  const connection: MeetingConnection = {
    kind: "person", name: "林舟", company: null, title: null, mutual: true,
    relationship: "offered_introduction", context: "愿意介绍负责基础设施的同事。",
    speakerSegmentId: "one", evidence: [{ segmentId: "one" }],
  };
  render(<MeetingFollowup {...props} preferredLanguage="zh-CN" initialResult={{ ...result, research: [research], connections: [connection] }} />);
  for (const name of ["会后跟进", "待办事项", "双方需求与资源", "研究", "潜在人脉"]) {
    expect(screen.getByRole("heading", { name })).toBeTruthy();
  }
  expect(screen.getByText("愿意引荐")).toBeTruthy();
  expect(screen.getByText("共同人脉")).toBeTruthy();
  fireEvent.click(screen.getAllByRole("button", { name: "查看 2:00 的原文" })[0]);
  expect(await screen.findByRole("link", { name: "查看逐字稿" })).toBeTruthy();
  expect(screen.queryByRole("heading", { name: "From the transcript" })).toBeNull();
});

it("shows two sentences and opens the saved research without leaving Tape", async () => {
  const answer = "Savings were 20%. The trial covered only two sites.";
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json([
    { status: "completed", answer, report: answer + "\n\n---\n\n## Trial data\n\n[Source](https://example.com/study)" },
  ])));
  render(<MeetingFollowup {...props} initialResult={{ ...result, research: [research] }} />);
  expect(await screen.findByText(answer)).toBeTruthy();
  expect(screen.getByText("Completed")).toBeTruthy();
  expect(screen.queryByText("Trial data")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "View full report" }));
  expect(await screen.findByText("Trial data")).toBeTruthy();
  expect(screen.getByRole("link", { name: "Source" }).getAttribute("href")).toBe("https://example.com/study");
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
});

it("refreshes active research and shows the Chinese report control when ready", async () => {
  vi.useFakeTimers();
  try {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(Response.json([{ status: "working" }]))
      .mockResolvedValueOnce(Response.json([{ status: "completed", answer: "增长了 25%。基数为 80 万。", report: "报告正文" }]));
    vi.stubGlobal("fetch", fetcher);
    await act(async () => {
      render(<MeetingFollowup {...props} preferredLanguage="zh-CN" initialResult={{ ...result, research: [research] }} />);
    });
    expect(screen.getByText("研究中")).toBeTruthy();
    expect(screen.queryByText("查看全文")).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    expect(screen.getByText("已完成")).toBeTruthy();
    expect(screen.getByText("增长了 25%。基数为 80 万。")).toBeTruthy();
    expect(screen.getByText("查看全文")).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    expect(fetcher).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});
