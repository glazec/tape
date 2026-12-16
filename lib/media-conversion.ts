import { createWriteStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";

import { createReadUrl, putObject } from "@/lib/r2";
import {
  createProcessRunner,
  type ProcessRunner,
} from "@/lib/video-frame-ffmpeg";

type ConvertVideoObjectToAudioInput = {
  sourceObjectKey: string;
  audioObjectKey: string;
};

type MediaConversionDependencies = {
  createReadUrl: (input: { key: string }) => Promise<string>;
  ffmpegPath: string;
  putObject: (input: {
    key: string;
    body: Uint8Array;
    contentType: string;
  }) => Promise<void>;
  runProcess: ProcessRunner;
};

const MEDIA_CONVERSION_TIMEOUT_MS = 2 * 60 * 60 * 1_000;
const MAX_CONVERTED_AUDIO_BYTES = 256 * 1024 * 1024;

export function createMediaConversionAdapter(
  dependencies: MediaConversionDependencies,
) {
  return async function convertVideoObjectToAudio(
    input: ConvertVideoObjectToAudioInput,
  ) {
    const sourceUrl = await dependencies.createReadUrl({
      key: input.sourceObjectKey,
    });
    const body = await encodeMp3(sourceUrl, dependencies);

    await dependencies.putObject({
      key: input.audioObjectKey,
      body,
      contentType: "audio/mpeg",
    });
  };
}

// The bundled Linux ffmpeg crashes during DNS resolution. Give it a seekable
// local file and keep the signed URL out of the process arguments.
export async function recordingMp3(sourceUrl: string) {
  const directory = await mkdtemp(join(tmpdir(), "tape-export-"));
  try {
    const path = join(directory, "video.mp4");
    const response = await fetch(sourceUrl, {
      redirect: "error",
      signal: AbortSignal.timeout(600_000),
    });
    if (response.status !== 200 || !response.body) {
      await response.body?.cancel();
      throw new Error("Archived recording unavailable");
    }
    await response.body.pipeTo(Writable.toWeb(createWriteStream(path, { mode: 0o600 })));
    return await encodeMp3(path);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function encodeMp3(
  sourceUrl: string,
  dependencies: Pick<MediaConversionDependencies, "ffmpegPath" | "runProcess"> = {
    ffmpegPath: getFfmpegPath(),
    runProcess: createProcessRunner(),
  },
) {
  return dependencies.runProcess(
    dependencies.ffmpegPath,
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-i",
      sourceUrl,
      "-vn",
      "-map",
      "0:a:0",
      "-acodec",
      "libmp3lame",
      "-ar",
      "44100",
      "-ac",
      "2",
      "-b:a",
      "128k",
      "-f",
      "mp3",
      "pipe:1",
    ],
    {
      maxStdoutBytes: MAX_CONVERTED_AUDIO_BYTES,
      timeoutMs: MEDIA_CONVERSION_TIMEOUT_MS,
    },
  );
}

export const convertVideoObjectToAudio = createMediaConversionAdapter({
  createReadUrl,
  ffmpegPath: getFfmpegPath(),
  putObject,
  runProcess: createProcessRunner(),
});

function getFfmpegPath() {
  return (
    process.env.FFMPEG_PATH?.trim() ||
    process.env.FFMPEG_BIN?.trim() ||
    resolveBundledFfmpegPath() ||
    "ffmpeg"
  );
}

function resolveBundledFfmpegPath() {
  return process.platform === "win32"
    ? "node_modules/ffmpeg-static/ffmpeg.exe"
    : "node_modules/ffmpeg-static/ffmpeg";
}
