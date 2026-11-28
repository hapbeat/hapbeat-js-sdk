// Playback rate of stream sources (contracts sdk-multi-stream.md §5.11, §7
// item 13): fractional read position, linear interpolation, rate 1 bit-exact,
// loop seam, a change mid-play keeps the position, finite completion and the
// re-splice rewind use the read position.
//
// The hub is driven by hand (a fake clock, its timer disabled) with recording
// sinks only: no sockets, no device, no sound.
import assert from "node:assert/strict";
import { test } from "node:test";

import { StreamHub } from "../dist/stream.js";
import { Hapbeat } from "../dist/hapbeat.js";

const CHUNK = 256;

function pcmOf(values) {
  const data = new Uint8Array(values.length * 2);
  const view = new DataView(data.buffer);
  values.forEach((value, i) => view.setInt16(i * 2, value, true));
  return data;
}

const ramp = (frames) => pcmOf(Array.from({ length: frames }, (_, i) => i % 30_000));

function sine(freq, seconds, amp = 0.9) {
  const frames = Math.floor(seconds * 16_000);
  return pcmOf(Array.from({ length: frames }, (_, i) => Math.trunc(amp * 32767 * Math.sin(2 * Math.PI * freq * i / 16_000))));
}

function left(data) {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const out = [];
  for (let i = 0; i < data.length / 4; i++) out.push(view.getInt16(i * 4, true));
  return out;
}

const maxStep = (x) => x.slice(1).reduce((m, v, i) => Math.max(m, Math.abs(v - x[i])), 0);
const frequency = (x) => x.slice(1).filter((v, i) => x[i] < 0 && v >= 0).length * 16_000 / x.length;

/** A hub with no endpoints (its own pump never runs) and a bare session holding one source. */
function mixer(pcm, opts = {}) {
  const hub = new StreamHub({ streamEndpoints: () => [] , streamBeginEndpoint: () => false,
    streamDataEndpoint() {}, streamEndEndpoint() {} }, { sendAheadSec: 0 });
  hub.schedule = () => {};
  const playback = hub.playPcm(pcm, { target: "p1", ...opts });
  const session = {
    endpoint: { ip: "10.0.0.1", address: "p1" }, wire: {}, cursors: new Map([[playback.id, 0]]),
    joined: new Map([[playback.id, 0]]), gains: new Map(), limit: 1, offset: 0, startedAt: 0,
    framesSent: 0, lastDataAt: 0, history: [],
  };
  return { hub, session, playback };
}

function mixBlocks({ hub, session }, blocks, frames = CHUNK) {
  const out = [];
  for (let b = 0; b < blocks; b++) {
    const { data } = hub.mix(session, frames);
    session.framesSent += frames;
    out.push(...left(data));
  }
  return out;
}

/** Mix until the finite source finishes; left channel. */
function mixAll(m) {
  const out = [];
  for (let b = 0; b < 1000 && m.session.cursors.size; b++) {
    const frames = m.hub.chunkFrames(m.session);
    if (frames <= 0) break;
    const { data, finished } = m.hub.mix(m.session, frames);
    m.session.framesSent += frames;
    for (const id of finished) m.session.cursors.delete(id);
    out.push(...left(data));
  }
  return out;
}

test("playbackRate defaults to 1 and is clamped to 0.25..4", () => {
  const m = mixer(sine(100, 0.1));
  assert.equal(m.playback.playbackRate, 1);
  m.playback.playbackRate = 10;
  assert.equal(m.playback.playbackRate, 4);
  assert.equal(m.hub.sources.get(m.playback.id).rate, 4);
  m.playback.playbackRate = 0;
  assert.equal(m.playback.playbackRate, 0.25);
  m.playback.playbackRate = Number.NaN;
  assert.equal(m.playback.playbackRate, 1);
  assert.equal(mixer(sine(100, 0.1), { playbackRate: -2 }).playback.playbackRate, 0.25);
  m.hub.close();
});

test("rate 1 is a bit-exact copy", () => {
  const values = Array.from({ length: 3000 }, (_, i) => ((i * 7919) % 65536) - 32768);
  for (const opts of [{}, { playbackRate: 1 }]) {
    const m = mixer(pcmOf(values), opts);
    assert.deepEqual(mixAll(m), values);
    m.hub.close();
  }
});

test("a rate back at 1 on a whole frame is bit-exact again", () => {
  const m = mixer(ramp(4096), { loop: true, playbackRate: 2 });
  mixBlocks(m, 1);
  assert.equal(m.session.cursors.get(m.playback.id), 512);
  m.playback.playbackRate = 1;
  assert.deepEqual(mixBlocks(m, 1), Array.from({ length: CHUNK }, (_, i) => 512 + i));
  m.hub.close();
});

test("rate 2 doubles the frequency and halves the length; 0.5 the reverse", () => {
  for (const [rate, freq, length] of [[2, 200, 8000], [0.5, 50, 32000], [1, 100, 16000]]) {
    const m = mixer(sine(100, 1), { playbackRate: rate });
    const out = mixAll(m);
    assert.equal(out.length, length, `rate ${rate}`);
    assert.ok(Math.abs(frequency(out) - freq) <= 2, `rate ${rate}: ${frequency(out)} Hz`);
    m.hub.close();
  }
});

