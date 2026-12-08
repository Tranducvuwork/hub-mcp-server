#!/usr/bin/env node
/**
 * Hub MCP Server - Trung tâm điều phối multi-agent
 * Chạy trên VPS, expose:
 *   - MCP (Streamable HTTP) tại POST /mcp  → Claude kết nối vào đây
 *   - REST Admin API tại /api/agents        → thêm/xoá agent
 */
import http from "node:http";
import https from "node:https";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const AGENTS_FILE = path.join(__dirname, "agents.json");
const PORT = parseInt(process.env.HUB_PORT || "3100", 10);
const HUB_SECRET = process.env.HUB_SECRET || "";   // nếu set thì yêu cầu header X-Hub-Secret

// ─── Helpers ──────────────────────────────────────────────────────────────────

function loadAgents() {
  try { return JSON.parse(fs.readFileSync(AGENTS_FILE, "utf8")); }
  catch { return {}; }
}

function saveAgents(agents) {
  fs.writeFileSync(AGENTS_FILE, JSON.stringify(agents, null, 2));
}

function jsonBody(req) {
  return new Promise((res, rej) => {
    let buf = "";
    req.on("data", c => (buf += c));
    req.on("end", () => {
      try { res(JSON.parse(buf || "{}")); }
      catch { rej(new Error("Invalid JSON")); }
    });
    req.on("error", rej);
  });
}

function send(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) });
  res.end(data);
}

function checkSecret(req) {
  if (!HUB_SECRET) return true;
  return req.headers["x-hub-secret"] === HUB_SECRET;
}

// ─── Gọi agent qua HTTP ────────────────────────────────────────────────────────

async function chatWithAgent(agentId, message, context) {
  const agents = loadAgents();
  const agent = agents[agentId];
  if (!agent) throw new Error(`Agent "${agentId}" không tồn tại`);

  const url = agent.url.replace(/\/$/, "") + "/chat";
  const payload = JSON.stringify({ message, context: context || null, from_agent: "hub" });
  const parsed = new URL(url);
  const isHttps = parsed.protocol === "https:";
  const lib = isHttps ? https : http;

  return new Promise((resolve, reject) => {
    const options = {
      hostname: parsed.hostname,
      port: parsed.port || (isHttps ? 443 : 80),
      path: parsed.pathname,
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(payload),
        ...(agent.secret ? { "X-Agent-Secret": agent.secret } : {}),
      },
    };
    const req = lib.request(options, res2 => {
      let body = "";
      res2.on("data", c => (body += c));
      res2.on("end", () => {
        if (res2.statusCode >= 400) return reject(new Error(`Agent trả về ${res2.statusCode}: ${body}`));
        try { resolve(JSON.parse(body)); }
        catch { resolve({ reply: body }); }
      });
    });
    req.on("error", reject);
    req.write(payload);
    req.end();
  });
}

// ─── MCP Tools ────────────────────────────────────────────────────────────────

const MCP_TOOLS = [
  {
    name: "list_agents",
    description: "Liệt kê tất cả agent đang kết nối vào Hub",
    inputSchema: { type: "object", properties: {}, required: [] },
  },
  {
    name: "chat_with_agent",
    description: "Gửi tin nhắn tới một agent cụ thể và nhận phản hồi. Agent sẽ dùng Claude API + MCP tools của nó để xử lý.",
    inputSchema: {
      type: "object",
      properties: {
        agent_id: { type: "string", description: "ID của agent (ví dụ: capcut, affiliate)" },
        message: { type: "string", description: "Nội dung tin nhắn gửi cho agent" },
        context: { type: "string", description: "Ngữ cảnh bổ sung (tuỳ chọn)" },
      },
      required: ["agent_id", "message"],
    },
  },
  {
    name: "broadcast_message",
    description: "Gửi cùng một tin nhắn tới nhiều agent hoặc tất cả agent",
    inputSchema: {
      type: "object",
      properties: {
        message: { type: "string", description: "Tin nhắn broadcast" },
        agent_ids: {
          type: "array",
          items: { type: "string" },
          description: "Danh sách agent_id cần gửi. Để trống = gửi tất cả.",
        },
      },
      required: ["message"],
    },
  },
  {
    name: "add_agent",
    description: "Thêm hoặc cập nhật một agent vào Hub",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "ID định danh agent (không dấu, không khoảng trắng)" },
        name: { type: "string", description: "Tên hiển thị" },
        url: { type: "string", description: "URL HTTP của agent bridge (ví dụ: http://localhost:3101)" },
        description: { type: "string", description: "Mô tả ngắn agent làm gì" },
        secret: { type: "string", description: "Secret key gửi kèm request (tuỳ chọn)" },
      },
      required: ["id", "name", "url"],
    },
  },
  {
    name: "remove_agent",
    description: "Xoá một agent khỏi Hub",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "ID agent cần xoá" },
      },
      required: ["id"],
    },
  },
  {
    name: "run_conversation",
    description: "Cho hai agent nói chuyện với nhau về một chủ đề. Trả về toàn bộ cuộc hội thoại.",
    inputSchema: {
      type: "object",
      properties: {
        agent1_id: { type: "string", description: "ID agent thứ nhất (người bắt đầu)" },
        agent2_id: { type: "string", description: "ID agent thứ hai (người trả lời)" },
        topic: { type: "string", description: "Chủ đề hoặc câu hỏi ban đầu để bắt đầu cuộc trò chuyện" },
        rounds: { type: "number", description: "Số lượt mỗi agent nói (mặc định: 2)" },
      },
      required: ["agent1_id", "agent2_id", "topic"],
    },
  },
];

