const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const { UnrecoverableError } = require("bullmq");

function loadWorker(sendMail = async () => {}) {
  const complaints = [];
  let worker, processJob;
  class FakeWorker extends EventEmitter {
    constructor(queue, processor) {
      super();
      assert.equal(queue, "emailQueue");
      processJob = processor;
      worker = this;
    }
  }
  const source = readFileSync(path.join(__dirname, "../src/workers/emailWorker.ts"), "utf8");
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, esModuleInterop: true },
  }).outputText;

  vm.runInNewContext(compiled, {
    exports: {},
    Error,
    process: { env: { EMAIL_USER: "sender@example.com", EMAIL_PASS: "test-only" }, on() {} },
    console: { log() {}, error(...args) { complaints.push(args); } },
    require(name) {
      if (name === "bullmq") return { Worker: FakeWorker, UnrecoverableError };
      if (name === "nodemailer") return { createTransport: () => ({ sendMail }) };
      if (name === "../redisConnection") return { redisConnection: {} };
      throw new Error(`Unexpected import: ${name}`);
    },
  });

  return { worker, processJob, complaints };
}

test("the email worker handles Redis connection error events", () => {
  const { worker, complaints } = loadWorker();
  assert.doesNotThrow(() => worker.emit("error", new Error("Redis unavailable")));
  assert.deepEqual(complaints, [["Email worker error:", "Redis unavailable"]]);
});

test("the email worker retries temporary SMTP errors but not persistent ones", async () => {
  const deliveries = [];
  let failure;
  const { processJob } = loadWorker(async message => {
    if (failure) throw failure;
    deliveries.push(message);
  });
  const job = { id: "local-test", data: { email: "recipient@example.test" } };
  await processJob(job);
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].to, job.data.email);

  const temporary = Object.assign(new Error("Try again later"), { responseCode: 421 });
  failure = temporary;
  await assert.rejects(() => processJob(job), error => error === temporary);

  failure = Object.assign(new Error("Mailbox unavailable"), { responseCode: 550 });
  await assert.rejects(() => processJob(job), error =>
    error instanceof UnrecoverableError && error.message === "Mailbox unavailable");
});
