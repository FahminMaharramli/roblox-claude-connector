import { createServer } from "node:http";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { stdin, stdout, stderr } from "node:process";
import readline from "node:readline";
import { pathToFileURL } from "node:url";

const PROTOCOL_VERSION = "2024-11-05";
const MAX_BODY_BYTES = 110_000;
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_PENDING = 32;

const toolDefinitions = [
  {
    name: "get_selection",
    description: "Get the objects currently selected in Roblox Studio.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "get_instance_tree",
    description: "Inspect an instance and its descendants in the open Studio place.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Instance path, for example Workspace or Workspace.Folder." },
        maxDepth: { type: "integer", minimum: 0, maximum: 8, description: "Maximum descendant depth (default 3)." },
      },
      required: ["path"],
      additionalProperties: false,
    },
  },
  {
    name: "read_script",
    description: "Read source from a Script, LocalScript, or ModuleScript in Studio.",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string", description: "Instance path, for example ServerScriptService.Main." } },
      required: ["path"],
      additionalProperties: false,
    },
  },
  {
    name: "write_script",
    description: "Replace a script's source in Studio. This edits source only; it does not run the script.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Instance path to a Script, LocalScript, or ModuleScript." },
        source: { type: "string", description: "Complete replacement source, up to 100 KB." },
      },
      required: ["path", "source"],
      additionalProperties: false,
    },
  },
  {
    name: "create_instance",
    description: "Create a Part, Folder, Model, or Attachment under an existing parent.",
    inputSchema: {
      type: "object",
      properties: {
        className: { type: "string", enum: ["Part", "Folder", "Model", "Attachment"] },
        parentPath: { type: "string", description: "Parent instance path (default Workspace)." },
        name: { type: "string", description: "Optional instance name." },
      },
      required: ["className"],
      additionalProperties: false,
    },
  },
];

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validateToolArguments(name, args) {
  if (!isRecord(args)) throw new Error("Tool arguments must be a JSON object.");
  const allowed = {
    get_selection: [],
    get_instance_tree: ["path", "maxDepth"],
    read_script: ["path"],
    write_script: ["path", "source"],
    create_instance: ["className", "parentPath", "name"],
  }[name];
  if (!allowed) throw new Error(`Unknown tool: ${name}`);
  for (const key of Object.keys(args)) {
    if (!allowed.includes(key)) throw new Error(`Unexpected argument: ${key}`);
  }
  if (name === "get_instance_tree" || name === "read_script" || name === "write_script") {
    if (typeof args.path !== "string" || args.path.length === 0 || args.path.length > 512) {
      throw new Error("path must be a non-empty string of at most 512 characters.");
    }
  }
  if (name === "get_instance_tree" && args.maxDepth !== undefined
      && (!Number.isInteger(args.maxDepth) || args.maxDepth < 0 || args.maxDepth > 8)) {
    throw new Error("maxDepth must be an integer from 0 to 8.");
  }
  if (name === "write_script") {
    if (typeof args.source !== "string" || Buffer.byteLength(args.source, "utf8") > 100_000) {
      throw new Error("source must be a string of at most 100 KB.");
    }
  }
  if (name === "create_instance") {
    if (!["Part", "Folder", "Model", "Attachment"].includes(args.className)) {
      throw new Error("className must be Part, Folder, Model, or Attachment.");
    }
    for (const key of ["parentPath", "name"]) {
      if (args[key] !== undefined && (typeof args[key] !== "string" || args[key].length > 512)) {
        throw new Error(`${key} must be a string of at most 512 characters.`);
      }
    }
    if (args.name !== undefined && args.name.length === 0) throw new Error("name must not be empty.");
  }
}

