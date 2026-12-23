// Server MCP (Streamable HTTP, stateless) untuk Gemini TTS di Cloudflare Workers.
const VOICES = [
  "Puck", "Kore", "Zephyr", "Charon", "Fenrir", "Leda", "Orus", "Aoede",
  "Callirrhoe", "Autonoe", "Enceladus", "Iapetus", "Umbriel", "Algieba",
  "Despina", "Erinome", "Algenib", "Rasalgethi", "Laomedeia", "Achernar",
  "Alnilam", "Schedar", "Gacrux", "Pulcherrima", "Achird", "Zubenelgenubi",
  "Vindemiatrix", "Sadachbia", "Sadaltager", "Sulafat",
];
const DEFAULT_VOICE = "Puck";
const DEFAULT_STYLE = "santai, energik";
const DEFAULT_MODELS = "gemini-3.8-flash-tts,gemini-3.8-flash-lite-tts";
const MAX_CHARS = 4000;
const TTL_SECONDS = 7 * 24 * 3600;
const MAX_KV_BYTES = 25 * 1024 * 1024;
// Claude memutus tool call di 240 detik; sisakan waktu untuk menyimpan file.
const TOTAL_TIMEOUT_MS = 200_000;
const PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26"];

const TOOL = {
  name: "buat_voiceover",
  title: "Buat voiceover Gemini",
  description:
    "Ubah naskah jadi voiceover WAV pakai Gemini TTS. Pakai saat user minta VO, voiceover, suara, atau TTS. " +
    "Kirim naskah persis seperti yang diberikan user. Hasilnya link audio; selalu tampilkan link itu ke user.",
  inputSchema: {
    type: "object",
    properties: {
      naskah: { type: "string", minLength: 1, maxLength: MAX_CHARS, description: "Teks yang dibacakan." },
      suara: { type: "string", enum: VOICES, default: DEFAULT_VOICE, description: "Nama suara Gemini." },
      gaya: {
        type: "string", maxLength: 200, default: DEFAULT_STYLE,
        description: "Arahan gaya bicara. Isi string kosong kalau arahan ikut terbaca di audio.",
      },
    },
    required: ["naskah"],
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
};

class ToolError extends Error {}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const audio = url.pathname.match(/^\/audio\/([0-9a-f-]{36})\.wav$/);
    if (audio) return serveAudio(request, env, audio[1], url.searchParams.has("download"));

    const mcp = url.pathname.match(/^\/mcp(?:\/([^/]+))?\/?$/);
    if (!mcp) return new Response("Not found", { status: 404 });
    if (!env.MCP_SECRET || !env.GEMINI_API_KEY) {
      return new Response("Secret MCP_SECRET / GEMINI_API_KEY belum diisi", { status: 500 });
    }
    if (!(await authorized(request, mcp[1], env.MCP_SECRET))) {
      return new Response("Unauthorized", { status: 401 });
    }
    if (request.method !== "POST") {
      return new Response("Method not allowed", { status: 405, headers: { Allow: "POST" } });
    }
    return handleRpc(request, env, url.origin);
  },
};

async function authorized(request, pathToken, secret) {
  const bearer = request.headers.get("Authorization")?.match(/^Bearer\s+(.+)$/i)?.[1];
  const given = bearer ?? request.headers.get("X-Api-Key") ?? pathToken;
  if (!given) return false;
  const digest = async (s) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  const [a, b] = await Promise.all([digest(given), digest(secret)]);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

async function handleRpc(request, env, origin) {
  let msg;
  try {
    msg = await request.json();
  } catch {
    return rpcError(null, -32700, "JSON tidak valid", 400);
  }
  if (!msg || Array.isArray(msg) || msg.jsonrpc !== "2.0") {
    return rpcError(null, -32600, "Request tidak valid", 400);
  }
  // Notifikasi dan respons dari client tidak dibalas.
  if (msg.id === undefined || !msg.method) return new Response(null, { status: 202 });

  switch (msg.method) {
    case "initialize": {
      const asked = msg.params?.protocolVersion;
      return rpcResult(msg.id, {
        protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
        capabilities: { tools: {} },
        serverInfo: { name: "gemini-tts", title: "Gemini TTS", version: "1.0.0" },
      });
    }
    case "ping":
      return rpcResult(msg.id, {});
    case "tools/list":
      return rpcResult(msg.id, { tools: [TOOL] });
    case "tools/call": {
      if (msg.params?.name !== TOOL.name) return rpcError(msg.id, -32602, "Tool tidak dikenal");
      try {
        const text = await createVoiceover(msg.params.arguments ?? {}, env, origin);
        return rpcResult(msg.id, { content: [{ type: "text", text }] });
      } catch (e) {
        if (!(e instanceof ToolError)) console.error(e);
        const text = e instanceof ToolError ? e.message : "Gagal membuat voiceover: error di server.";
        return rpcResult(msg.id, { content: [{ type: "text", text }], isError: true });
      }
    }
    default:
      return rpcError(msg.id, -32601, "Method tidak dikenal");
  }
}

async function createVoiceover({ naskah, suara = DEFAULT_VOICE, gaya = DEFAULT_STYLE }, env, origin) {
  if (typeof naskah !== "string" || !naskah.trim()) throw new ToolError("Naskah kosong.");
  if (naskah.length > MAX_CHARS) {
    throw new ToolError(`Naskah ${naskah.length} karakter, maksimal ${MAX_CHARS}. Bagi jadi beberapa bagian.`);
  }
  if (!VOICES.includes(suara)) throw new ToolError(`Suara tidak dikenal. Pilihan: ${VOICES.join(", ")}`);
  if (typeof gaya !== "string" || gaya.length > 200) throw new ToolError("Gaya maksimal 200 karakter.");

  const prompt = gaya.trim() ? `Bacakan dengan gaya ${gaya.trim()}:\n${naskah.trim()}` : naskah.trim();
  const { wav, model } = await synthesize(prompt, suara, env);
  if (wav.length > MAX_KV_BYTES) throw new ToolError("Audio terlalu besar. Bagi naskah jadi beberapa bagian.");

  const id = crypto.randomUUID();
  await env.AUDIO.put(id, wav, { expirationTtl: TTL_SECONDS });

  const link = `${origin}/audio/${id}.wav`;
  return [
    `Voiceover jadi: ${wavSeconds(wav).toFixed(1)} detik, suara ${suara}, model ${model}.`,
    `Putar: ${link}`,
    `Download: ${link}?download`,
    "Link aktif 7 hari. Siapa pun yang punya link bisa membukanya.",
  ].join("\n");
}

// Coba model berurutan; pindah ke berikutnya hanya kalau model penuh, kuotanya habis, atau tidak ada.
async function synthesize(prompt, voice, env) {
  const models = (env.TTS_MODELS || DEFAULT_MODELS).split(",").map((m) => m.trim()).filter(Boolean);
  const signal = AbortSignal.timeout(TOTAL_TIMEOUT_MS);
  let failure = "tidak ada model";
  for (const model of models) {
    let res, body;
    try {
      res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: {
            responseModalities: ["AUDIO"],
            speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } },
          },
        }),
        signal,
      });
      body = await res.json();
    } catch (e) {
      if (signal.aborted) throw new ToolError("Gemini terlalu lama merespons. Coba naskah lebih pendek.");
      failure = `${model}: respons Gemini tidak terbaca`;
      continue;
    }
    if (res.ok) {
      const chunks = (body.candidates?.[0]?.content?.parts ?? []).map((p) => p.inlineData).filter(Boolean);
      if (chunks.length) return { wav: toWav(chunks), model };
      failure = `${model}: tidak ada audio di respons`;
      continue;
    }
    failure = `${model}: ${res.status} ${body.error?.message ?? ""}`.trim();
    if (![404, 429, 500, 503].includes(res.status)) break;
  }
  throw new ToolError(`Gemini gagal. ${failure.slice(0, 400)}`);
}

