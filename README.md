# Talk to Copilot

Use GitHub Copilot from outside VS Code — via your terminal or any HTTP client.

## How it works

1. A **VS Code extension** starts a local HTTP server (default port `3141`)
2. It bridges requests to GitHub Copilot using VS Code's Language Model API (`vscode.lm`)
3. A **CLI client** (or any tool that speaks HTTP) sends prompts and gets responses

```
Terminal ──HTTP──> VS Code Extension ──vscode.lm──> GitHub Copilot
```

## Setup

### 1. Install the VS Code extension

```bash
cd extension
npm install
npm run compile

# Package as .vsix (requires vsce)
npx @vscode/vsce package --allow-missing-repository

# Install in VS Code
code --install-extension copilot-bridge-0.1.0.vsix
```

### 2. Start the bridge

Open VS Code's command palette (`Ctrl+Shift+P`) and run:

```
Copilot Bridge: Start Server
```

The server auto-starts when VS Code loads the extension.

### 3. Use the CLI

```bash
./cli/copilot-chat
```

Options:
- `--model=<id>` — pick a specific model (see `/models` command)
- `--system="You are a helpful assistant"` — set a system prompt
- `--no-stream` — wait for full response instead of streaming

In-chat commands:
- `/models` — list available models
- `/clear` — reset conversation history
- `/help` — show help
- `"""` — start/end multiline input

## API

All endpoints are on `http://127.0.0.1:3141` (configurable in VS Code settings).

### `GET /health`
Returns `{"status": "ok"}` if the server is running.

### `GET /models`
Lists available language models.

### `POST /chat`
Send a message, get a complete response.

```json
{
  "message": "Explain async/await in JavaScript",
  "sessionId": "my-session",
  "systemPrompt": "Be concise",
  "model": "copilot-gpt-4o"
}
```

Only `message` is required. Response:

```json
{
  "response": "...",
  "model": "copilot-gpt-4o",
  "sessionId": "my-session"
}
```

### `POST /chat/stream`
Same request body as `/chat`, but returns Server-Sent Events:

```
data: {"chunk": "Async"}
data: {"chunk": "/await"}
data: {"done": true, "model": "copilot-gpt-4o"}
```

### `DELETE /session/:id`
Clear conversation history for a session.

## Configuration

In VS Code settings:
- `copilotBridge.port` — server port (default: `3141`)

Environment variables for the CLI:
- `COPILOT_BRIDGE_PORT` — server port (default: `3141`)
- `COPILOT_BRIDGE_HOST` — server host (default: `127.0.0.1`)

## Requirements

- VS Code 1.95+
- GitHub Copilot extension (active subscription)
