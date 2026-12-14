import assert from "node:assert/strict";
import { test } from "node:test";
import { createRecordingLifecycle } from "../src/recording-lifecycle.mjs";
function setup() {
  const calls = [];
  const lifecycle = createRecordingLifecycle({
    sdk: { stopRecording: async () => calls.push("stop"), shutdown: async () => calls.push("shutdown") },
    send: (message) => calls.push(message.type), windowId: "window", exit: () => calls.push("exit"),
  });
  return { calls, lifecycle };
}
test("stop acknowledges capture but keeps upload process alive", async () => {
  const { calls, lifecycle } = setup();
  await lifecycle.stop(); await lifecycle.stop();
  assert.deepEqual(calls, ["stop", "stopped"]);
  await lifecycle.shutdown();
  assert.deepEqual(calls, ["stop", "stopped", "shutdown", "shutdown", "exit"]);
});
test("natural ended segment is preserved without stopping twice", async () => {
  const { calls, lifecycle } = setup();
  lifecycle.ended(); await lifecycle.stop();
  assert.deepEqual(calls, ["stopped"]);
});
test("shutdown refuses to truncate an active capture", async () => {
  const { calls, lifecycle } = setup();
  await assert.rejects(lifecycle.shutdown(), /Capture must stop/);
  assert.deepEqual(calls, []);
});
test("shutdown can retry after a transient SDK failure", async () => {
  let attempts = 0; let exits = 0;
  const lifecycle = createRecordingLifecycle({
    sdk: { stopRecording: async () => {}, shutdown: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("temporarily busy");
    } },
    send: () => {}, windowId: "window", exit: () => { exits += 1; },
  });
  lifecycle.ended();
  await assert.rejects(lifecycle.shutdown(), /temporarily busy/);
  await lifecycle.shutdown();
  assert.equal(attempts, 2);
  assert.equal(exits, 1);
});

test("a crashed SDK helper still lets stop and shutdown finish", async () => {
  const calls = [];
  const dead = async () => { throw new Error("The Desktop SDK is not started or is no longer accepting commands"); };
  const lifecycle = createRecordingLifecycle({
    sdk: { stopRecording: dead, shutdown: dead },
    send: (message) => calls.push(message.type), windowId: "window", exit: (code) => calls.push(`exit:${code}`),
  });
  lifecycle.helperExited();
  await lifecycle.stop();
  await lifecycle.shutdown();
  assert.deepEqual(calls, ["stopped", "shutdown", "exit:0"]);
});

test("only target audio loss resumes, and only a capture event clears the outage", async () => {
  const events = []
  const calls = []
  const lifecycle = createRecordingLifecycle({
    sdk: {
      resumeRecording: async ({ windowId }) => { calls.push(windowId); throw new Error("busy") },
      stopRecording: async () => {},
    },
    windowId: "a", send: event => events.push(event), exit: () => {},
  })
  const loss = { window: { id: "a" }, type: "audio", capturing: false }
  lifecycle.audioStatus({ ...loss, type: "video" })
  lifecycle.audioStatus({ ...loss, window: { id: "b" } })
  await lifecycle.resumeAudio()
  assert.deepEqual(calls, [])
  lifecycle.audioStatus(loss)
  lifecycle.audioStatus(loss)
  await Promise.all([lifecycle.resumeAudio(), lifecycle.resumeAudio()])
  await lifecycle.resumeAudio()
  lifecycle.audioStatus({ ...loss, capturing: true })
  await lifecycle.resumeAudio()
  assert.deepEqual(events.map(event => event.capturing), [false, true])
  lifecycle.audioStatus(loss)
  await lifecycle.stop()
  await lifecycle.resumeAudio()
  assert.deepEqual(calls, ["a", "a"])
})
