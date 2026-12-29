// @vitest-environment happy-dom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MeetingNotes } from "@/components/meeting-notes";

const props = { meetingId: "meeting-one", userId: "user-one" };
const key = "meeting-notes:user-one:meeting-one";
const response = (content = "", version = 0, status = 200) =>
  Response.json({ content, version }, { status });
const editor = () =>
  screen.getByRole("textbox", { name: "My notes" }) as HTMLTextAreaElement;
async function open() {
  const view = render(<MeetingNotes {...props} />);
  await waitFor(() => expect(editor().disabled).toBe(false));
  return view;
}

beforeEach(() => {
  sessionStorage.clear();
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response()));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("meeting notes editor", () => {
  it("pastes an image between text, enlarges it, and saves its resized width", async () => {
    const id = "11111111-1111-4111-8111-111111111111";
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValueOnce(response("BeforeAfter", 1));
    const view = await open();
    let finishUpload!: (response: Response) => void;
    const image = new File(["image"], "screenshot.png", { type: "image/png" });
    act(() => editor().focus());
    editor().setSelectionRange(6, 6);
    let saved: object;
    fetchMock.mockImplementation(async (_url, init) => {
      if (init?.method === "POST") {
        return new Promise((resolve) => { finishUpload = resolve; });
      }
      saved = JSON.parse(init?.body as string);
      return Response.json({ ...saved, version: 2 });
    });
    fireEvent.paste(editor(), {
      clipboardData: {
        files: [image],
        getData: (type: string) => type === "text/html"
          ? '<img src="https://example.test/screenshot.png" alt="Screenshot">'
          : "Screenshot",
      },
    });

    const thumbnail = await screen.findByRole("button", { name: "Enlarge note image" });
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/meetings/meeting-one/notes/images",
      expect.objectContaining({ method: "POST", body: image }),
    );
    expect(editor().value).toBe("Before");
    const trailing = screen.getByRole("textbox", { name: "Note 3" }) as HTMLTextAreaElement;
    expect(document.activeElement).toBe(trailing);
    expect(trailing.value).toBe("After");
    expect(within(thumbnail).getByRole("img").getAttribute("src")).toMatch(/^blob:/);
    fireEvent.change(trailing, { target: { value: "More After" } });

    const handle = screen.getByRole("slider", { name: "Image width" });
    vi.spyOn(thumbnail.closest("figure")!, "getBoundingClientRect").mockReturnValue({ width: 400 } as DOMRect);
    Object.defineProperty(handle, "setPointerCapture", { value: vi.fn() });
    const releasePointer = vi.fn(() => fireEvent.lostPointerCapture(handle, { pointerId: 1 }));
    Object.defineProperty(handle, "releasePointerCapture", { value: releasePointer });
    fireEvent.pointerDown(handle, { pointerId: 1, button: 0, clientX: 300 });
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 200 });
    fireEvent.keyDown(handle, { key: "Escape" });
    expect(releasePointer).toHaveBeenCalledWith(1);
    expect(thumbnail.parentElement!.style.width).toBe("75%");
    fireEvent.pointerDown(handle, { pointerId: 1, button: 0, clientX: 300 });
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 200 });
    expect(thumbnail.parentElement!.style.width).toBe("50%");
    expect(handle.getAttribute("aria-valuenow")).toBe("75");
    fireEvent.pointerUp(handle, { pointerId: 1, clientX: 200 });
    expect(handle.getAttribute("aria-valuenow")).toBe("50");
    fireEvent.keyDown(handle, { key: "ArrowRight" });
    expect(handle.getAttribute("aria-valuenow")).toBe("55");
    await act(async () => finishUpload(Response.json({ id }, { status: 201 })));

    fireEvent.click(thumbnail);
    const dialog = await screen.findByRole("dialog", { name: "Note image" });
    expect(within(dialog).getByRole("img").getAttribute("src")).toMatch(/^blob:/);
    fireEvent.click(within(dialog).getByRole("button", { name: "Actual size" }));
    expect(within(dialog).getByRole("button", { name: "Fit to view" })).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));

    await waitFor(() => expect(saved).toMatchObject({
      blocks: [
        { text: "Before" },
        { text: "", image: { id, width: 55 } },
        { text: "More After" },
      ],
    }));
    await screen.findByText("Saved");
    view.unmount();
    fetchMock.mockResolvedValueOnce(Response.json({ ...saved!, version: 2 }));
    await open();
    const loadedImage = screen.getByRole("button", { name: "Enlarge note image" });
    expect(loadedImage.parentElement!.style.width).toBe("55%");
    expect(within(loadedImage).getByRole("img").getAttribute("src")).toContain(id);
    fireEvent.click(screen.getByRole("button", { name: "Remove image" }));
    expect(screen.queryByRole("button", { name: "Enlarge note image" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(screen.getByRole("button", { name: "Enlarge note image" })).toBeTruthy();
  });

  it("waits for Undo to save before fetching an image whose removal was already saved", async () => {
    const id = "11111111-1111-4111-8111-111111111111";
    const note = { content: "Hello", blocks: [
      { id: "text", text: "Hello" },
      { id: "image", text: "", image: { id, width: 75 } },
    ] };
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValueOnce(Response.json({ ...note, version: 1 }));
    await open();
    fetchMock.mockResolvedValueOnce(Response.json({ ...note, blocks: note.blocks.slice(0, 1), version: 2 }));
    fireEvent.click(screen.getByRole("button", { name: "Remove image" }));
    await screen.findByText("Saved");
    fetchMock.mockResolvedValueOnce(Response.json({ ...note, version: 3 }));
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(screen.queryByRole("img", { name: "Pasted note image" })).toBeNull();
    const restored = await screen.findByRole("img", { name: "Pasted note image" });
    expect(restored.getAttribute("src")).toContain(id);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("keeps a failed picture visible and can retry without pasting again", async () => {
    await open();
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockRejectedValueOnce(new Error("Network error"));
    const image = new File(["image"], "screenshot.png", { type: "image/png" });
    fireEvent.paste(editor(), {
      clipboardData: {
        files: [image],
        getData: (type: string) => type === "text/plain" ? image.name : "",
      },
    });
    expect(screen.getByRole("button", { name: "Enlarge note image" })).toBeTruthy();
    const retry = await screen.findByRole("button", { name: "Retry upload" });
    expect(sessionStorage.getItem(key)).toBeNull();

    fetchMock.mockResolvedValueOnce(Response.json({ id: "11111111-1111-4111-8111-111111111111" }, { status: 201 }));
    fireEvent.click(retry);
    await waitFor(() => expect(sessionStorage.getItem(key)).toContain("11111111-1111-4111-8111-111111111111"));
    expect(screen.queryByRole("button", { name: "Retry upload" })).toBeNull();
  });

  it("resumes autosave when a retry succeeds after sign in", async () => {
    await open();
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValueOnce(Response.json({}, { status: 401 }));
    const image = new File(["image"], "screenshot.png", { type: "image/png" });
    fireEvent.paste(editor(), { clipboardData: { files: [image] } });
    await screen.findByText("Sign in again to upload.");
    expect(screen.getByRole("link", { name: "Sign in" })).toBeTruthy();

    const id = "11111111-1111-4111-8111-111111111111";
    fetchMock.mockImplementation(async (_url, init) => {
      if (init?.method === "POST") return Response.json({ id }, { status: 201 });
      return Response.json({ ...JSON.parse(init?.body as string), version: 1 });
    });
    fireEvent.click(screen.getByRole("button", { name: "Retry upload" }));
    await screen.findByText("Saved");
    expect(screen.queryByRole("link", { name: "Sign in" })).toBeNull();
    expect(fetchMock.mock.calls.at(-1)?.[1]).toMatchObject({
      method: "PUT",
      body: expect.stringContaining(id),
    });
  });

  it("pastes a table over a selection, previews it, saves and reloads Markdown", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(response("Replace me", 4));
    const view = await open();
    editor().setSelectionRange(0, 10);
    fireEvent.paste(editor(), {
      clipboardData: { files: [new File(["image"], "table.png", { type: "image/png" })], getData: (type: string) => type === "text/html"
        ? "<table><tr><td>Task</td><td>Owner</td></tr><tr><td>Review</td><td>Alice</td></tr></table>" : "Task\tOwner\nReview\tAlice" },
    });
    const markdown = editor().value;
    expect(markdown).toContain("| Task | Owner |");
    expect(markdown).not.toContain("Replace me");
    expect(editor().selectionStart).toBe(markdown.length);
    vi.mocked(fetch).mockResolvedValueOnce(response(markdown, 5));
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    expect(screen.getByRole("table")).toBeTruthy();
    expect(screen.queryByRole("textbox", { name: "My notes" })).toBeNull();
    await waitFor(() => expect(screen.getByText("Saved")).toBeTruthy());
    expect(JSON.parse(vi.mocked(fetch).mock.calls.at(-1)![1]!.body as string).content).toBe(markdown);
    view.unmount();
    vi.mocked(fetch).mockResolvedValueOnce(response(markdown, 5));
    await open();
    expect(editor().value).toBe(markdown);
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    expect(screen.getByRole("cell", { name: "Alice" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Write" }));
    expect(document.activeElement).toBe(editor());
  });

  it("separates a pasted table from surrounding text", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(response("BeforeAfter", 1));
    await open();
    editor().setSelectionRange(6, 6);
    fireEvent.paste(editor(), { clipboardData: { getData: (type: string) => type === "text/plain" ? "Task\tOwner\nReview\tAlice" : "" } });
    expect(editor().value).toContain("Before\n\n| Task");
    expect(editor().value).toContain("Alice |\n\nAfter");
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    expect(screen.getByRole("table")).toBeTruthy();
  });

  it("keeps code fences containing questions intact while typing", async () => {
    await open();
    fireEvent.change(editor(), { target: { value: "```text\nReady?\nYes\n```" } });
    expect(screen.getAllByRole("textbox")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    expect(screen.getByText(/Ready/, { selector: "code" }).closest("pre")).toBeTruthy();
  });

  it("preserves question blocks after a Markdown heading and completed list", async () => {
    await open();
    fireEvent.change(editor(), { target: { value: "# Planning\n\n- Discuss budget\n\nWho owns this?\nNext thought" } });
    expect(editor().value).toBe("# Planning\n\n- Discuss budget\n\nWho owns this?");
    expect((screen.getByRole("textbox", { name: "Note 2" }) as HTMLTextAreaElement).value).toBe("Next thought");
  });

  it("loads existing notes and explains privacy", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(response("Existing notes", 4));
    await open();
    expect(editor().value).toBe("Existing notes");
    expect(screen.getByText("Only visible to you")).toBeTruthy();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("autosaves after typing and retains the draft across page refresh renders", async () => {
    const view = await open();
    vi.mocked(fetch).mockResolvedValueOnce(
      response("Question for the team", 1),
    );
    fireEvent.change(editor(), { target: { value: "Question for the team" } });
    view.rerender(<MeetingNotes {...props} />);
    expect(editor().value).toBe("Question for the team");
    expect(sessionStorage.getItem(key)).toContain("Question for the team");
    await waitFor(() => expect(screen.getByText("Saved")).toBeTruthy());
    expect(fetch).toHaveBeenLastCalledWith(
      expect.stringContaining("/notes"),
      expect.objectContaining({
        method: "PUT",
        body: JSON.stringify({
          content: "Question for the team",
          blocks: [{ id: "legacy", text: "Question for the team" }],
          version: 0,
        }),
      }),
    );
    expect(sessionStorage.getItem(key)).toBeNull();
  });

  it("serializes saves while allowing typing during an in flight request", async () => {
    await open();
    let resolveSave!: (value: Response) => void;
    vi.mocked(fetch)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSave = resolve;
          }),
      )
      .mockResolvedValueOnce(response("Second draft", 2));
    fireEvent.change(editor(), { target: { value: "First draft" } });
    fireEvent.blur(editor());
    fireEvent.change(editor(), { target: { value: "Second draft" } });
    fireEvent.blur(editor());
    expect(fetch).toHaveBeenCalledTimes(2);
    await act(async () => resolveSave(response("First draft", 1)));
    await waitFor(() => expect(screen.getByText("Saved")).toBeTruthy());
    expect(fetch).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.objectContaining({
        body: JSON.stringify({
          content: "Second draft",
          blocks: [{ id: "legacy", text: "Second draft" }],
          version: 1,
        }),
      }),
    );
    expect(editor().value).toBe("Second draft");
  });

  it("preserves edits on network failure and retries", async () => {
    await open();
    vi.mocked(fetch).mockRejectedValueOnce(new Error("offline"));
    fireEvent.change(editor(), { target: { value: "Keep this" } });
    fireEvent.blur(editor());
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(editor().value).toBe("Keep this");
    expect(sessionStorage.getItem(key)).toContain("Keep this");
    vi.mocked(fetch).mockResolvedValueOnce(response("Keep this", 1));
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Saved")).toBeTruthy();
  });

  it("recovers a local draft after leaving and returning", async () => {
    sessionStorage.setItem(
      key,
      JSON.stringify({ content: "Recovered", version: 0 }),
    );
    vi.mocked(fetch)
      .mockResolvedValueOnce(response())
      .mockResolvedValueOnce(response("Recovered", 1));
    await open();
    expect(editor().value).toBe("Recovered");
    expect(await screen.findByText("Saved")).toBeTruthy();
  });

  it("blocks conflicting saves and supports explicitly loading the newer version", async () => {
    await open();
    vi.mocked(fetch).mockResolvedValueOnce(response("", 0, 409));
    fireEvent.change(editor(), { target: { value: "My draft" } });
    fireEvent.blur(editor());
    expect(
      await screen.findByText(/A newer version was saved in another tab/),
    ).toBeTruthy();
    fireEvent.blur(editor());
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(editor().value).toBe("My draft");
    vi.mocked(fetch).mockResolvedValueOnce(response("Newer saved notes", 2));
    fireEvent.click(screen.getByRole("button", { name: "Load saved notes" }));
    const dialog = await screen.findByRole("dialog");
    expect(fetch).toHaveBeenCalledTimes(2);
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Load saved notes" }),
    );
    await waitFor(() => expect(editor().value).toBe("Newer saved notes"));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("does not overwrite a newer remote note with a recovered stale draft", async () => {
    sessionStorage.setItem(
      key,
      JSON.stringify({ content: "Old draft", version: 1 }),
    );
    vi.mocked(fetch).mockResolvedValueOnce(response("Newer notes", 2));
    await open();
    expect(
      screen.getByText(/A newer version was saved in another tab/),
    ).toBeTruthy();
    expect(editor().value).toBe("Old draft");
    fireEvent.blur(editor());
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("lets users copy a conflicting draft and cancel replacement", async () => {
    sessionStorage.setItem(
      key,
      JSON.stringify({ content: "My draft", version: 1 }),
    );
    vi.mocked(fetch).mockResolvedValueOnce(response("Newer notes", 2));
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    await open();
    fireEvent.click(screen.getByRole("button", { name: "Copy my edits" }));
    expect(await screen.findByRole("button", { name: "Copied" })).toBeTruthy();
    expect(writeText).toHaveBeenCalledWith("My draft");
    fireEvent.click(screen.getByRole("button", { name: "Load saved notes" }));
    fireEvent.click(
      within(await screen.findByRole("dialog")).getByRole("button", {
        name: "Keep my edits",
      }),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(editor().value).toBe("My draft");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("selects the draft for manual copying when clipboard access fails", async () => {
    sessionStorage.setItem(
      key,
      JSON.stringify({ content: "My draft", version: 1 }),
    );
    vi.mocked(fetch).mockResolvedValueOnce(response("Newer notes", 2));
    vi.stubGlobal("navigator", {
      clipboard: { writeText: vi.fn().mockRejectedValue(new Error("denied")) },
    });
    await open();
    fireEvent.click(screen.getByRole("button", { name: "Copy my edits" }));
    expect(
      await screen.findByText(/Could not copy automatically/),
    ).toBeTruthy();
    await waitFor(() => {
      expect(editor().selectionStart).toBe(0);
      expect(editor().selectionEnd).toBe("My draft".length);
    });
    expect(screen.queryByRole("button", { name: "Copied" })).toBeNull();
  });

  it("does not claim new edits were copied while the clipboard request was pending", async () => {
    sessionStorage.setItem(
      key,
      JSON.stringify({ content: "My draft", version: 1 }),
    );
    vi.mocked(fetch).mockResolvedValueOnce(response("Newer notes", 2));
    let finishCopy!: () => void;
    vi.stubGlobal("navigator", {
      clipboard: {
        writeText: vi.fn().mockImplementation(
          () =>
            new Promise<void>((resolve) => {
              finishCopy = resolve;
            }),
        ),
      },
    });
    await open();
    fireEvent.click(screen.getByRole("button", { name: "Copy my edits" }));
    fireEvent.change(editor(), { target: { value: "Updated draft" } });
    await act(async () => finishCopy());
    expect(screen.queryByRole("button", { name: "Copied" })).toBeNull();
    expect(editor().value).toBe("Updated draft");
  });

  it("shows the length limit only when notes approach it", async () => {
    await open();
    expect(screen.queryByText(/characters remaining/)).toBeNull();
    fireEvent.change(editor(), { target: { value: "x".repeat(19_900) } });
    expect(screen.getByText("100 characters remaining")).toBeTruthy();
    vi.mocked(fetch).mockResolvedValueOnce(response("x".repeat(19_900), 1));
    fireEvent.blur(editor());
    expect(await screen.findByText("Saved")).toBeTruthy();
  });

  it("removes a local draft when its earlier save already reached the server", async () => {
    sessionStorage.setItem(
      key,
      JSON.stringify({ content: "Saved despite disconnect", version: 1 }),
    );
    vi.mocked(fetch).mockResolvedValueOnce(
      response("Saved despite disconnect", 2),
    );
    await open();
    expect(sessionStorage.getItem(key)).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("retries an initial load failure without accepting edits first", async () => {
    vi.mocked(fetch).mockRejectedValueOnce(new Error("offline"));
    render(<MeetingNotes {...props} />);
    expect(await screen.findByText("Could not load your notes.")).toBeTruthy();
    expect(editor().disabled).toBe(true);
    vi.mocked(fetch).mockResolvedValueOnce(response("Loaded", 2));
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(editor().value).toBe("Loaded"));
  });

  it("keeps a recovered conflict blocked after further editing and reopening", async () => {
    sessionStorage.setItem(
      key,
      JSON.stringify({ content: "Old draft", version: 1 }),
    );
    vi.mocked(fetch).mockResolvedValueOnce(response("Newer notes", 2));
    const view = await open();
    fireEvent.change(editor(), { target: { value: "Old draft plus edits" } });
    expect(JSON.parse(sessionStorage.getItem(key)!).version).toBe(1);
    view.unmount();
    vi.mocked(fetch).mockResolvedValueOnce(response("Newer notes", 2));
    await open();
    expect(
      screen.getByText(/A newer version was saved in another tab/),
    ).toBeTruthy();
    expect(editor().value).toBe("Old draft plus edits");
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("clears existing notes and warns before leaving with unsaved changes", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(response("Existing", 3));
    await open();
    fireEvent.change(editor(), { target: { value: "" } });
    const event = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    vi.mocked(fetch).mockResolvedValueOnce(response("", 4));
    fireEvent.blur(editor());
    expect(await screen.findByText("Saved")).toBeTruthy();
    expect(fetch).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.objectContaining({
        body: JSON.stringify({
          content: "",
          blocks: [{ id: "legacy", text: "" }],
          version: 3,
        }),
      }),
    );
  });
});
