#!/usr/bin/env node
/**
 * Agent HTTP Bridge - Bọc bất kỳ MCP stdio server thành HTTP /chat endpoint
 *
 * Dùng:
 *   node agent-bridge.mjs --port 3101 --server ../agent-team-capcut/mcp_server.mjs --name "CapCut"
 *
 * Env cần thiết (chọn 1 trong 2 LLM provider):
 *   ANTHROPIC_API_KEY=sk-ant-...          (Claude)
 *   NVIDIA_API_KEY=nvapi-...              (NVIDIA NIM - mặc định nếu có)
 *   NVIDIA_BASE_URL=https://integrate.api.nvidia.com/v1
 *   NVIDIA_MODEL=nvidia/llama-3.3-70b-instruct
 */
import http from "node:http";
import https from "node:https";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import readline from "node:readline";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ─── Parse args ──────────────────────────────────────────────────────────────
const argv = process.argv.slice(2);
function getArg(flag, envKey, def = "") {
  const i = argv.indexOf(flag);
  if (i !== -1 && argv[i + 1]) return argv[i + 1];
  return process.env[envKey] || def;
}

const PORT        = parseInt(getArg("--port",   "BRIDGE_PORT",   "3101"), 10);
const SERVER_PATH = getArg("--server", "BRIDGE_SERVER", "");
const AGENT_NAME  = getArg("--name",   "BRIDGE_NAME",   "Agent");
const BRIDGE_SECRET = process.env.BRIDGE_SECRET || "";
const RPC_TIMEOUT_MS = parseInt(process.env.BRIDGE_RPC_TIMEOUT_MS || "120000", 10); // upload/AI tools can be slow

// LLM config — ưu tiên NVIDIA nếu có key
const NVIDIA_KEY   = process.env.NVIDIA_API_KEY || "";
const NVIDIA_URL   = process.env.NVIDIA_BASE_URL || "https://integrate.api.nvidia.com/v1";
const NVIDIA_MODEL = process.env.NVIDIA_MODEL || process.env.NVIDIA_PRIMARY_MODEL || "nvidia/llama-3.3-70b-instruct";
const ANTHROPIC_KEY = process.env.ANTHROPIC_API_KEY || "";
const ANTHROPIC_MODEL = process.env.CLAUDE_MODEL || "claude-sonnet-4-6";

const LLM_PROVIDER = NVIDIA_KEY ? "nvidia" : (ANTHROPIC_KEY ? "anthropic" : null);

if (!SERVER_PATH) {
  console.error("Lỗi: cần truyền --server <path/to/mcp_server>"); process.exit(1);
}
if (!LLM_PROVIDER) {
  console.error("Lỗi: cần NVIDIA_API_KEY hoặc ANTHROPIC_API_KEY"); process.exit(1);
}

// ─── MCP stdio client ─────────────────────────────────────────────────────────

class MCPClient {
  constructor(serverPath) {
    this.serverPath = path.resolve(__dirname, serverPath);
    this.proc = null;
    this.rl = null;
    this.pending = new Map();
    this.nextId = 1;
    this.tools = [];
    this.ready = false;
  }

  start() {
    const isNode = /\.(mjs|js)$/.test(this.serverPath);
    const cmd  = isNode ? "node" : "python3";
    const args = [this.serverPath];

    this.proc = spawn(cmd, args, {
      cwd: path.dirname(this.serverPath),
      stdio: ["pipe", "pipe", "inherit"],
      env: { ...process.env },
    });

    this.rl = readline.createInterface({ input: this.proc.stdout });
    this.rl.on("line", line => {
      if (!line.trim()) return;
      try {
        const msg = JSON.parse(line);
        if (msg.id !== undefined) {
          const cb = this.pending.get(msg.id);
          if (cb) { this.pending.delete(msg.id); cb(msg); }
        }
      } catch {}
    });

    this.proc.on("exit", code => {
      console.error(`[bridge:${AGENT_NAME}] MCP server thoát code=${code}`);
      this.ready = false;
    });
  }

  rpc(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id  = this.nextId++;
      const msg = JSON.stringify({ jsonrpc: "2.0", id, method, params });
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`RPC timeout: ${method}`));
      }, RPC_TIMEOUT_MS);
      this.pending.set(id, r => {
        clearTimeout(timer);
        if (r.error) reject(new Error(r.error.message));
        else resolve(r.result);
      });
      this.proc.stdin.write(msg + "\n");
    });
  }

  async init() {
    this.start();
    await new Promise(r => setTimeout(r, 1500)); // Python cần thêm thời gian boot
    try {
      await this.rpc("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "agent-bridge", version: "1.0.0" },
      });
      this.proc.stdin.write(
        JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }) + "\n"
      );
      const { tools } = await this.rpc("tools/list");
      this.tools = tools || [];
      this.ready = true;
      console.log(`[bridge:${AGENT_NAME}] Ready — ${this.tools.length} tools`);
    } catch (e) {
      console.error(`[bridge:${AGENT_NAME}] Init thất bại:`, e.message);
    }
  }

  async callTool(name, args) {
    const result = await this.rpc("tools/call", { name, arguments: args });
    return result?.content?.[0]?.text || JSON.stringify(result);
  }
}

// ─── LLM calls ────────────────────────────────────────────────────────────────

function httpsPost(hostname, path2, body, headers) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = https.request(
      { hostname, path: path2, method: "POST",
        headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data), ...headers } },
      res => { let buf = ""; res.on("data", c => (buf += c)); res.on("end", () => { try { resolve(JSON.parse(buf)); } catch { reject(new Error(`JSON parse fail (${res.statusCode}): ${buf.slice(0,200)}`)); } }); }
    );
    req.on("error", reject);
    req.write(data); req.end();
  });
}

