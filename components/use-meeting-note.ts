"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  normalizeNoteBlocks,
  noteContent,
  noteBlockSchema,
  type NoteBlock,
} from "@/lib/meeting-note-document";

type Note = { content: string; version: number; blocks: NoteBlock[] };
export type DraftNoteBlock = NoteBlock & { pendingImage?: true };
const blocksForSave = (blocks: DraftNoteBlock[]) => blocks.filter((block) => !block.pendingImage);
const noteImageIds = (blocks: NoteBlock[]) =>
  new Set(blocks.flatMap((block) => block.image ? [block.image.id] : []));
type Status =
  | "loading"
  | "idle"
  | "unsaved"
  | "saving"
  | "saved"
  | "error"
  | "conflict";
const sameBlocks = (a: NoteBlock[], b: NoteBlock[]) =>
  JSON.stringify(a) === JSON.stringify(b);
function readNote(note: {
  content: string;
  version: number;
  blocks?: NoteBlock[] | null;
}): Note {
  const parsed = noteBlockSchema.array().min(1).max(100).safeParse(note.blocks);
  return {
    ...note,
    blocks: normalizeNoteBlocks(
      note.content,
      parsed.success ? parsed.data : undefined,
    ),
  };
}

export function useMeetingNote(meetingId: string, userId: string) {
  const [blocks, setBlocks] = useState<DraftNoteBlock[]>([
    { id: "legacy", text: "" },
  ]);
  const [status, setStatus] = useState<Status>("loading");
  const [savedImageIds, setSavedImageIds] = useState<Set<string> | null>(null);
  const loaded = savedImageIds !== null;
  const [requiresSignIn, setRequiresSignIn] = useState(false);
  const sessionExpired = useRef(false);
  const requireSignIn = useCallback(() => {
    sessionExpired.current = true;
    setRequiresSignIn(true);
    setStatus("error");
  }, []);
  const restoreSession = useCallback(() => {
    if (!sessionExpired.current) return;
    sessionExpired.current = false;
    setRequiresSignIn(false);
  }, []);
  const draft = useRef<DraftNoteBlock[]>([{ id: "legacy", text: "" }]);
  const saved = useRef<Note | null>(null);
  const draftVersion = useRef(0);
  const saving = useRef(false);
  const conflict = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const url = `/api/meetings/${encodeURIComponent(meetingId)}/notes`;
  const draftKey = `meeting-notes:${userId}:${meetingId}`;

  const retainDraft = useCallback(() => {
    try {
      const persistable = blocksForSave(draft.current);
      if (saved.current && !sameBlocks(persistable, saved.current.blocks)) {
        sessionStorage.setItem(
          draftKey,
          JSON.stringify({
            content: noteContent(persistable),
            blocks: persistable,
            version: draftVersion.current,
          }),
        );
      } else {
        sessionStorage.removeItem(draftKey);
      }
    } catch {
      // Saving to the server still works when browser storage is unavailable.
    }
  }, [draftKey]);

  const load = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const response = await fetch(url, { cache: "no-store", signal });
        if (signal?.aborted) return;
        if (response.status === 401) {
          requireSignIn();
          return;
        }
        if (!response.ok) throw new Error("Could not load notes");
        const note = readNote(await response.json());
        if (signal?.aborted) return;
        let recovered: Note | null = null;
        try {
          const stored = JSON.parse(sessionStorage.getItem(draftKey) ?? "null");
          if (
            stored &&
            typeof stored.content === "string" &&
            Number.isInteger(stored.version)
          ) {
            recovered = readNote(stored);
          }
        } catch {
          // Browser storage is optional.
        }
        saved.current = note;
        draftVersion.current =
          recovered && !sameBlocks(recovered.blocks, note.blocks)
            ? recovered.version
            : note.version;
        draft.current = recovered?.blocks ?? note.blocks;
        conflict.current = Boolean(
          recovered &&
          !sameBlocks(recovered.blocks, note.blocks) &&
          recovered.version !== note.version,
        );
        retainDraft();
        setBlocks(draft.current);
        setSavedImageIds(noteImageIds(note.blocks));
        setStatus(
          conflict.current
            ? "conflict"
            : sameBlocks(draft.current, note.blocks)
              ? note.content
                ? "saved"
                : "idle"
              : "unsaved",
        );
      } catch {
        if (!signal?.aborted) setStatus("error");
      }
    },
    [draftKey, retainDraft, requireSignIn, url],
  );

  const save = useCallback(async () => {
    if (!saved.current || saving.current || conflict.current || sessionExpired.current) return;
    saving.current = true;
    try {
      let persistable = blocksForSave(draft.current);
      while (!sessionExpired.current && !sameBlocks(persistable, saved.current.blocks)) {
        setStatus("saving");
        const next: Note = {
          content: noteContent(persistable),
          blocks: persistable,
          version: saved.current.version,
        };
        const response: Response = await fetch(url, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(next),
          keepalive:
            new TextEncoder().encode(JSON.stringify(next)).length < 60_000,
        });
        if (response.status === 401) {
          requireSignIn();
          return;
        }
        if (response.status === 409) {
          conflict.current = true;
          setStatus("conflict");
          return;
        }
        if (!response.ok) throw new Error("Could not save notes");
        const result: Note = await response.json();
        saved.current = {
          ...readNote(result),
          blocks: result.blocks ?? next.blocks,
        };
        setSavedImageIds(noteImageIds(saved.current.blocks));
        draftVersion.current = saved.current.version;
        retainDraft();
        persistable = blocksForSave(draft.current);
      }
      setStatus("saved");
    } catch {
      setStatus("error");
    } finally {
      saving.current = false;
    }
  }, [retainDraft, requireSignIn, url]);

  useEffect(() => {
    const controller = new AbortController();
    // Loading updates state only after the external request resolves.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  useEffect(() => {
    if (!loaded || status !== "unsaved") return;
    timer.current = setTimeout(() => void save(), 700);
    return () => {
      if (timer.current) clearTimeout(timer.current);
    };
  }, [blocks, loaded, save, status]);

  useEffect(() => {
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (saved.current && !sameBlocks(draft.current, saved.current.blocks)) {
        event.preventDefault();
        event.returnValue = "";
      }
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") void save();
    };
    window.addEventListener("beforeunload", beforeUnload);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.removeEventListener("beforeunload", beforeUnload);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      void save();
    };
  }, [save]);

  const change = useCallback(
    (next: DraftNoteBlock[] | ((current: DraftNoteBlock[]) => DraftNoteBlock[])) => {
      draft.current = typeof next === "function" ? next(draft.current) : next;
      setBlocks(draft.current);
      retainDraft();
      if (!conflict.current) setStatus("unsaved");
    },
    [retainDraft],
  );

  function reload() {
    try {
      sessionStorage.removeItem(draftKey);
    } catch {
      /* Storage is optional. */
    }
    setStatus("loading");
    setSavedImageIds(null);
    void load();
  }

  function retry() {
    if (loaded) void save();
    else {
      setStatus("loading");
      void load();
    }
  }

  return { blocks, change, status, loaded, savedImageIds, save, reload, retry, requiresSignIn, requireSignIn, restoreSession };
}
