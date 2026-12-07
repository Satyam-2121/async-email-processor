const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { createServer } = require("node:http");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const express = require("express");
const ts = require("typescript");

test("the email API returns JSON for unsupported request encodings", async (t) => {
  const source = readFileSync(path.join(__dirname, "../src/server.ts"), "utf8");
  const compiled = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, esModuleInterop: true,
  } }).outputText;
  const app = express();
  app.listen = () => {};
  const fakeExpress = Object.assign(() => app, { json: express.json });
  let queued = 0;
  vm.runInNewContext(compiled, {
    exports: {}, process: { env: {}, on() {} }, console,
    require(name) {
      if (name === "express") return fakeExpress;
      if (name === "cors") return require("cors");
      if (name === "./queues/emailQueue") {
        return { async enqueueEmail() { queued++; return { id: "1" }; } };
      }
      throw new Error("Unexpected import: " + name);
    },
  });
  const server = createServer(app);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const endpoint = "http://127.0.0.1:" + server.address().port + "/send-email";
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
