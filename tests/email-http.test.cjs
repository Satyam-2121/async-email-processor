const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { createServer } = require("node:http");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const express = require("express");
const ts = require("typescript");

async function startApi(t, queue) {
  const source = readFileSync(path.join(__dirname, "../src/server.ts"), "utf8");
  const compiled = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, esModuleInterop: true,
  } }).outputText;
  const app = express();
  app.listen = () => {};
  const fakeExpress = Object.assign(() => app, { json: express.json });
  vm.runInNewContext(compiled, {
    exports: {}, process: { env: {}, on() {} }, console: { ...console, error() {} },
    require(name) {
      if (name === "./recipient") return require("./recipient-fixture.cjs");
      if (name === "express") return fakeExpress;
      if (name === "cors") return require("cors");
      if (name === "./queues/emailQueue") return queue;
      throw new Error("Unexpected import: " + name);
    },
  });
  const server = createServer(app);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  return "http://127.0.0.1:" + server.address().port;
}

test("the email API returns JSON for unsupported request encodings", async (t) => {
  let queued = 0;
  const base = await startApi(t, { async enqueueEmail() { queued++; return { id: "1" }; } });
  const endpoint = base + "/send-email";
  for (const headers of [
    { "content-type": "application/json; charset=iso-8859-1" },
    { "content-type": "application/json", "content-encoding": "unsupported" },
  ]) {
    const response = await fetch(endpoint, { method: "POST", headers, body: '{"email":"test@example.org"}' });
    assert.equal(response.status, 415);
    assert.deepEqual(await response.json(), {
      success: false, message: "Unsupported JSON charset or content encoding",
    });
  }
  assert.equal(queued, 0);
});

test("malformed and oversized JSON never reaches the email queue", async (t) => {
  let queued = 0;
  const base = await startApi(t, { async enqueueEmail() { queued++; return { id: "1" }; } });
  for (const [body, status, message] of [
    ['{"email":', 400, "Invalid JSON request body"],
    [JSON.stringify({ email: "test@example.org", padding: "x".repeat(110 * 1024) }),
      413, "Request body is too large"],
  ]) {
    const response = await fetch(base + "/send-email", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });
    assert.equal(response.status, status);
    assert.deepEqual(await response.json(), { success: false, message });
  }
  assert.equal(queued, 0);
});

test("readiness stays uncached and recovers on the same HTTP server", async (t) => {
  let state = "ready";
  const base = await startApi(t, {
    async isEmailQueueReady() {
      if (state === "error") throw new Error("Redis disconnected");
      return state === "ready";
    },
  });
  for (const [next, status] of [["ready", 200], ["unavailable", 503], ["error", 503], ["ready", 200]]) {
    state = next;
    const res = await fetch(base + "/ready");
    assert.equal(res.status, status);
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.deepEqual(await res.json(), { status: status === 200 ? "ready" : "unavailable" });
  }
});

test("send-email trims valid addresses, skips invalid input, and reports queue outages", async (t) => {
  const addresses = [];
  let unavailable = false;
  const base = await startApi(t, {
    async enqueueEmail(address) {
      addresses.push(address);
      if (unavailable) throw new Error("Redis unavailable");
      return { id: "job-12" };
    },
  });
  const submit = (body) => fetch(base + "/send-email", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

  for (const body of [
    {}, { email: 123 }, { email: "bad address@example.org" },
    { email: "name<recipient@example.org>" },
    { email: "recipient@example.org,other" },
    { email: "group:recipient@example.org;" },
    { email: "recipient(comment)@example.org" },
    { email: "recipient\x00@example.org" },
    { email: "\r\nrecipient@example.org" },
    { email: "recipient@example.org\t" },
  ]) {
    const response = await submit(body);
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), {
      success: false, message: "A valid email address is required",
    });
  }
  assert.deepEqual(addresses, []);

  const accepted = await submit({ email: "  test@example.org  " });
  assert.equal(accepted.status, 200);
  assert.deepEqual(await accepted.json(), {
    success: true, message: "Job added to queue", jobId: "job-12",
  });
  assert.deepEqual(addresses, ["test@example.org"]);

  const plus = await submit({ email: "  first.last+tag@example.org " });
  assert.equal(plus.status, 200);
  assert.deepEqual(addresses, ["test@example.org", "first.last+tag@example.org"]);

  unavailable = true;
  const rejected = await submit({ email: "other@example.org" });
  assert.equal(rejected.status, 503);
  assert.deepEqual(await rejected.json(), {
    success: false, message: "Email service is temporarily unavailable",
  });
  assert.deepEqual(addresses, ["test@example.org", "first.last+tag@example.org", "other@example.org"]);
});


