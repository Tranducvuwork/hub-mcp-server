# Hub MCP Server

Trung tâm điều phối **multi-agent** cho hệ thống MMO. Hub cung cấp hai interface:

- **MCP (Streamable HTTP)** tại `POST /mcp` — Claude kết nối vào đây để gọi các tool điều phối agent
- **REST Admin API** tại `/api/agents` — thêm/xoá agent động mà không cần restart

## Kiến trúc

```
Claude Desktop
     │  MCP (JSON-RPC)
     ▼
┌─────────────┐
│  hub.mjs    │  :3100  ← điểm truy cập duy nhất
└──────┬──────┘
       │ HTTP /chat
  ┌────┴─────────────────┐
  │                      │
agent-bridge.mjs     llm-bridge.mjs
  │  (wrap MCP stdio)    │  (Claude / NVIDIA NIM)
  ▼                      ▼
MCP Server           LLM API
(CapCut, Affiliate…) (Claude, ChatGPT…)
```

## Các file chính

| File | Mô tả |
|------|-------|
| `hub.mjs` | Hub server chính — MCP + REST API |
| `agent-bridge.mjs` | Bọc một MCP stdio server thành HTTP `/chat` endpoint |
| `llm-bridge.mjs` | Bridge kết nối trực tiếp tới Claude / NVIDIA NIM |
| `start-all.mjs` | Khởi động toàn bộ hub + các bridge |
| `agents.json` | Registry các agent đang đăng ký (tự sinh) |
| `com.mmo.hub.plist` | macOS launchd plist để chạy Hub như system service |

## Yêu cầu

- Node.js >= 18
- Một trong hai LLM provider:
  - **NVIDIA NIM** — `NVIDIA_API_KEY`
  - **Anthropic Claude** — `ANTHROPIC_API_KEY`

## Cài đặt

```bash
cp .env.example .env
# Điền API key vào .env
node hub.mjs
```

Hoặc khởi động toàn bộ stack:

```bash
node start-all.mjs
```

## Biến môi trường

Sao chép từ `.env.example`:

```env
HUB_PORT=3100          # Port Hub lắng nghe
HUB_SECRET=            # Secret bảo vệ REST API (để trống = không cần)

# LLM (chọn 1)
NVIDIA_API_KEY=nvapi-...
NVIDIA_BASE_URL=https://integrate.api.nvidia.com/v1
NVIDIA_MODEL=nvidia/llama-3.3-70b-instruct

# hoặc
ANTHROPIC_API_KEY=sk-ant-...
CLAUDE_MODEL=claude-sonnet-4-6

BRIDGE_SECRET=         # Secret xác thực request từ Hub đến bridge
```

## MCP Tools

Khi Claude kết nối vào Hub, nó có các tool sau:

| Tool | Mô tả |
|------|-------|
| `list_agents` | Liệt kê tất cả agent đang kết nối |
| `chat_with_agent` | Gửi tin nhắn tới một agent cụ thể |
| `broadcast_message` | Gửi cùng tin nhắn tới nhiều/tất cả agent |
| `add_agent` | Thêm hoặc cập nhật agent vào Hub |
| `remove_agent` | Xoá agent khỏi Hub |
| `run_conversation` | Cho hai agent hội thoại với nhau |

## Thêm agent mới

### Qua REST API

```bash
curl -X POST http://localhost:3100/api/agents \
  -H "Content-Type: application/json" \
  -H "X-Hub-Secret: YOUR_SECRET" \
  -d '{
    "id": "my-agent",
    "name": "My Agent",
    "url": "http://localhost:3110",
    "description": "Mô tả agent"
  }'
```

### Qua MCP tool (Claude)

Dùng tool `add_agent` trực tiếp từ Claude.

## Khởi động agent bridge

Mỗi bridge bọc một MCP server thành HTTP:

```bash
node agent-bridge.mjs --port 3101 --server ../my-agent/mcp_server.mjs --name "MyAgent"
```

## Chạy như service (macOS)

```bash
cp com.mmo.hub.plist ~/Library/LaunchAgents/
launchctl load ~/Library/LaunchAgents/com.mmo.hub.plist
```

## Health check

```
GET http://localhost:3100/health
```

```json
{
  "status": "ok",
  "agents": ["capcut", "affiliate"],
  "time": "2026-12-08T00:00:00.000Z"
}
```
