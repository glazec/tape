// Scrape outside Inngest so a stalled scheduler cannot suppress its own signal.
// This gauge includes scheduled work. It is not the number of overdue jobs.
export async function readQueueDepth() {
  const response = await fetch("http://inngest.railway.internal:8288/metrics", {
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(3000),
  });
  if (!response.ok) throw new Error("Inngest metrics unavailable");
  const match = /^inngest_queue_depth[ \t]+([\d.eE+]+)[ \t]*\r?$/m.exec(await response.text());
  const depth = Number(match?.[1]);
  if (!Number.isSafeInteger(depth) || depth < 0) {
    throw new Error("Invalid Inngest queue depth");
  }
  return depth;
}

export function startQueueMonitor() {
  let failures = 0;
  async function sample() {
    try {
      const depth = await readQueueDepth();
      console.info("worker.queue.sample", { "queue.depth": depth, "queue.source": "inngest" });
      failures = 0;
    } catch {
      failures++;
      if (failures === 3) console.error("worker.queue.unavailable");
      else console.warn("worker.queue.sample_failed", { failures });
    }
  }
  void sample();
  return setInterval(sample, 60_000).unref();
}
