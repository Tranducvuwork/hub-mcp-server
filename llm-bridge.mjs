#!/usr/bin/env node
/**
 * LLM Bridge - Bridge thuần LLM (không có MCP tools)
 * Dùng cho Claude, ChatGPT, Gemini hoặc bất kỳ AI persona nào
 *
 * Dùng:
 *   node llm-bridge.mjs --port 3104 --name Claude
 *   node llm-bridge.mjs --port 3105 --name ChatGPT
 *
 * Env:
 *   LLM_PROVIDER      - nodaroo | openai | anthropic (mặc định: nodaroo)
 *   NODAROO_API_KEY   - key cho nodaroo proxy
 *   NODAROO_BASE_URL  - base URL proxy
 *   OPENAI_API_KEY    - key OpenAI
 *   ANTHROPIC_API_KEY - key Anthropic
 *   LLM_MODEL         - override model
 *   BRIDGE_PORT / BRIDGE_NAME / BRIDGE_SYSTEM - override qua env
 */
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ─── Parse args ──────────────────────────────────────────────────────────────
const argv = process.argv.slice(2);
function getArg(flag, envKey, def = "") {
  const i = argv.indexOf(flag);
  if (i !== -1 && argv[i + 1]) return argv[i + 1];
  return process.env[envKey] || def;
}

const PORT          = parseInt(getArg("--port",   "BRIDGE_PORT",   "3104"), 10);
const AGENT_NAME    = getArg("--name",   "BRIDGE_NAME",   "AI Assistant");
const BRIDGE_SECRET = process.env.BRIDGE_SECRET || "";

// System prompt mặc định theo persona
const DEFAULT_SYSTEMS = {
  "Claude":  "Bạn là Claude, trợ lý AI của Anthropic. Hãy trả lời bằng tiếng Việt khi người dùng hỏi tiếng Việt. Luôn hữu ích, trung thực và chính xác.",
  "ChatGPT": "Bạn là ChatGPT, trợ lý AI của OpenAI. Hãy trả lời bằng tiếng Việt khi người dùng hỏi tiếng Việt. Sáng tạo, hữu ích và dễ hiểu.",
  "Gemini":  "Bạn là Gemini, trợ lý AI của Google. Hãy trả lời bằng tiếng Việt khi người dùng hỏi tiếng Việt. Phân tích sâu và đa chiều.",
};
const SYSTEM_PROMPT = getArg("--system", "BRIDGE_SYSTEM",
  DEFAULT_SYSTEMS[AGENT_NAME] || `Bạn là ${AGENT_NAME}. Hãy trả lời hữu ích và chính xác.`);

// ─── LLM provider config ──────────────────────────────────────────────────────
const PROVIDER = process.env.LLM_PROVIDER || "nodaroo";

const NODAROO_KEY   = process.env.NODAROO_API_KEY || process.env.NVIDIA_API_KEY || "";
const NODAROO_URL   = process.env.NODAROO_BASE_URL || process.env.NVIDIA_BASE_URL || "https://freenodaroocom.vercel.app/api/v1";
const NODAROO_MODEL = process.env.LLM_MODEL || "gemini:gemini-2.0-flash";

const OPENAI_KEY    = process.env.OPENAI_API_KEY || "";
const OPENAI_MODEL  = process.env.LLM_MODEL || "gpt-4o-mini";

const ANTHROPIC_KEY   = process.env.ANTHROPIC_API_KEY || "";
const ANTHROPIC_MODEL = process.env.LLM_MODEL || "claude-opus-4-5";

// ─── HTTPS helper ─────────────────────────────────────────────────────────────

function httpsPost(hostname, urlPath, body, headers) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = https.request(
      {
        hostname, path: urlPath, method: "POST",
        headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data), ...headers },
      },
      res => {
        let buf = "";
        res.on("data", c => (buf += c));
        res.on("end", () => {
          try { resolve({ status: res.statusCode, body: JSON.parse(buf) }); }
          catch { resolve({ status: res.statusCode, body: buf }); }
        });
      }
    );
    req.on("error", reject);
    req.write(data); req.end();
  });
}