async function callNvidia(messages, tools) {
  // NVIDIA NIM dùng OpenAI-compatible API
  const nvidiaHost = new URL(NVIDIA_URL).hostname;
  const nvidiaPath = new URL(NVIDIA_URL).pathname + "/chat/completions";
  const body = {
    model: NVIDIA_MODEL,
    messages,
    max_tokens: 4096,
    stream: false,
    ...(tools?.length ? { tools } : {}),
  };
  return httpsPost(nvidiaHost, nvidiaPath, body, { Authorization: `Bearer ${NVIDIA_KEY}` });
}

async function callAnthropic(systemPrompt, messages, tools) {
  const body = {
    model: ANTHROPIC_MODEL,
    max_tokens: 2048,
    system: systemPrompt,
    messages,
    ...(tools?.length ? { tools: tools.map(t => ({ name: t.name, description: t.description, input_schema: t.inputSchema })) } : {}),
  };
  return httpsPost("api.anthropic.com", "/v1/messages", body, {
    "x-api-key": ANTHROPIC_KEY,
    "anthropic-version": "2023-06-01",
  });
}

// ─── Agentic loop ─────────────────────────────────────────────────────────────

async function runAgent(mcp, message, context) {
  if (!mcp.ready) throw new Error("MCP server chưa sẵn sàng");

  const system = `Bạn là ${AGENT_NAME}. Dùng tools để hoàn thành yêu cầu.${context ? `\nNgữ cảnh: ${context}` : ""}`;

  if (LLM_PROVIDER === "nvidia") {
    // OpenAI-compatible loop
    const nvTools = mcp.tools.map(t => ({
      type: "function",
      function: { name: t.name, description: t.description, parameters: t.inputSchema },
    }));
    const msgs = [
      { role: "system", content: system },
      { role: "user", content: message },
    ];

    for (let i = 0; i < 10; i++) {
      const resp = await callNvidia(msgs, nvTools);
      if (resp.error) throw new Error(resp.error.message || JSON.stringify(resp.error));

      const choice = resp.choices?.[0];
      if (!choice) throw new Error(`NVIDIA API lỗi: ${JSON.stringify(resp).slice(0, 200)}`);

      const { finish_reason, message: assistantMsg } = choice;
      msgs.push(assistantMsg);

      if (finish_reason === "stop" || finish_reason === "length") {
        // Nemotron reasoning model: content có thể null, dùng reasoning_content
        return assistantMsg.content || assistantMsg.reasoning_content || "Hoàn thành";
      }

      if (finish_reason === "tool_calls" && assistantMsg.tool_calls?.length) {
        for (const tc of assistantMsg.tool_calls) {
          const args = typeof tc.function.arguments === "string"
            ? JSON.parse(tc.function.arguments) : tc.function.arguments;
          let toolOut;
          try { toolOut = await mcp.callTool(tc.function.name, args); }
          catch (e) { toolOut = `Lỗi: ${e.message}`; }
          msgs.push({ role: "tool", tool_call_id: tc.id, content: toolOut });
        }
        continue;
      }

      return assistantMsg.content || `Dừng: ${finish_reason}`;
    }
    return "Đã đạt giới hạn vòng lặp";
  }

  // Anthropic loop
  const anthropicTools = mcp.tools.map(t => ({
    name: t.name, description: t.description, input_schema: t.inputSchema,
  }));
  const msgs = [{ role: "user", content: message }];

  for (let i = 0; i < 10; i++) {
    const resp = await callAnthropic(system, msgs, anthropicTools);
    if (resp.type === "error") throw new Error(resp.error?.message);

    const { stop_reason, content } = resp;
    msgs.push({ role: "assistant", content });

    if (stop_reason === "end_turn") {
      return content.find(b => b.type === "text")?.text || "Hoàn thành";
    }
    if (stop_reason === "tool_use") {
      const results = [];
      for (const b of content.filter(x => x.type === "tool_use")) {
        let out;
        try { out = await mcp.callTool(b.name, b.input); }
        catch (e) { out = `Lỗi: ${e.message}`; }
        results.push({ type: "tool_result", tool_use_id: b.id, content: out });
      }
      msgs.push({ role: "user", content: results });
      continue;
    }
    return content.find(b => b.type === "text")?.text || `Dừng: ${stop_reason}`;
  }
  return "Đã đạt giới hạn vòng lặp";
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

const mcp = new MCPClient(SERVER_PATH);
await mcp.init();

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
      const reply = await runAgent(mcp, body.message, body.context);
      send(res, 200, { agent: AGENT_NAME, reply });
    } catch (e) {
      send(res, 500, { error: e.message });
    }
    return;
  }

  if (req.url === "/tools" && req.method === "GET") {
    send(res, 200, { agent: AGENT_NAME, llm: LLM_PROVIDER, tools: mcp.tools.map(t => ({ name: t.name, description: t.description })) });
    return;
  }

  if (req.url === "/" || req.url === "/health") {
    send(res, 200, { status: "ok", agent: AGENT_NAME, llm: LLM_PROVIDER, tools: mcp.tools.length, ready: mcp.ready });
    return;
  }

  send(res, 404, { error: "Not found" });
});

server.listen(PORT, () => {
  console.log(`[bridge:${AGENT_NAME}] Chạy port ${PORT} | LLM: ${LLM_PROVIDER} | ${mcp.tools.length} tools`);
});
