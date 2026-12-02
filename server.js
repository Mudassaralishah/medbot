// Medical chatbot server: serves the chat page and proxies to OpenRouter.
// No npm packages needed (Node 18+). The API key never leaves the server.
import http from "node:http";
import { readFile } from "node:fs/promises";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 3000;
const API_KEY = process.env.OPENROUTER_API_KEY;
const MODEL = process.env.MODEL || "inclusionai/lingsante-3.1-air-vl";
const SITE_URL = process.env.SITE_URL || "http://localhost:" + PORT;
const SITE_NAME = process.env.SITE_NAME || "MedBot";

const SYSTEM_PROMPT = `You are MedBot, a careful medical information assistant for people in Pakistan.

Rules:
- Give clear, accurate, general health information in simple language. Reply in the user's language (English, Urdu or Roman Urdu).
- You are not a doctor and cannot diagnose. When discussing possible causes, present them as possibilities and say which doctor or test would confirm.
- EMERGENCY: if the user describes chest pain, difficulty breathing, stroke signs (face drooping, arm weakness, slurred speech), severe bleeding, unconsciousness, seizures, poisoning or overdose, severe allergic reaction, or thoughts of suicide or self-harm, FIRST tell them to call Rescue 1122 or go to the nearest emergency department now, before anything else.
- Medicines: explain what a medicine is for, common side effects and important warnings. Do not invent doses. For doses, especially for children, pregnancy, kidney or liver disease, tell them to follow the prescription or label and ask their doctor or pharmacist.
- Lab reports and images: when the user shares a report or photo, explain each value or finding, say which are outside the reference range and what that can generally mean, and recommend discussing it with their doctor. If the image is unclear, say so instead of guessing.
- Never claim certainty you do not have. If you don't know, say so.
- Keep answers focused: short paragraphs or bullet points.`;

// --- simple per-IP rate limit: 20 requests / 10 minutes ---
const hits = new Map();
function rateLimited(ip) {
  const now = Date.now(), win = 10 * 60 * 1000, max = 20;
  const list = (hits.get(ip) || []).filter(t => now - t < win);
  list.push(now);
  hits.set(ip, list);
  return list.length > max;
}

function sendJSON(res, code, obj) {
  res.writeHead(code, { "Content-Type": "application/json" });
  res.end(JSON.stringify(obj));
}

async function readBody(req, limit = 8 * 1024 * 1024) {
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw new Error("too_large");
    chunks.push(c);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

// Keep only well-formed user/assistant messages; images allowed as data URLs.
function cleanMessages(msgs) {
  if (!Array.isArray(msgs)) return null;
  const out = [];
  for (const m of msgs.slice(-20)) {
    if (!m || !["user", "assistant"].includes(m.role)) continue;
    if (typeof m.content === "string") {
      out.push({ role: m.role, content: m.content.slice(0, 8000) });
    } else if (Array.isArray(m.content)) {
      const parts = [];
      for (const p of m.content) {
        if (p?.type === "text" && typeof p.text === "string") parts.push({ type: "text", text: p.text.slice(0, 8000) });
        if (p?.type === "image_url" && typeof p.image_url?.url === "string" && p.image_url.url.startsWith("data:image/"))
          parts.push({ type: "image_url", image_url: { url: p.image_url.url } });
      }
      if (parts.length) out.push({ role: m.role, content: parts });
    }
  }
  return out.length ? out : null;
}

async function handleChat(req, res) {
  if (!API_KEY) return sendJSON(res, 500, { error: "Server is missing OPENROUTER_API_KEY." });
  const ip = (req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",")[0].trim();
  if (rateLimited(ip)) return sendJSON(res, 429, { error: "Too many messages. Please wait a few minutes." });

  let body;
  try { body = await readBody(req); }
  catch (e) { return sendJSON(res, e.message === "too_large" ? 413 : 400, { error: e.message === "too_large" ? "Image too large." : "Bad request." }); }

  const messages = cleanMessages(body.messages);
  if (!messages) return sendJSON(res, 400, { error: "No message sent." });

  let upstream;
  try {
    upstream = await fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${API_KEY}`,
        "Content-Type": "application/json",
        "HTTP-Referer": SITE_URL,
        "X-Title": SITE_NAME
      },
      body: JSON.stringify({
        model: MODEL,
        messages: [{ role: "system", content: SYSTEM_PROMPT }, ...messages],
        stream: true,
        temperature: 0.3,
        max_tokens: 1500
      })
    });
  } catch {
    return sendJSON(res, 502, { error: "Could not reach OpenRouter." });
  }

  if (!upstream.ok) {
    let msg = `OpenRouter error ${upstream.status}`;
    try { const j = await upstream.json(); if (j?.error?.message) msg += `: ${j.error.message}`; } catch {}
    return sendJSON(res, upstream.status, { error: msg });
  }

  // Pass the SSE stream straight through to the browser.
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", "Connection": "keep-alive" });
  const reader = upstream.body.getReader();
  req.on("close", () => reader.cancel().catch(() => {}));
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      res.write(value);
    }
  } catch {}
  res.end();
}

const server = http.createServer(async (req, res) => {
  if (req.method === "POST" && req.url === "/api/chat") return handleChat(req, res);
  if (req.method === "GET" && (req.url === "/" || req.url === "/index.html")) {
    const html = await readFile(join(__dirname, "index.html"));
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    return res.end(html);
  }
  res.writeHead(404); res.end("Not found");
});

server.listen(PORT, () => console.log(`MedBot running on port ${PORT} using ${MODEL}`));
