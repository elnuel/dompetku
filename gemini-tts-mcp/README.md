# Gemini TTS untuk chat Claude

Server MCP di Cloudflare Workers. Setelah dipasang, ketik di chat Claude: "buatin VO: [naskah]", dan Claude membalas dengan link audio WAV.

Default: suara Puck, gaya "santai, energik". Naskah maksimal 4.000 karakter. Link audio aktif 7 hari.

## Pasang (lewat browser)

1. Buka dash.cloudflare.com, masuk ke **Workers & Pages**, buat aplikasi baru, lalu hubungkan repo GitHub ini.
2. Isi pengaturan build:
   - Nama Worker: `gemini-tts-mcp`
   - Branch: branch yang berisi folder ini
   - Root directory: `gemini-tts-mcp`
   - Deploy command: `npx wrangler deploy`
3. Deploy. Penyimpanan audio (KV) dibuat otomatis.
4. Di Worker itu, buka **Settings > Variables & Secrets** dan tambah dua **Secret**:
   - `GEMINI_API_KEY`: key dari Google AI Studio
   - `MCP_SECRET`: kata sandi acak buatan sendiri, minimal 32 huruf/angka
5. Di claude.ai, buka pengaturan **Connectors** dan tambah konektor custom:
   - URL: `https://gemini-tts-mcp.<subdomain>.workers.dev/mcp`
   - Autentikasi: API key, isi dengan `MCP_SECRET`. Header `Authorization: Bearer <kunci>` dan `X-Api-Key: <kunci>` diterima.
   - Kalau pilihan API key tidak ada, pilih tanpa login dan pakai URL `.../mcp/<MCP_SECRET>`. Perlakukan URL itu seperti kata sandi.

Alternatif dari komputer: `npm install`, `npx wrangler deploy`, `npx wrangler secret put GEMINI_API_KEY`, `npx wrangler secret put MCP_SECRET`.

## Kalau bermasalah

| Pesan | Arti |
|---|---|
| 401 Unauthorized | Kunci di Claude tidak sama dengan `MCP_SECRET` |
| 500 Secret belum diisi | Langkah 4 belum selesai |
| Gemini 400 API key not valid | `GEMINI_API_KEY` salah |
| Gemini 429 | Kuota Gemini habis |
| Error 1102 | Batas CPU paket gratis Cloudflare terlewati, pendekkan naskah |
| Arahan gaya ikut terbaca | Minta Claude mengosongkan gaya |

## Tes

`npm test`
