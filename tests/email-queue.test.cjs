const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const { once } = require("node:events");
const { readFileSync } = require("node:fs");
const { createServer } = require("node:net");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { test } = require("node:test");
const vm = require("node:vm");
const { Queue, Worker, QueueEvents, UnrecoverableError } = require("bullmq");
const ts = require("typescript");

async function freePort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function startRedis(port) {
  return spawn("redis-server", [
    "--bind", "127.0.0.1", "--port", String(port),
    "--save", "", "--appendonly", "no",
  ], { stdio: ["ignore", "pipe", "pipe"] });
}

async function waitForRedis(process) {
  await new Promise((resolve, reject) => {
    let output = "";
    process.once("error", reject);
    process.once("exit", (code) => reject(new Error(`Redis exited: ${code}`)));
    process.stdout.on("data", (chunk) => {
      output += chunk;
      if (output.includes("Ready to accept connections")) resolve();
    });
  });
}

async function stopRedis(process) {
  if (!process?.pid || process.exitCode !== null || process.signalCode !== null) return;
  const exited = once(process, "exit");
  process.kill("SIGTERM");
  await exited;
}

function loadModule(file, env, loadDependency) {
  const source = readFileSync(path.join(__dirname, "../src", file), "utf8");
  const output = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS },
  }).outputText;
  const exports = {};
  vm.runInNewContext(output, {
    exports,
    process: { env },
    console: { error() {} },
    require: loadDependency,
  });
  return exports;
}

function loadQueue(port) {
  const env = { REDIS_HOST: "127.0.0.1", REDIS_PORT: String(port) };
  const config = loadModule("redisConnection.ts", env, (name) => {
    assert.equal(name, "dotenv/config");
    return {};
  });
  assert.equal(config.redisConnection.port, port);
  return loadModule("queues/emailQueue.ts", env, (name) => {
    if (name === "../redisConnection") return config;
    assert.equal(name, "bullmq");
    return { Queue };
  });
}

test("the Redis port defaults locally and rejects invalid overrides", () => {
  const loadConfig = (port) => loadModule("redisConnection.ts", { REDIS_PORT: port }, (name) => {
    assert.equal(name, "dotenv/config");
    return {};
  }).redisConnection;
  assert.equal(loadConfig(undefined).port, 6379);
  assert.equal(loadConfig(" 6380 ").port, 6380);
  for (const port of ["not-a-port", "0", "1.5", "65536"]) {
    assert.throws(() => loadConfig(port), /REDIS_PORT must be an integer/);
  }
});

test("email producer rejects before Redis starts and during outages, then recovers", {
  timeout: 15000,
  skip: spawnSync("redis-server", ["--version"]).status !== 0
    ? "Install redis-server to run the queue integration test"
    : false,
}, async (t) => {
  const port = await freePort();
  let redis;
  let client;
  const { emailQueue: queue, enqueueEmail, isEmailQueueReady } = loadQueue(port);
  t.after(async () => {
    try {
      // QUIT cannot be sent during an outage because offline commands are disabled.
      if (!client || client.status === "ready") await queue.close();
    } finally {
      client?.disconnect();
      await stopRedis(redis);
    }
  });
  assert.equal(await isEmailQueueReady(), false);
  await assert.rejects(enqueueEmail("startup@example.com"), /queue is not ready/);
  assert.doesNotThrow(() => queue.emit("error", new Error("Redis unavailable")));
  redis = startRedis(port);
  await waitForRedis(redis);
  client = await queue.waitUntilReady();
  assert.equal(await isEmailQueueReady(), true);
  const job = await enqueueEmail("before@example.com");
  assert.ok(job.id);

  await Promise.all([
    once(queue, "ioredis:close", { signal: t.signal }),
    stopRedis(redis),
  ]);
  assert.equal(await isEmailQueueReady(), false);
  await assert.rejects(Promise.race([
    enqueueEmail("during@example.com"),
    delay(1500).then(() => { throw new Error("Email request remained pending"); }),
  ]), /enableOfflineQueue|Stream isn't writeable/);

  redis = startRedis(port);
  await waitForRedis(redis);
  while (client.status !== "ready") await delay(20, undefined, { signal: t.signal });
  assert.equal(await isEmailQueueReady(), true);
  const recovered = await enqueueEmail("after@example.com");
  assert.ok(recovered.id);
  const persisted = await queue.getJob(recovered.id);
  assert.ok(persisted);
  assert.equal(persisted.name, "send-email");
  assert.deepEqual(persisted.data, { email: "after@example.com" });
  assert.equal(persisted.opts.attempts, 3);
  assert.deepEqual(persisted.opts.backoff, { type: "exponential", delay: 1000 });
  assert.deepEqual(persisted.opts.removeOnComplete, { count: 1000 });
  assert.equal(await queue.getWaitingCount(), 1);
});

test("completed email history is pruned while failed jobs remain inspectable", {
  timeout: 30000,
  skip: spawnSync("redis-server", ["--version"]).status !== 0
    ? "Install redis-server to run the retention integration test" : false,
}, async (t) => {
  const port = await freePort();
  const redis = startRedis(port);
  let queue, worker, events;
  t.after(async () => {
    try {
      await worker?.close();
      await events?.close();
      await queue?.close();
    } finally {
      await stopRedis(redis);
    }
  });
  await waitForRedis(redis);
  const loaded = loadQueue(port);
  queue = loaded.emailQueue;
  const connection = { host: "127.0.0.1", port };
  events = new QueueEvents("emailQueue", { connection });
  // Fake delivery: no transport is created and no real email is sent.
  worker = new Worker("emailQueue", async job => {
    if (job.data.email === "failed@example.test") throw new Error("fake failure");
  }, { connection, concurrency: 16 });
  await Promise.all([queue.waitUntilReady(), events.waitUntilReady(), worker.waitUntilReady()]);
  const failed = await loaded.enqueueEmail("failed@example.test");
  await assert.rejects(failed.waitUntilFinished(events, 10000), /fake failure/);
  assert.equal((await queue.getJob(failed.id)).attemptsMade, 3);

  // All jobs go through the production producer with its retention policy.
  const oldest = await loaded.enqueueEmail("first@example.test");
  await oldest.waitUntilFinished(events, 5000);
  // Wait until completion times cannot tie with the oldest job.
  await delay(20);
  for (let batch = 0; batch < 20; batch++) {
    await Promise.all(Array.from({ length: 50 }, () => loaded.enqueueEmail("local@example.test")));
  }
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const counts = await queue.getJobCounts("waiting", "active", "completed");
    if (counts.waiting === 0 && counts.active === 0 && counts.completed === 1000) break;
    await delay(50, undefined, { signal: t.signal });
  }
  assert.equal(await queue.getWaitingCount(), 0);
  assert.equal(await queue.getActiveCount(), 0);
  assert.equal(await queue.getCompletedCount(), 1000);
  assert.equal(await queue.getJob(oldest.id), undefined);
  assert.equal(await failed.getState(), "failed");
  assert.ok(await queue.getJob(failed.id));
});