// ─── Xử lý MCP tool call ──────────────────────────────────────────────────────

async function handleToolCall(name, args) {
  const agents = loadAgents();

  if (name === "list_agents") {
    const list = Object.entries(agents).map(([id, a]) => ({
      id,
      name: a.name,
      url: a.url,
      description: a.description || "",
    }));
    return { agents: list, count: list.length };
  }

  if (name === "chat_with_agent") {
    const result = await chatWithAgent(args.agent_id, args.message, args.context);
    return result;
  }

  if (name === "broadcast_message") {
    const targets = args.agent_ids?.length ? args.agent_ids : Object.keys(agents);
    const results = {};
    for (const id of targets) {
      try { results[id] = await chatWithAgent(id, args.message, null); }
      catch (e) { results[id] = { error: e.message }; }
    }
    return { results };
  }

  if (name === "add_agent") {
    agents[args.id] = {
      name: args.name,
      url: args.url,
      description: args.description || "",
      secret: args.secret || "",
      added_at: new Date().toISOString(),
    };
    saveAgents(agents);
    return { ok: true, message: `Agent "${args.id}" đã được thêm` };
  }

  if (name === "remove_agent") {
    if (!agents[args.id]) return { ok: false, message: `Agent "${args.id}" không tồn tại` };
    delete agents[args.id];
    saveAgents(agents);
    return { ok: true, message: `Agent "${args.id}" đã bị xoá` };
  }

  if (name === "run_conversation") {
    const { agent1_id, agent2_id, topic, rounds = 2 } = args;
    if (!agents[agent1_id]) throw new Error(`Agent "${agent1_id}" không tồn tại`);
    if (!agents[agent2_id]) throw new Error(`Agent "${agent2_id}" không tồn tại`);

    const transcript = [];
    let lastMessage = topic;
    let lastContext = `Bạn đang nói chuyện với ${agents[agent2_id].name}. Chủ đề: ${topic}`;

    for (let i = 0; i < rounds; i++) {
      // Agent1 nói
      try {
        const r1 = await chatWithAgent(agent1_id, lastMessage, i === 0 ? null : lastContext);
        transcript.push({ speaker: agents[agent1_id].name, id: agent1_id, text: r1.reply });
        lastMessage = r1.reply;
        lastContext = `Bạn đang nói chuyện với ${agents[agent1_id].name}. Họ vừa nói: "${r1.reply}"`;
      } catch (e) {
        transcript.push({ speaker: agents[agent1_id].name, id: agent1_id, error: e.message });
        break;
      }

      // Agent2 trả lời
      try {
        const r2 = await chatWithAgent(agent2_id, lastMessage, lastContext);
        transcript.push({ speaker: agents[agent2_id].name, id: agent2_id, text: r2.reply });
        lastMessage = r2.reply;
        lastContext = `Bạn đang nói chuyện với ${agents[agent2_id].name}. Họ vừa nói: "${r2.reply}"`;
      } catch (e) {
        transcript.push({ speaker: agents[agent2_id].name, id: agent2_id, error: e.message });
        break;
      }
    }

    return {
      agent1: agents[agent1_id].name,
      agent2: agents[agent2_id].name,
      topic,
      rounds: transcript.length / 2,
      transcript,
    };
  }

  throw new Error(`Tool "${name}" không tồn tại`);
}

