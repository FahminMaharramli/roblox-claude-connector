import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { once } from "node:events";

const token = "this-is-a-test-token-at-least-16";
let port;
let child;
let lines = [];
let waiters = [];

async function freePort() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const value = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return value;
}

function nextMessage(timeoutMs = 3000) {
  if (lines.length) return Promise.resolve(lines.shift());
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Timed out waiting for MCP message")), timeoutMs);
    waiters.push((line) => {
      clearTimeout(timer);
      resolve(line);
    });
  });
}

function send(message) {
  child.stdin.write(`${JSON.stringify(message)}\n`);
}

async function request(path, options = {}) {
  return fetch(`http://127.0.0.1:${port}${path}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(options.headers ?? {}),
    },
  });
}

before(async () => {
  port = await freePort();
  child = spawn(process.execPath, ["src/server.js"], {
    env: { ...process.env, ROBLOX_BRIDGE_TOKEN: token, ROBLOX_BRIDGE_PORT: String(port) },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let buffer = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    buffer += chunk;
    const entries = buffer.split("\n");
    buffer = entries.pop();
    for (const entry of entries) {
      if (!entry) continue;
      const line = JSON.parse(entry);
      const waiter = waiters.shift();
      if (waiter) waiter(line);
      else lines.push(line);
    }
  });
  await waitForBridge();
});

async function waitForBridge() {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    try {
      const response = await request("/poll");
      if (response.ok) return;
    } catch {
      // The server may not have bound its port yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("Bridge failed to start.");
}

after(async () => {
  if (child && child.exitCode === null) {
    child.kill("SIGTERM");
    await once(child, "exit");
  }
});

test("MCP advertises tools and completes a request through the authenticated bridge", async () => {
  send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  const listed = await nextMessage();
  assert.equal(listed.id, 1);
  assert.deepEqual(listed.result.tools.map((tool) => tool.name), [
    "get_selection",
    "get_instance_tree",
    "read_script",
    "write_script",
    "create_instance",
  ]);

  send({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "get_selection", arguments: {} },
  });
  const deadline = Date.now() + 3000;
  let command;
  while (!command && Date.now() < deadline) {
    const response = await request("/poll");
    const body = await response.json();
    command = body.command;
    if (!command) await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.ok(command);
  assert.equal(command.tool, "get_selection");

  const posted = await request("/result", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: command.id, ok: true, data: [{ name: "Part", className: "Part" }] }),
  });
  assert.equal(posted.status, 204);
  const completed = await nextMessage();
  assert.equal(completed.id, 2);
  assert.equal(JSON.parse(completed.result.content[0].text)[0].name, "Part");
});

test("bridge rejects requests with an invalid token", async () => {
  const response = await fetch(`http://127.0.0.1:${port}/poll`, {
    headers: { Authorization: "Bearer wrong-token" },
  });
  assert.equal(response.status, 401);
});

test("invalid tool arguments fail without queueing a Studio command", async () => {
  send({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "create_instance", arguments: { className: "Script" } },
  });
  const response = await nextMessage();
  assert.equal(response.id, 3);
  assert.equal(response.result.isError, true);
  assert.match(response.result.content[0].text, /className/);
});
