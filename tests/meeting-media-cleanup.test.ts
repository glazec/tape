import { afterEach, describe, expect, it, vi } from "vitest";

const { deleteObject, deleteObjectsUnderPrefix, select, where } = vi.hoisted(() => ({
  deleteObject: vi.fn(),
  deleteObjectsUnderPrefix: vi.fn(),
  select: vi.fn(),
  where: vi.fn(),
}));

vi.mock("@/db/client", () => ({
  db: {
    select,
  },
}));

vi.mock("@/lib/r2", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/r2")>(),
  deleteObject,
  deleteObjectsUnderPrefix,
  parseR2Env: vi.fn(() => ({ R2_BUCKET: "meeting-audio" })),
}));

describe("meeting media cleanup", () => {
  afterEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
  });

  it("removes only retired keys in this bucket and the private note prefix", async () => {
    select.mockReturnValue({
      from: () => ({ where }),
    });
    where.mockResolvedValue([{ objectKey: "reused" }]);
    deleteObject.mockResolvedValue(undefined);
    deleteObjectsUnderPrefix.mockResolvedValue(3);
    const { deleteMeetingMediaObjects } = await import(
      "@/lib/meeting-media-cleanup"
    );

    await expect(deleteMeetingMediaObjects("meeting_123", [
      { bucket: "meeting-audio", objectKey: "meetings/one/audio.mp3" },
      { bucket: "meeting-audio", objectKey: "meetings/one/frame.jpg" },
      { bucket: "other", objectKey: "foreign" },
      { bucket: "meeting-audio", objectKey: "reused" },
    ])).resolves.toEqual({
      deletedObjectCount: 5,
    });
    expect(deleteObject).toHaveBeenCalledTimes(2);
    expect(deleteObjectsUnderPrefix).toHaveBeenCalledWith("meetings/meeting_123/notes/");
    expect(deleteObject).toHaveBeenCalledWith({
      key: "meetings/one/audio.mp3",
    });
    expect(deleteObject).toHaveBeenCalledWith({
      key: "meetings/one/frame.jpg",
    });
  });
});
