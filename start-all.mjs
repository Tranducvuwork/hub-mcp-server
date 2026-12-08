#!/usr/bin/env node
/**
 * Khởi động toàn bộ: Hub + tất cả Bridge định nghĩa trong agents.json
 * Chạy: node start-all.mjs
 *
 * Mỗi agent trong agents.json cần có thêm trường "server_path" và "port"
 * để start-all tự khởi động bridge cho nó.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Load .env vào process.env (không ghi đè biến đã có)
const envFile = path.join(__dirname, ".env");
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, "utf8").split("\n")) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const eq = t.indexOf("=");
    if (eq < 0) continue;
    const key = t.slice(0, eq).trim();
    const val = t.slice(eq + 1).trim();
    if (key && !(key in process.env)) process.env[key] = val;
  }
}

function startProcess(label, cmd, args, env = {}) {
  const proc = spawn(cmd, args, {
    cwd: __dirname,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, ...env },
  });

  proc.stdout.on("data", d => process.stdout.write(`[${label}] ${d}`));
  proc.stderr.on("data", d => process.stderr.write(`[${label}] ${d}`));
  proc.on("exit", code => console.log(`[${label}] thoát với code ${code}`));

  return proc;
}

// Khởi động Hub
startProcess("hub", "node", ["hub.mjs"]);

// Khởi động bridges dựa vào agents.json
const agentsRaw = fs.readFileSync(path.join(__dirname, "agents.json"), "utf8");
const agents = JSON.parse(agentsRaw);

for (const [id, agent] of Object.entries(agents)) {
  if (!agent.port) continue; // bỏ qua nếu không có port

  // Xác định loại bridge
  const script = agent.bridge_script ||
    (agent.server_path ? "agent-bridge.mjs" : null);
  if (!script) continue;

  if (script === "llm-bridge.mjs") {
    startProcess(
      `bridge:${id}`,
      "node",
      [script, "--port", String(agent.port), "--name", agent.name]
    );
  } else if (agent.server_path) {
    startProcess(
      `bridge:${id}`,
      "node",
      [script, "--port", String(agent.port), "--server", agent.server_path, "--name", agent.name]
    );
  }
}

console.log("Tất cả process đã khởi động. Nhấn Ctrl+C để dừng.");

// Dừng tất cả khi nhận SIGINT
process.on("SIGINT", () => {
  console.log("\nDừng tất cả...");
  process.exit(0);
});
