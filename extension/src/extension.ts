import * as vscode from "vscode";
import * as http from "http";

let server: http.Server | undefined;

// Store conversation history per session (keyed by session ID)
const sessions = new Map<
  string,
  vscode.LanguageModelChatMessage[]
>();

export function activate(context: vscode.ExtensionContext) {
  context.subscriptions.push(
    vscode.commands.registerCommand("copilotBridge.start", () =>
      startServer(context)
    ),
    vscode.commands.registerCommand("copilotBridge.stop", stopServer)
  );

  // Auto-start on activation
  startServer(context);
}

export function deactivate() {
  stopServer();
}

async function startServer(context: vscode.ExtensionContext) {
  if (server) {
    vscode.window.showInformationMessage("Copilot Bridge server is already running.");
    return;
  }

  const port = vscode.workspace
    .getConfiguration("copilotBridge")
    .get<number>("port", 3141);

  server = http.createServer(async (req, res) => {
    // CORS headers for local use
    res.setHeader("Access-Control-Allow-Origin", "http://localhost:*");
    res.setHeader("Access-Control-Allow-Methods", "POST, GET, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    try {
      if (req.method === "GET" && req.url === "/health") {
        return sendJson(res, 200, { status: "ok" });
      }

      if (req.method === "GET" && req.url === "/models") {
        return await handleListModels(res);
      }

      if (req.method === "POST" && req.url === "/chat") {
        return await handleChat(req, res);
      }

      if (req.method === "POST" && req.url === "/chat/stream") {
        return await handleChatStream(req, res);
      }

      if (req.method === "DELETE" && req.url?.startsWith("/session/")) {
        const sessionId = req.url.slice("/session/".length);
        sessions.delete(sessionId);
        return sendJson(res, 200, { deleted: sessionId });
      }

      sendJson(res, 404, { error: "Not found" });
    } catch (err: any) {
      console.error("Copilot Bridge error:", err);
      sendJson(res, 500, { error: err.message ?? "Internal error" });
    }
  });

  server.listen(port, "127.0.0.1", () => {
    vscode.window.showInformationMessage(
      `Copilot Bridge running on http://127.0.0.1:${port}`
    );
  });

  server.on("error", (err: any) => {
    if (err.code === "EADDRINUSE") {
      vscode.window.showErrorMessage(
        `Port ${port} is already in use. Change copilotBridge.port in settings.`
      );
    } else {
      vscode.window.showErrorMessage(`Copilot Bridge error: ${err.message}`);
    }
    server = undefined;
  });
}

function stopServer() {
  if (server) {
    server.close();
    server = undefined;
    sessions.clear();
    vscode.window.showInformationMessage("Copilot Bridge server stopped.");
  }
}

// ── Handlers ──────────────────────────────────────────────

async function handleListModels(res: http.ServerResponse) {
  const models = await vscode.lm.selectChatModels();
  sendJson(
    res,
    200,
    models.map((m) => ({
      id: m.id,
      name: m.name,
      vendor: m.vendor,
      family: m.family,
      version: m.version,
      maxInputTokens: m.maxInputTokens,
    }))
  );
}

async function handleChat(
  req: http.IncomingMessage,
  res: http.ServerResponse
) {
  const body = await readBody(req);
  const { message, systemPrompt, model, sessionId } = body;

  if (!message) {
    return sendJson(res, 400, { error: "message is required" });
  }

  const chatModel = await pickModel(model);
  if (!chatModel) {
    const allModels = await vscode.lm.selectChatModels();
    return sendJson(res, 503, {
      error: "No language model available. Is GitHub Copilot active?",
      availableModels: allModels.map((m) => `${m.vendor}/${m.family}/${m.id}`),
    });
  }

  const messages = getOrCreateSession(sessionId, systemPrompt);
  messages.push(vscode.LanguageModelChatMessage.User(message));

  try {
    const response = await chatModel.sendRequest(
      messages,
      {},
      undefined
    );

    let result = "";
    for await (const chunk of response.text) {
      result += chunk;
    }

    if (result) {
      messages.push(vscode.LanguageModelChatMessage.Assistant(result));
    }

    sendJson(res, 200, {
      response: result,
      model: chatModel.id,
      sessionId: sessionId ?? "default",
    });
  } catch (err: any) {
    const errMsg =
      err instanceof vscode.LanguageModelError
        ? `LM Error [${err.code}]: ${err.message}`
        : err.message ?? String(err);
    console.error("Copilot Bridge chat error:", errMsg);
    sendJson(res, 500, { error: errMsg });
  }
}