function createBridge({ token, port = 38271, requestTimeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  if (typeof token !== "string" || token.length < 16) {
    throw new Error("ROBLOX_BRIDGE_TOKEN must be set to at least 16 characters.");
  }
  const queue = [];
  const pending = new Map();
  let closed = false;

  const server = createServer(async (req, res) => {
    const auth = req.headers.authorization ?? "";
    const expected = Buffer.from(`Bearer ${token}`);
    const received = Buffer.from(auth);
    if (expected.length !== received.length || !timingSafeEqual(expected, received)) {
      res.writeHead(401, { "content-type": "application/json" }).end('{"error":"Unauthorized"}');
      return;
    }

    if (req.method === "GET" && req.url === "/poll") {
      const command = queue.shift() ?? null;
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ command }));
      return;
    }

    if (req.method === "POST" && req.url === "/result") {
      let raw = "";
      try {
        for await (const chunk of req) {
          raw += chunk;
          if (Buffer.byteLength(raw, "utf8") > MAX_BODY_BYTES) {
            res.writeHead(413).end();
            return;
          }
        }
        const body = JSON.parse(raw);
        if (!isRecord(body) || typeof body.id !== "string" || !pending.has(body.id)) {
          res.writeHead(404, { "content-type": "application/json" }).end('{"error":"Unknown request"}');
          return;
        }
        const current = pending.get(body.id);
        clearTimeout(current.timer);
        pending.delete(body.id);
        if (body.ok === true) current.resolve(body.data);
        else current.reject(new Error(typeof body.error === "string" ? body.error : "Studio plugin reported an error."));
        res.writeHead(204).end();
      } catch {
        res.writeHead(400, { "content-type": "application/json" }).end('{"error":"Invalid result payload"}');
      }
      return;
    }

    res.writeHead(404, { "content-type": "application/json" }).end('{"error":"Not found"}');
  });

  function enqueue(tool, args) {
    if (closed) return Promise.reject(new Error("Bridge is shutting down."));
    if (pending.size >= MAX_PENDING) return Promise.reject(new Error("Too many pending Studio requests."));
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        const index = queue.findIndex((entry) => entry.id === id);
        if (index !== -1) queue.splice(index, 1);
        reject(new Error("Timed out waiting for Roblox Studio. Check that the plugin is connected."));
      }, requestTimeoutMs);
      pending.set(id, { resolve, reject, timer });
      queue.push({ id, tool, args });
    });
  }

  async function listen() {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", resolve);
    });
    return server.address().port;
  }

  function close() {
    closed = true;
    for (const item of pending.values()) {
      clearTimeout(item.timer);
      item.reject(new Error("Bridge shut down."));
    }
    pending.clear();
    queue.length = 0;
    server.close();
  }

  return { enqueue, listen, close };
}

function rpcError(id, code, message) {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message } };
}

function toolResult(text, isError = false) {
  return { content: [{ type: "text", text }], isError };
}

async function handleRpc(message, bridge) {
  if (!isRecord(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
    return rpcError(message?.id, -32600, "Invalid JSON-RPC request.");
  }
  const hasId = Object.hasOwn(message, "id");
  if (!hasId) return null;

  if (message.method === "initialize") {
    return {
      jsonrpc: "2.0",
      id: message.id,
      result: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: "roblox-studio-connector", version: "0.1.0" },
      },
    };
  }
  if (message.method === "ping") return { jsonrpc: "2.0", id: message.id, result: {} };
  if (message.method === "tools/list") {
    return { jsonrpc: "2.0", id: message.id, result: { tools: toolDefinitions } };
  }
  if (message.method === "tools/call") {
    const params = message.params;
    if (!isRecord(params) || typeof params.name !== "string") {
      return rpcError(message.id, -32602, "tools/call requires a tool name.");
    }
    try {
      validateToolArguments(params.name, params.arguments ?? {});
      const result = await bridge.enqueue(params.name, params.arguments ?? {});
      return { jsonrpc: "2.0", id: message.id, result: toolResult(JSON.stringify(result)) };
    } catch (error) {
      return { jsonrpc: "2.0", id: message.id, result: toolResult(error.message, true) };
    }
  }
  return rpcError(message.id, -32601, `Method not found: ${message.method}`);
}

async function main() {
  const token = process.env.ROBLOX_BRIDGE_TOKEN;
  const port = Number(process.env.ROBLOX_BRIDGE_PORT ?? 38271);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("ROBLOX_BRIDGE_PORT must be 0-65535.");
  const bridge = createBridge({ token, port });
  const boundPort = await bridge.listen();
  stderr.write(`Roblox Studio bridge listening on 127.0.0.1:${boundPort}\n`);

  const input = readline.createInterface({ input: stdin, crlfDelay: Infinity });
  input.on("line", async (line) => {
    let message;
    try {
      message = JSON.parse(line);
      const response = await handleRpc(message, bridge);
      if (response) stdout.write(`${JSON.stringify(response)}\n`);
    } catch (error) {
      stdout.write(`${JSON.stringify(rpcError(message?.id, -32700, error.message))}\n`);
    }
  });
  input.on("close", () => bridge.close());
  process.on("SIGINT", () => {
    bridge.close();
    process.exit(0);
  });
  process.on("SIGTERM", () => {
    bridge.close();
    process.exit(0);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}

export { createBridge, handleRpc, validateToolArguments, toolDefinitions };
