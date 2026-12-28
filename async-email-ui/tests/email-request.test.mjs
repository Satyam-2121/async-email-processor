import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import test from "node:test";
import { requestEmail } from "../app/email-request.mjs";

async function serverFor(t, handler) {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  });
  return `http://127.0.0.1:${server.address().port}`;
}

test("one submission sends the expected JSON and returns queue acknowledgement", async t => {
  let calls = 0;
  const base = await serverFor(t, async (req, res) => {
    calls++;
    assert.equal(req.method, "POST");
    assert.equal(req.url, "/send-email");
    let body = "";
    for await (const chunk of req) body += chunk;
    assert.deepEqual(JSON.parse(body), { email: "test@example.invalid" });
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ success: true, jobId: "fixture" }));
  });
  const { res, data } = await requestEmail(base, "test@example.invalid", 2000);
  assert.equal(res.status, 200);
  assert.deepEqual(data, { success: true, jobId: "fixture" });
  assert.equal(calls, 1);
});

for (const stall of ["headers", "body"]) {
  test(`submission times out if response stalls at ${stall}, without retrying`, { timeout: 5000 }, async t => {
    let calls = 0;
    const base = await serverFor(t, (req, res) => {
      calls++;
      req.resume();
      if (stall === "body") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.write('{"success":');
      }
    });
    await assert.rejects(requestEmail(base, "test@example.invalid", 1000),
      error => error.name === "TimeoutError" || error.name === "AbortError");
    assert.equal(calls, 1);
  });
}
