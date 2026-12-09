import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";

import { shipAsync } from "../src/ship.mjs";

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
    timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

test("shipAsync hands the record to a detached poster", async () => {
  let resolveRequest;
  const request = new Promise((resolve) => {
    resolveRequest = resolve;
  });

  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      resolveRequest({ method: req.method, headers: req.headers, body });
      res.writeHead(202, { "content-type": "application/json" }).end("{}");
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  try {
    shipAsync({
      url: `http://127.0.0.1:${port}/api/telemetry`,
      key: "ship-key",
      record: { hello: "ship" },
    });

    const received = await withTimeout(request, 5000);
    assert.equal(received.method, "POST");
    assert.equal(received.headers["x-api-key"], "ship-key");
    assert.deepEqual(JSON.parse(received.body), { hello: "ship" });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
