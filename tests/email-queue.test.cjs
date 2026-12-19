const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const { once } = require("node:events");
const { readFileSync } = require("node:fs");
const { createServer } = require("node:net");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { test } = require("node:test");
const vm = require("node:vm");
const { Queue } = require("bullmq");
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
