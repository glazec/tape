import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";

import manifest from "@/app/manifest";
import { SERVICE_WORKER_PATH } from "@/lib/pwa";

describe("PWA manifest", () => {
  const result = manifest();

  it("launches the workspace as a standalone app", () => {
    expect(result.start_url).toBe("/dashboard");
    expect(result.scope).toBe("/");
    expect(result.display).toBe("standalone");
    expect(result.short_name).toBe("Tape");
  });

  it("ships any and maskable icons at 192 and 512", () => {
    const icons = result.icons ?? [];
    for (const purpose of ["any", "maskable"]) {
      const sizes = icons.filter((icon) => icon.purpose === purpose).map((icon) => icon.sizes);
      expect(sizes).toEqual(expect.arrayContaining(["192x192", "512x512"]));
    }
    for (const icon of icons) {
      expect(() => readFileSync(`public${icon.src}`)).not.toThrow();
    }
  });

  it("offers phone recording as a home screen shortcut", () => {
    expect(result.shortcuts?.map((shortcut) => shortcut.url)).toContain(
      "/meetings/new?source=phone",
    );
  });
});

describe("service worker", () => {
  const worker = readFileSync("public/tape-sw.js", "utf8");

  function loadWorker() {
    const origin = "https://tape.example";
    const response = new Response("asset");
    Object.defineProperty(response, "type", { value: "basic" });
    const fetch = vi.fn().mockResolvedValue(response);
    const cache = {
      match: vi.fn().mockResolvedValue(undefined),
      put: vi.fn().mockResolvedValue(undefined),
      keys: vi.fn().mockResolvedValue([]),
    };
    const caches = {
      open: vi.fn().mockResolvedValue(cache),
      match: vi.fn().mockResolvedValue(undefined),
    };
    const addEventListener = vi.fn();
    runInNewContext(worker, { self: { location: { origin }, addEventListener }, Response, URL, caches, fetch });
    const handleFetch = addEventListener.mock.calls.find(([name]) => name === "fetch")?.[1];

    function request(path: string, mode: RequestMode = "same-origin") {
      const respondWith = vi.fn<(response: Promise<Response>) => void>();
      const background: Promise<unknown>[] = [];
      handleFetch({
        request: { url: `${origin}${path}`, mode, method: "GET", headers: new Headers() },
        respondWith,
        waitUntil: (work: Promise<unknown>) => background.push(work),
      });
      return { respondWith, background, response: respondWith.mock.calls[0]?.[0] };
    }

    return { cache, caches, fetch, request, response };
  }

  it("registers the same file OneSignal uses so only one worker owns scope /", () => {
    expect(SERVICE_WORKER_PATH).toBe("/OneSignalSDKWorker.js");
  });

  it("uses the network for meeting pages and leaves API and RSC requests to the browser", async () => {
    const worker = loadWorker();
    expect(await worker.request("/meetings/private", "navigate").response).toBe(worker.response);
    expect(worker.request("/api/meetings").respondWith).not.toHaveBeenCalled();
    expect(worker.request("/meetings/private?_rsc=123").respondWith).not.toHaveBeenCalled();
    expect(worker.caches.open).not.toHaveBeenCalled();
  });

  it("serves the offline screen and its precached icon when a navigation fails", async () => {
    const worker = loadWorker();
    const offline = new Response(readFileSync("public/offline.html", "utf8"));
    const icon = new Response();
    worker.fetch.mockRejectedValue(new Error("offline"));
    worker.caches.match.mockResolvedValueOnce(offline).mockResolvedValueOnce(icon);

    expect(await worker.request("/dashboard", "navigate").response).toBe(offline);
    const asset = worker.request("/icons/icon-192.png");
    expect(await asset.response).toBe(icon);
    await Promise.all(asset.background);
  });

  it("reuses cached build assets without a network request", async () => {
    const worker = loadWorker();
    worker.cache.match.mockResolvedValue(worker.response);
    expect(await worker.request("/_next/static/chunk.js").response).toBe(worker.response);
    expect(worker.fetch).not.toHaveBeenCalled();
  });

  it("serves online assets when cache reads fail or a cache write exceeds quota", async () => {
    const worker = loadWorker();
    worker.caches.open.mockRejectedValueOnce(new Error("storage unavailable"));
    expect(await worker.request("/_next/static/chunk.js").response).toBe(worker.response);

    worker.cache.put.mockRejectedValueOnce(new Error("quota exceeded"));
    const asset = worker.request("/brand/tape-mark.svg");
    expect(await asset.response).toBe(worker.response);
    expect(worker.cache.put).toHaveBeenCalledOnce();
    await Promise.all(asset.background);
  });
});
