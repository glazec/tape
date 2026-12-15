import { and, eq, inArray } from "drizzle-orm";

import { db } from "@/db/client";
import { mediaAssets } from "@/db/schema";
import { deleteObject, deleteObjectsUnderPrefix, meetingNoteImagesPrefix, parseR2Env } from "@/lib/r2";

export type StoredAsset = { bucket: string; objectKey: string };

export async function deleteMeetingMediaObjects(meetingId: string, assets: StoredAsset[]) {
  const { R2_BUCKET } = parseR2Env(process.env);
  const keys = assets.filter((asset) => asset.bucket === R2_BUCKET).map((asset) => asset.objectKey);
  const noteImageCount = await deleteObjectsUnderPrefix(meetingNoteImagesPrefix(meetingId));
  let deletedObjectCount = noteImageCount;
  // An upload key can have been reattached by the time a delayed retry runs.
  for (let offset = 0; offset < keys.length; offset += 10) {
    const batch = keys.slice(offset, offset + 10);
    const live = await db.select({ objectKey: mediaAssets.objectKey }).from(mediaAssets)
      .where(and(eq(mediaAssets.bucket, R2_BUCKET), inArray(mediaAssets.objectKey, batch)));
    const unused = batch.filter((key) => !live.some((asset) => asset.objectKey === key));
    await Promise.all(unused.map((key) => deleteObject({ key })));
    deletedObjectCount += unused.length;
  }
  return { deletedObjectCount };
}