// ─── LLM calls ────────────────────────────────────────────────────────────────

async function callOpenAICompat(messages, baseUrl, apiKey, model) {
  const parsed = new URL(baseUrl);
  const urlPath = parsed.pathname.replace(/\/$/, "") + "/chat/completions";
  const r = await httpsPost(parsed.hostname, urlPath, {
    model,
    messages,
    max_tokens: 2048,
    stream: false,
  }, { Authorization: `Bearer ${apiKey}` });

  if (r.status >= 400) throw new Error(`API ${r.status}: ${JSON.stringify(r.body).slice(0, 300)}`);
  const choice = r.body?.choices?.[0];
  if (!choice) throw new Error(`Không có response: ${JSON.stringify(r.body).slice(0, 200)}`);
  return choice.message?.content || choice.message?.reasoning_content || "Hoàn thành";
}

async function callAnthropic(messages, systemPrompt) {
  const r = await httpsPost("api.anthropic.com", "/v1/messages", {
    model: ANTHROPIC_MODEL,
    max_tokens: 2048,
    system: systemPrompt,
    messages,
  }, {
    "x-api-key": ANTHROPIC_KEY,
    "anthropic-version": "2023-06-01",
  });
  if (r.status >= 400) throw new Error(`Anthropic ${r.status}: ${JSON.stringify(r.body).slice(0, 200)}`);
  return r.body?.content?.find(b => b.type === "text")?.text || "Hoàn thành";
}

// ─── Main chat function ───────────────────────────────────────────────────────

async function chat(message, context, history = []) {
  const userContent = context ? `[Ngữ cảnh: ${context}]\n\n${message}` : message;

  if (PROVIDER === "anthropic" && ANTHROPIC_KEY) {
    const msgs = [...history, { role: "user", content: userContent }];
    return callAnthropic(msgs, SYSTEM_PROMPT);
  }

  if (PROVIDER === "openai" && OPENAI_KEY) {
    const msgs = [{ role: "system", content: SYSTEM_PROMPT }, ...history, { role: "user", content: userContent }];
    return callOpenAICompat(msgs, "https://api.openai.com/v1", OPENAI_KEY, OPENAI_MODEL);
  }

  // Default: nodaroo proxy
  if (!NODAROO_KEY) throw new Error("Chưa set NODAROO_API_KEY hoặc NVIDIA_API_KEY");
  const msgs = [{ role: "system", content: SYSTEM_PROMPT }, ...history, { role: "user", content: userContent }];
  return callOpenAICompat(msgs, NODAROO_URL, NODAROO_KEY, NODAROO_MODEL);
}

// ─── HTTP Server ──────────────────────────────────────────────────────────────

function readBody(req) {
  return new Promise((res, rej) => {
    let buf = "";
    req.on("data", c => (buf += c));
    req.on("end", () => { try { res(JSON.parse(buf || "{}")); } catch { rej(new Error("Invalid JSON")); } });
    req.on("error", rej);
  });
}
function send(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) });
  res.end(data);
}

const server = http.createServer(async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Agent-Secret");
  if (req.method === "OPTIONS") { res.writeHead(204); res.end(); return; }
  if (BRIDGE_SECRET && req.headers["x-agent-secret"] !== BRIDGE_SECRET) {
    send(res, 401, { error: "Unauthorized" }); return;
  }

  if (req.url === "/chat" && req.method === "POST") {
    try {
      const body = await readBody(req);
      if (!body.message) { send(res, 400, { error: "Cần có trường message" }); return; }
      const reply = await chat(body.message, body.context, body.history || []);
      send(res, 200, { agent: AGENT_NAME, reply });
    } catch (e) {
      send(res, 500, { error: e.message });
    }
    return;
  }

  if (req.url === "/" || req.url === "/health") {
    send(res, 200, { status: "ok", agent: AGENT_NAME, provider: PROVIDER });
    return;
  }

  send(res, 404, { error: "Not found" });
});

server.listen(PORT, () => {
  console.log(`[llm-bridge:${AGENT_NAME}] Chạy port ${PORT} | provider: ${PROVIDER}`);
});