test("a finite source holds its last frame instead of interpolating past it", () => {
  const m = mixer(pcmOf([0, 1000]), { playbackRate: 0.5 });
  assert.deepEqual(mixAll(m), [0, 500, 1000, 1000]);
  m.hub.close();
});

test("a loop interpolates its last frame into its first", () => {
  const m = mixer(pcmOf([0, 1000, 2000, 3000]), { loop: true, playbackRate: 0.5 });
  assert.deepEqual(mixBlocks(m, 1).slice(0, 10), [0, 500, 1000, 1500, 2000, 2500, 3000, 1500, 0, 500]);
  m.hub.close();
});

test("a change mid-play keeps the read position continuous", () => {
  const m = mixer(sine(100, 0.5), { loop: true });
  const before = mixBlocks(m, 4);
  const position = m.session.cursors.get(m.playback.id);
  m.playback.playbackRate = 2;
  assert.equal(m.session.cursors.get(m.playback.id), position, "no jump on the change");
  const after = mixBlocks(m, 4);
  m.playback.playbackRate = 0.5;
  const later = mixBlocks(m, 4);
  const steady = Math.max(maxStep(before), maxStep(after.slice(CHUNK)));
  assert.ok(maxStep([...before, ...after, ...later]) <= steady + 2);
  m.hub.close();
});

test("a live source is not resampled", () => {
  const sink = { streamEndpoints: () => [{ ip: "10.0.0.1", address: "p1" }], streamBeginEndpoint: () => ({}),
    data: [], streamDataEndpoint(_e, _o, d) { this.data.push(d); }, streamEndEndpoint() {} };
  const hub = new StreamHub(sink, { sendAheadSec: 0.02 });
  hub.schedule = () => {};
  const live = hub.openLive({ target: "p1" });
  live.playbackRate = 2;
  assert.ok(live.write(ramp(CHUNK)));
  hub.pump();
  assert.deepEqual(left(sink.data[0]).slice(0, 4), [0, 1, 2, 3]);
  hub.close();
});

/** A Gen 2 endpoint driven by hand under a fake clock. */
function gen2Hub(sendAheadSec) {
  const realNow = Date.now;
  let t = 1_000_000;
  Date.now = () => t;
  const sink = {
    calls: [],
    streamEndpoints: () => [{ ip: "10.0.0.1", address: "p1", streamClass: "gen2", wireEpoch: "e" }],
    streamBeginEndpoint() { this.calls.push(["begin"]); return {}; },
    streamDataEndpoint(_e, offset, data) { this.calls.push(["data", offset, data]); },
    streamEndEndpoint() { this.calls.push(["end"]); },
  };
  const hub = new StreamHub(sink, { sendAheadSec });
  hub.schedule = () => {};
  const tick = () => { hub.reconcileNow(); hub.pump(); };
  return { hub, sink, tick, advance: (ms) => { t += ms; }, restore: () => { hub.close(); Date.now = realNow; } };
}

test("re-splice rewinds each source by what its blocks advanced it", () => {
  const g = gen2Hub(0.5);
  try {
    g.hub.playPcm(ramp(16_000), { target: "p1", loop: true, playbackRate: 2 });
    g.tick();
    g.advance(100);
    g.tick();
    const mark = g.sink.calls.length;
    g.hub.playPcm(pcmOf(new Array(1600).fill(10_000)), { target: "p1" });
    assert.deepEqual(g.sink.calls.slice(mark, mark + 2).map(([kind]) => kind), ["end", "begin"]);
    g.tick();
    const first = g.sink.calls.slice(mark).find(([kind]) => kind === "data");
    assert.equal(first[1], 0);
    // 100 ms = 1600 output frames at rate 2 = source frame 3200
    assert.equal(left(first[2])[0], 3200 + 10_000);
  } finally {
    g.restore();
  }
});

test("re-splice after a rate change uses each block's rate", () => {
  const g = gen2Hub(0.5);
  try {
    const pb = g.hub.playPcm(ramp(16_000), { target: "p1", loop: true });
    g.tick(); // ~0.5 s sent ahead at rate 1
    pb.playbackRate = 2;
    g.advance(100);
    g.tick(); // the next blocks at rate 2
    const session = [...g.hub.sessions.values()][0];
    assert.deepEqual(new Set(session.history.map((b) => b.starts.get(pb.id)[1])), new Set([1, 2]));
    const mark = g.sink.calls.length;
    g.hub.playPcm(pcmOf(new Array(1600).fill(10_000)), { target: "p1" });
    g.tick();
    const first = g.sink.calls.slice(mark).find(([kind]) => kind === "data");
    // output frame 1600 was read at rate 1 (block count × rate would be wrong)
    assert.equal(left(first[2])[0], 1600 + 10_000);
  } finally {
    g.restore();
  }
});

test("Hapbeat.streamPcm takes playbackRate", () => {
  const transport = { streamEndpoints: () => [], streamBeginEndpoint: () => false, streamDataEndpoint() {},
    streamEndEndpoint() {}, play() {}, stop() {}, stopAll() {}, ping() {}, connect: async () => {}, close() {} };
  const hb = new Hapbeat(transport);
  const pb = hb.streamPcm(pcmOf(new Array(160).fill(1000)), { playbackRate: 3 });
  assert.equal(pb.playbackRate, 3);
  pb.stop();
});
