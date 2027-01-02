const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const { UnrecoverableError } = require("bullmq");

function loadWorker(sendMail = async () => {}, hooks = {}) {
  const signals = new Map();
  const env = { env: { EMAIL_USER: "sender@example.com", EMAIL_PASS: "test-only", ...hooks.env }, on(signal, fn) { signals.set(signal, fn); } };
  const complaints = [], logs = [];
  let worker, processJob;
  class FakeWorker extends EventEmitter {
    constructor(queue, processor) {
      super();
      assert.equal(queue, "emailQueue");
      processJob = processor;
      worker = this;
    }
    async close() { return hooks.closeWorker?.(); }
  }
  const source = readFileSync(path.join(__dirname, "../src/workers/emailWorker.ts"), "utf8");
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, esModuleInterop: true },
  }).outputText;

  vm.runInNewContext(compiled, {
    exports: {},
    Error,
    process: env,
    console: { log(...args) { logs.push(args); }, error(...args) { complaints.push(args); } },
    require(name) {
      if (name === "bullmq") return { Worker: FakeWorker, UnrecoverableError };
      if (name === "nodemailer") return { createTransport: (options) => { hooks.createTransport?.(options); return { sendMail, close: () => hooks.closeTransport?.() }; } };
      if (name === "../recipient") return require("./recipient-fixture.cjs");
      if (name === "../redisConnection") return { redisConnection: {} };
      throw new Error(`Unexpected import: ${name}`);
    },
  });

  return { worker, processJob, complaints, signals, env, logs };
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


test("email worker shutdown waits for active jobs and closes SMTP only once", async () => {
  const steps = [];
  let finish;
  const { signals } = loadWorker(undefined, {
    closeWorker() {
      steps.push("draining worker");
      return new Promise(resolve => { finish = resolve; });
    },
    closeTransport() { steps.push("closed transport"); },
  });
  const stopping = signals.get("SIGTERM")();
  await signals.get("SIGINT")();
  assert.deepEqual(steps, ["draining worker"]);
  finish();
  await stopping;
  assert.deepEqual(steps, ["draining worker", "closed transport"]);
});

test("email worker closes SMTP and signals failure if draining fails", async () => {
  let closed = false;
  const { signals, env, complaints } = loadWorker(undefined, {
    closeWorker() { throw new Error("Redis disconnected"); },
    closeTransport() { closed = true; },
  });
  await signals.get("SIGTERM")();
  assert.equal(closed, true);
  assert.equal(env.exitCode, 1);
  assert.equal(complaints[0][0], "Could not close email worker:");
});

test("the worker validates credentials before creating an SMTP transport", () => {
  let created = 0;
  const createTransport = () => { created++; };
  for (const env of [
    { EMAIL_USER: "   " },
    { EMAIL_PASS: "   " },
    { EMAIL_PASS: undefined },
  ]) {
    assert.throws(() => loadWorker(undefined, { env, createTransport }), /Set EMAIL_USER and EMAIL_PASS/);
  }
  assert.equal(created, 0);
  loadWorker(undefined, { env: { EMAIL_USER: " sender@example.com " }, createTransport(options) {
    assert.equal(options.auth.user, "sender@example.com");
    assert.equal(options.connectionTimeout, 10000);
    assert.equal(options.greetingTimeout, 10000);
    assert.equal(options.socketTimeout, 60000);
    created++;
  } });
  assert.equal(created, 1);
});

test("email worker reports transport close failures without rejecting shutdown", async () => {
  let closeCalls = 0;
  const { signals, env, complaints } = loadWorker(undefined, {
    closeTransport() { closeCalls++; throw new Error("transport close failed"); },
  });
  await signals.get("SIGTERM")();
  await signals.get("SIGINT")();
  assert.equal(closeCalls, 1);
  assert.equal(env.exitCode, 1);
  assert.equal(complaints[0][0], "Could not close email transport:");
});

test("malformed persisted recipients fail before SMTP and a valid job still works", async () => {
  const deliveries = [];
  const { processJob } = loadWorker(async message => { deliveries.push(message); });
  for (const data of [null, {}, { email: 123 }, { email: "name<recipient@example.test>" },
    { email: "recipient@example.test,other" }, { email: "recipient\u0000@example.test" }, { email: "recipient@example.test\r\n" }, { email: "\trecipient@example.test" }]) {
    await assert.rejects(() => processJob({ id: "invalid", data }),
      error => error instanceof UnrecoverableError && error.message === "Invalid email job recipient");
  }
  assert.deepEqual(deliveries, []);
  await processJob({ id: "valid", data: { email: "  test+tag@example.test  " } });
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].to, "test+tag@example.test");
});

test("worker reports SMTP acceptance without claiming inbox delivery", async () => {
  const { processJob, logs } = loadWorker();
  await processJob({ id: "fixture", data: { email: "test@example.test" } });
  assert.ok(logs.some(entry => entry.join(" ").includes("fixture accepted by SMTP (inbox delivery unconfirmed)")));
  assert.ok(!logs.some(entry => /Email sent!/.test(entry.join(" "))));
});
