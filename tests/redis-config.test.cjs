const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const source = readFileSync(path.join(__dirname, "../src/redisConnection.ts"), "utf8");
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS },
});

function loadPort(REDIS_PORT) {
  const exports = {};
  vm.runInNewContext(outputText, {
    exports, process: { env: { REDIS_PORT } },
    require(id) {
      assert.equal(id, "dotenv/config");
      return {};
    },
  });
  return exports.redisConnection.port;
}

test("email Redis ports default locally and accept decimal values within range", () => {
  for (const [value, expected] of [[undefined, 6379], [" ", 6379], [" 6380 ", 6380], ["1", 1], ["65535", 65535]]) {
    assert.equal(loadPort(value), expected);
  }
});
test("email Redis ports reject non-decimal notation and out-of-range values", () => {
  for (const value of ["0x18eb", "6e3", "+6379", "6379.0", "0", "65536", "-1", "Infinity"]) {
    assert.throws(() => loadPort(value), /REDIS_PORT must be an integer/, value);
  }
});
