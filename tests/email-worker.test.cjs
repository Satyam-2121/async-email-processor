const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

test("the email worker handles Redis connection error events", () => {
  const complaints = [];
  let worker;
  class FakeWorker extends EventEmitter {
    constructor() {
      super();
      worker = this;
    }
  }
  const source = readFileSync(path.join(__dirname, "../src/workers/emailWorker.ts"), "utf8");
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, esModuleInterop: true },
  }).outputText;

  vm.runInNewContext(compiled, {
    exports: {},
    process: { env: { EMAIL_USER: "sender@example.com", EMAIL_PASS: "test-only" }, on() {} },
    console: { error(...args) { complaints.push(args); } },
    require(name) {
      if (name === "bullmq") return { Worker: FakeWorker };
      if (name === "nodemailer") return { createTransport: () => ({}) };
      if (name === "../redisConnection") return { redisConnection: {} };
      throw new Error(`Unexpected import: ${name}`);
    },
  });

  assert.doesNotThrow(() => worker.emit("error", new Error("Redis unavailable")));
  assert.deepEqual(complaints, [["Email worker error:", "Redis unavailable"]]);
});