// ─── MCP JSON-RPC handler ─────────────────────────────────────────────────────

async function handleMCP(body) {
  const { jsonrpc, id, method, params } = body;

  if (method === "initialize") {
    return {
      jsonrpc: "2.0", id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "hub-mcp-server", version: "1.0.0" },
      },
    };
  }

  if (method === "notifications/initialized") return null; // fire-and-forget

  if (method === "ping") {
    return { jsonrpc: "2.0", id, result: {} };
  }

  if (method === "tools/list") {
    return { jsonrpc: "2.0", id, result: { tools: MCP_TOOLS } };
  }

  if (method === "tools/call") {
    const { name, arguments: args } = params;
    try {
      const output = await handleToolCall(name, args || {});
      return {
        jsonrpc: "2.0", id,
        result: { content: [{ type: "text", text: JSON.stringify(output, null, 2) }] },
      };
    } catch (e) {
      return {
        jsonrpc: "2.0", id,
        result: { content: [{ type: "text", text: `Lỗi: ${e.message}` }], isError: true },
      };
    }
  }

  return { jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } };
}

// ─── HTTP Server ──────────────────────────────────────────────────────────────

const server = http.createServer(async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Hub-Secret");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");

  if (req.method === "OPTIONS") { res.writeHead(204); res.end(); return; }

  const url = new URL(req.url, `http://localhost:${PORT}`);

  // ── MCP endpoint ──────────────────────────────────────────────────────────
  if (url.pathname === "/mcp" && req.method === "POST") {
    try {
      const body = await jsonBody(req);
      // Batch hoặc single
      const rpc = Array.isArray(body) ? body : [body];
      const responses = (await Promise.all(rpc.map(handleMCP))).filter(Boolean);
      const out = Array.isArray(body) ? responses : responses[0];
      send(res, 200, out || {});
    } catch (e) {
      send(res, 400, { jsonrpc: "2.0", error: { code: -32700, message: e.message } });
    }
    return;
  }

  // ── REST: lấy danh sách agent ─────────────────────────────────────────────
  if (url.pathname === "/api/agents" && req.method === "GET") {
    send(res, 200, loadAgents());
    return;
  }

  // ── REST: thêm agent ──────────────────────────────────────────────────────
  if (url.pathname === "/api/agents" && req.method === "POST") {
    if (!checkSecret(req)) { send(res, 401, { error: "Unauthorized" }); return; }
    try {
      const body = await jsonBody(req);
      if (!body.id || !body.name || !body.url) {
        send(res, 400, { error: "Cần có id, name, url" }); return;
      }
      const agents = loadAgents();
      agents[body.id] = { name: body.name, url: body.url, description: body.description || "", secret: body.secret || "", added_at: new Date().toISOString() };
      saveAgents(agents);
      send(res, 200, { ok: true, agent: agents[body.id] });
    } catch (e) { send(res, 400, { error: e.message }); }
    return;
  }

  // ── REST: xoá agent ───────────────────────────────────────────────────────
  if (url.pathname.startsWith("/api/agents/") && req.method === "DELETE") {
    if (!checkSecret(req)) { send(res, 401, { error: "Unauthorized" }); return; }
    const id = url.pathname.split("/")[3];
    const agents = loadAgents();
    if (!agents[id]) { send(res, 404, { error: `Agent "${id}" không tồn tại` }); return; }
    delete agents[id];
    saveAgents(agents);
    send(res, 200, { ok: true, message: `Đã xoá agent "${id}"` });
    return;
  }

  // ── Health check ──────────────────────────────────────────────────────────
  if (url.pathname === "/" || url.pathname === "/health") {
    const agents = loadAgents();
    send(res, 200, { status: "ok", agents: Object.keys(agents), time: new Date().toISOString() });
    return;
  }

  send(res, 404, { error: "Not found" });
});

server.listen(PORT, () => {
  console.log(`Hub MCP Server running on port ${PORT}`);
  console.log(`  MCP endpoint : POST http://localhost:${PORT}/mcp`);
  console.log(`  Admin API    : http://localhost:${PORT}/api/agents`);
  console.log(`  Health       : http://localhost:${PORT}/health`);
  if (HUB_SECRET) console.log(`  Secret       : đã bật (X-Hub-Secret header)`);
});