test("shutdown drains the HTTP server before closing the email queue once", async () => {
  const source = readFileSync(path.join(__dirname, "../src/server.ts"), "utf8");
  const compiled = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, esModuleInterop: true,
  } }).outputText;
  const app = express();
  const signals = new Map();
  const steps = [];
  let drained;
  app.listen = () => ({
    close(callback) {
      steps.push("server closing");
      drained = callback;
    },
  });
  vm.runInNewContext(compiled, {
    exports: {},
    process: { env: {}, on(signal, handler) { signals.set(signal, handler); } },
    console,
    require(name) {
      if (name === "./recipient") return require("./recipient-fixture.cjs");
      if (name === "express") return Object.assign(() => app, { json: express.json });
      if (name === "cors") return require("cors");
      if (name === "./queues/emailQueue") return {
        emailQueue: { async close() { steps.push("queue closing"); } },
      };
      throw new Error("Unexpected import: " + name);
    },
  });

  signals.get("SIGTERM")();
  signals.get("SIGINT")();
  assert.deepEqual(steps, ["server closing"]);
  await drained();
  assert.deepEqual(steps, ["server closing", "queue closing"]);
});

test("the email API still closes the queue after an HTTP shutdown error", async () => {
  const source = readFileSync(path.join(__dirname, "../src/server.ts"), "utf8");
  const compiled = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, esModuleInterop: true,
  } }).outputText;
  const app = express();
  const signals = new Map();
  const errors = [];
  const simulatedProcess = { env: {}, on(signal, handler) { signals.set(signal, handler); } };
  let closeQueueCalls = 0;
  let drained;
  app.listen = () => ({ close(callback) { drained = callback; } });
  vm.runInNewContext(compiled, {
    exports: {}, process: simulatedProcess,
    console: { error(...args) { errors.push(args); } },
    require(name) {
      if (name === "./recipient") return require("./recipient-fixture.cjs");
      if (name === "express") return Object.assign(() => app, { json: express.json });
      if (name === "cors") return require("cors");
      if (name === "./queues/emailQueue") return {
        emailQueue: { async close() {
          closeQueueCalls++;
          throw new Error("queue close failed");
        } },
      };
      throw new Error("Unexpected import: " + name);
    },
  });
  signals.get("SIGTERM")();
  await drained(new Error("HTTP close failed"));
  signals.get("SIGINT")();
  assert.equal(closeQueueCalls, 1);
  assert.equal(simulatedProcess.exitCode, 1);
  assert.deepEqual(errors.map(args => args[0]), [
    "Could not close email API server:", "Could not close email queue:",
  ]);
});

test("send-email only acknowledges a job once enqueueing completes", { timeout: 5000 }, async (t) => {
  let release;
  let started;
  const queued = new Promise(resolve => { release = resolve; });
  const entered = new Promise(resolve => { started = resolve; });
  t.after(() => release({ id: "cleanup" }));
  const base = await startApi(t, {
    async enqueueEmail(address) {
      started(address);
      return queued;
    },
  });
  const response = fetch(base + "/send-email", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: '{"email":"test@example.org"}',
    signal: t.signal,
  });
  assert.equal(await entered, "test@example.org");
  const { setTimeout: delay } = require("node:timers/promises");
  assert.equal(await Promise.race([response.then(() => "responded"), delay(50, "pending")]), "pending");
  release({ id: "redis-confirmed" });
  const accepted = await response;
  assert.equal(accepted.status, 200);
  assert.equal((await accepted.json()).jobId, "redis-confirmed");
});
