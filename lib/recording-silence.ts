import { generateAudioWaveform } from "@/lib/audio-waveform-server";

export async function isSilentRecording(url: string, jobId: string) {
  try {
    const source = new URL(url);
    if (source.protocol !== "https:") return false;
    if (!source.pathname.endsWith(".raw")) {
      const peaks = await generateAudioWaveform(url, `silence:${jobId}`);
      return peaks.length > 0 && peaks.every(peak => peak === 0);
    }

    // Recall mixed PCM has no container header. Stop reading at the first signal.
    const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(60_000) });
    if (!response.body) return false;
    const reader = response.body.getReader();
    try {
      if (response.status !== 200) return false;
      let bytes = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) return bytes > 0 && bytes % 2 === 0 && bytes === Number(response.headers.get("content-length"));
        if (value.some(byte => byte !== 0)) return false;
        bytes += value.length;
      }
    } finally {
      await reader.cancel();
    }
  } catch {
    // Unavailable media or a failed decoder is not evidence of silence.
    console.warn("recording_silence_check_inconclusive", { jobId });
    return false;
  }
}
