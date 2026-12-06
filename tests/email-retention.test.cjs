const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

test("email jobs cap completed history without discarding failed jobs", async () => {
  const source = readFileSync(path.join(__dirname, "../src/queues/emailQueue.ts"), "utf8");
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS },
  }).outputText;
  let options;
  class FakeQueue {
    on() {}
    waitUntilReady() { return Promise.resolve(); }
    async add(_name, _data, jobOptions) {
      options = jobOptions;
      return { id: "fake-job" };
    }
  }
  const exports = {};
  vm.runInNewContext(compiled, {
    exports,
    require(name) {
      if (name === "bullmq") return { Queue: FakeQueue };
      if (name === "../redisConnection") return { redisConnection: {} };
      throw new Error(`Unexpected import: ${name}`);
    },
  });

  await Promise.resolve();
  assert.equal((await exports.enqueueEmail("test@example.com")).id, "fake-job");
  assert.equal(options.removeOnComplete.count, 1000);
  assert.equal(options.removeOnFail, undefined);
  assert.equal(options.attempts, 3);
});
