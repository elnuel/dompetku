import test from "node:test";
import assert from "node:assert/strict";
import worker, { toWav, wavSeconds } from "../src/index.js";

const pcm = Buffer.alloc(48000).toString("base64"); // 1 detik, 24 kHz mono 16-bit
const audioReply = () => Response.json({
  candidates: [{ content: { parts: [{ inlineData: { mimeType: "audio/L16;codec=pcm;rate=24000", data: pcm } }] } }],
});
function setup() {
  const kv = new Map();
  return {
    GEMINI_API_KEY: "k", MCP_SECRET: "rahasia", TTS_MODELS: "a,b",
    AUDIO: {
      put: async (k, v) => void kv.set(k, v),
      get: async (k) => { const v = kv.get(k); return v ? v.buffer.slice(v.byteOffset, v.byteOffset + v.length) : null; },
    },
  };
}
const post = (env, body, headers = { Authorization: "Bearer rahasia" }, path = "/mcp") =>
  worker.fetch(new Request(`https://x.test${path}`, {
    method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify({ jsonrpc: "2.0", ...body }),
  }), env);
const call = async (env, args) =>
  (await (await post(env, { id: 1, method: "tools/call", params: { name: "buat_voiceover", arguments: args } })).json()).result;
function mockFetch(t, ...replies) {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, init) => { calls.push({ url, body: JSON.parse(init.body) }); return replies.shift()(); });
  return calls;
}

test("akses ditolak tanpa kunci atau dengan kunci salah", async () => {
  const m = { id: 1, method: "tools/list" };
  assert.equal((await post(setup(), m, {})).status, 401);
  assert.equal((await post(setup(), m, { Authorization: "Bearer salah" })).status, 401);
  assert.equal((await post(setup(), m, {}, "/mcp/salah")).status, 401);
});
test("kunci diterima lewat Bearer, X-Api-Key, dan path", async () => {
  const m = { id: 1, method: "tools/list" };
  for (const [h, p] of [[{ Authorization: "Bearer rahasia" }, "/mcp"], [{ "X-Api-Key": "rahasia" }, "/mcp"], [{}, "/mcp/rahasia"]]) {
    const r = await post(setup(), m, h, p);
    assert.equal(r.status, 200);
    assert.equal((await r.json()).result.tools[0].name, "buat_voiceover");
  }
});
test("handshake, notifikasi, dan error protokol", async () => {
  const env = setup();
  const init = await (await post(env, { id: 0, method: "initialize", params: { protocolVersion: "2025-06-18" } })).json();
  assert.equal(init.id, 0);
  assert.equal(init.result.protocolVersion, "2025-06-18");
  assert.equal((await post(env, { method: "notifications/initialized" })).status, 202);
  assert.equal((await post(env, "{rusak")).status, 400);
  assert.equal((await (await post(env, { id: 2, method: "ngawur" })).json()).error.code, -32601);
});
test("VO dibuat, disimpan, dan bisa diunduh termasuk Range", async (t) => {
  const env = setup();
  const calls = mockFetch(t, audioReply);
  const r = await call(env, { naskah: "Halo" });
  assert.ok(!r.isError);
  assert.match(r.content[0].text, /1\.0 detik, suara Puck/);
  assert.equal(calls[0].body.contents[0].parts[0].text, "Bacakan dengan gaya santai, energik:\nHalo");
  const link = r.content[0].text.match(/Putar: (\S+)/)[1];
  const full = await worker.fetch(new Request(link), env);
  assert.equal((await full.arrayBuffer()).byteLength, 48044);
  const part = await worker.fetch(new Request(link, { headers: { Range: "bytes=0-1" } }), env);
  assert.equal(part.status, 206);
  assert.equal(part.headers.get("Content-Range"), "bytes 0-1/48044");
  assert.equal(await part.text(), "RI");
  assert.equal((await worker.fetch(new Request(link, { headers: { Range: "bytes=99999-" } }), env)).status, 416);
});
test("model penuh pindah ke model cadangan, key salah tidak", async (t) => {
  const err = (s) => () => Response.json({ error: { message: "gagal" } }, { status: s });
  const calls = mockFetch(t, err(503), audioReply, err(400));
  assert.match((await call(setup(), { naskah: "Halo", gaya: "" })).content[0].text, /model b/);
  assert.equal(calls[1].body.contents[0].parts[0].text, "Halo");
  const bad = await call(setup(), { naskah: "Halo" });
  assert.ok(bad.isError);
  assert.match(bad.content[0].text, /a: 400 gagal/);
  assert.equal(calls.length, 3);
});
test("input tidak valid ditolak sebelum memanggil Gemini", async (t) => {
  const calls = mockFetch(t);
  for (const a of [{}, { naskah: " " }, { naskah: "x".repeat(4001) }, { naskah: "a", suara: "Budi" }]) {
    assert.ok((await call(setup(), a)).isError);
  }
  assert.equal(calls.length, 0);
});
test("WAV utuh diteruskan apa adanya", () => {
  const wav = toWav([{ mimeType: "audio/L16;rate=24000", data: pcm }]);
  assert.equal(wavSeconds(wav), 1);
  assert.deepEqual(toWav([{ mimeType: "audio/wav", data: Buffer.from(wav).toString("base64") }]), wav);
});