test("production email worker validates recipients and retries only transient SMTP errors on Redis", {
  timeout: 15000,
  skip: spawnSync("redis-server", ["--version"]).status !== 0
    ? "Install redis-server to run the worker integration test"
    : false,
}, async (t) => {
  const port = await freePort();
  const redis = startRedis(port);
  const connection = { host: "127.0.0.1", port };
  let queue, worker, events;
  const deliveries = [];
  const attempts = new Map();
  t.after(async () => {
    try {
      await worker?.close();
      await events?.close();
      await queue?.close();
    } finally {
      await stopRedis(redis);
    }
  });
  await waitForRedis(redis);
  const { emailQueue, enqueueEmail: loadProducer } = loadQueue(port);
  queue = emailQueue;
  events = new QueueEvents("emailQueue", { connection });
  class TrackedWorker extends Worker {
    constructor(...args) {
      super(...args);
      worker = this;
    }
  }
  const source = readFileSync(path.join(__dirname, "../src/workers/emailWorker.ts"), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, esModuleInterop: true },
  });
  vm.runInNewContext(outputText, {
    exports: {}, Error, process: { env: { EMAIL_USER: "sender@example.test", EMAIL_PASS: "test-only" }, on() {} },
    console: { log() {}, error() {} },
    require(name) {
      if (name === "bullmq") return { Worker: TrackedWorker, UnrecoverableError };
      if (name === "nodemailer") return { createTransport() {
        return { async sendMail(message) {
          const count = (attempts.get(message.to) ?? 0) + 1;
          attempts.set(message.to, count);
          if (message.to === "temporary@example.test" && count === 1) {
            throw Object.assign(new Error("Try later"), { responseCode: 421 });
          }
          if (message.to === "permanent@example.test") {
            throw Object.assign(new Error("Mailbox unavailable"), { responseCode: 550 });
          }
          deliveries.push(message);
        }, close() {} };
      } };
      if (name === "../redisConnection") return { redisConnection: connection };
      if (name === "../recipient") return require("./recipient-fixture.cjs");
      throw new Error("Unexpected import " + name);
    },
  });
  await Promise.all([queue.waitUntilReady(), events.waitUntilReady(), worker.waitUntilReady()]);
  const bad = await queue.add("send-email", { email: "first@example.test,second@example.test" }, { attempts: 3 });
  await assert.rejects(bad.waitUntilFinished(events, 5000), /Invalid email job recipient/);
  const failed = await queue.getJob(bad.id);
  assert.equal(failed.attemptsMade, 1);
  assert.equal(await failed.getState(), "failed");
  assert.deepEqual(deliveries, []);
  const good = await queue.add("send-email", { email: "valid@example.test" });
  await good.waitUntilFinished(events, 5000);
  assert.equal(await good.getState(), "completed");
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].to, "valid@example.test");

  const temporary = await loadProducer("temporary@example.test");
  await temporary.waitUntilFinished(events, 5000);
  assert.equal((await queue.getJob(temporary.id)).attemptsMade, 2);
  assert.equal(attempts.get("temporary@example.test"), 2);
  assert.equal(await temporary.getState(), "completed");

  const permanent = await loadProducer("permanent@example.test");
  await assert.rejects(permanent.waitUntilFinished(events, 5000), /Mailbox unavailable/);
  assert.equal((await queue.getJob(permanent.id)).attemptsMade, 1);
  assert.equal(attempts.get("permanent@example.test"), 1);
  assert.equal(await permanent.getState(), "failed");
  assert.deepEqual(deliveries.map(message => message.to), ["valid@example.test", "temporary@example.test"]);
});