export function toWav(chunks) {
  const parts = chunks.map((c) => decodeBase64(c.data));
  const isWav = String.fromCharCode(...parts[0].subarray(0, 4)) === "RIFF";
  if (isWav && parts.length === 1) return parts[0];
  const mime = chunks[0].mimeType ?? "";
  if (isWav || !/^audio\/(l16|pcm)/i.test(mime)) throw new ToolError(`Format audio tidak dikenal: ${mime}`);

  const rate = Number(mime.match(/rate=(\d+)/)?.[1] ?? 24000);
  const size = parts.reduce((n, p) => n + p.length, 0);
  const wav = new Uint8Array(44 + size);
  const v = new DataView(wav.buffer);
  const ascii = (at, s) => { for (let i = 0; i < s.length; i++) wav[at + i] = s.charCodeAt(i); };
  ascii(0, "RIFF"); v.setUint32(4, 36 + size, true); ascii(8, "WAVEfmt ");
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true);
  v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  ascii(36, "data"); v.setUint32(40, size, true);
  let at = 44;
  for (const p of parts) { wav.set(p, at); at += p.length; }
  return wav;
}

function decodeBase64(s) {
  // Versi native jauh lebih hemat CPU; Workers Free cuma memberi 10 ms per request.
  if (Uint8Array.fromBase64) return Uint8Array.fromBase64(s);
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function wavSeconds(wav) {
  const byteRate = new DataView(wav.buffer, wav.byteOffset).getUint32(28, true);
  return byteRate ? (wav.length - 44) / byteRate : 0;
}

async function serveAudio(request, env, id, download) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, HEAD" } });
  }
  const data = await env.AUDIO.get(id, "arrayBuffer");
  if (!data) return new Response("Audio tidak ada atau sudah kedaluwarsa", { status: 404 });

  const headers = new Headers({
    "Content-Type": "audio/wav",
    "Accept-Ranges": "bytes",
    "Cache-Control": "private, max-age=3600",
    "Content-Disposition": `${download ? "attachment" : "inline"}; filename="vo-${id.slice(0, 8)}.wav"`,
  });
  // Safari/iPhone butuh Range supaya audio bisa diputar.
  let start = 0, end = data.byteLength - 1, status = 200;
  const range = request.headers.get("Range")?.match(/^bytes=(\d*)-(\d*)$/);
  if (range && (range[1] || range[2])) {
    if (range[1]) {
      start = Number(range[1]);
      if (range[2]) end = Math.min(end, Number(range[2]));
    } else {
      start = Math.max(0, data.byteLength - Number(range[2]));
    }
    if (start > end) {
      return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${data.byteLength}` } });
    }
    status = 206;
    headers.set("Content-Range", `bytes ${start}-${end}/${data.byteLength}`);
  }
  headers.set("Content-Length", String(end - start + 1));
  const body = request.method === "HEAD" ? null : new Uint8Array(data, start, end - start + 1);
  return new Response(body, { status, headers });
}

const rpcResult = (id, result) => Response.json({ jsonrpc: "2.0", id, result });
const rpcError = (id, code, message, status = 200) =>
  Response.json({ jsonrpc: "2.0", id, error: { code, message } }, { status });