async function handleChatStream(
  req: http.IncomingMessage,
  res: http.ServerResponse
) {
  const body = await readBody(req);
  const { message, systemPrompt, model, sessionId } = body;

  if (!message) {
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "message is required" }));
    return;
  }

  const chatModel = await pickModel(model);
  if (!chatModel) {
    const allModels = await vscode.lm.selectChatModels();
    res.writeHead(503, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        error: "No language model available. Is GitHub Copilot active?",
        availableModels: allModels.map((m) => `${m.vendor}/${m.family}/${m.id}`),
      })
    );
    return;
  }

  const messages = getOrCreateSession(sessionId, systemPrompt);
  messages.push(vscode.LanguageModelChatMessage.User(message));

  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });

  const STREAM_TIMEOUT_MS = 60_000;
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;

  try {
    const abortController = new AbortController();

    timeoutHandle = setTimeout(() => {
      abortController.abort();
      res.write(`data: ${JSON.stringify({ error: "Request timed out after 60s" })}\n\n`);
      res.write(`data: ${JSON.stringify({ done: true, model: chatModel.id, responseLength: 0 })}\n\n`);
      res.end();
    }, STREAM_TIMEOUT_MS);

    const response = await chatModel.sendRequest(
      messages,
      {},
      undefined,
    );

    let fullResponse = "";
    for await (const chunk of response.text) {
      fullResponse += chunk;
      res.write(`data: ${JSON.stringify({ chunk })}\n\n`);
    }

    clearTimeout(timeoutHandle);
    timeoutHandle = undefined;

    if (fullResponse) {
      messages.push(vscode.LanguageModelChatMessage.Assistant(fullResponse));
    }

    res.write(
      `data: ${JSON.stringify({ done: true, model: chatModel.id, responseLength: fullResponse.length })}\n\n`
    );
  } catch (err: any) {
    if (timeoutHandle) { clearTimeout(timeoutHandle); }
    const errMsg =
      err instanceof vscode.LanguageModelError
        ? `LM Error [${err.code}]: ${err.message}`
        : err.message ?? String(err);
    console.error("Copilot Bridge stream error:", errMsg);
    res.write(`data: ${JSON.stringify({ error: errMsg })}\n\n`);
    res.write(`data: ${JSON.stringify({ done: true, model: chatModel.id, responseLength: 0 })}\n\n`);
  }

  res.end();
}

// ── Helpers ───────────────────────────────────────────────

// Preferred model IDs in priority order
const PREFERRED_MODELS = [
  "gpt-4o",
  "gpt-5-mini",
  "gpt-4.1",
  "gpt-4o-mini",
  "claude-haiku-4.5",
  "copilot-fast",
];

async function pickModel(
  preferred?: string
): Promise<vscode.LanguageModelChat | undefined> {
  if (preferred) {
    const exact = await vscode.lm.selectChatModels({ id: preferred });
    if (exact.length) return exact[0];
  }

  // Try preferred models in order
  const allModels = await vscode.lm.selectChatModels({ vendor: "copilot" });
  for (const id of PREFERRED_MODELS) {
    const match = allModels.find((m) => m.id === id);
    if (match) return match;
  }

  // Fall back to any available model
  const any = await vscode.lm.selectChatModels();
  return any[0];
}

function getOrCreateSession(
  sessionId?: string,
  systemPrompt?: string
): vscode.LanguageModelChatMessage[] {
  const id = sessionId ?? "default";
  if (!sessions.has(id)) {
    const msgs: vscode.LanguageModelChatMessage[] = [];
    if (systemPrompt) {
      msgs.push(vscode.LanguageModelChatMessage.User(systemPrompt));
    }
    sessions.set(id, msgs);
  }
  return sessions.get(id)!;
}

function readBody(req: http.IncomingMessage): Promise<any> {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (chunk) => (data += chunk));
    req.on("end", () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, data: any) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(data, null, 2));
}
