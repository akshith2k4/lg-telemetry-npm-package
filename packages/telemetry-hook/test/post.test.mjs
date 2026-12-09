import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const POST_SCRIPT = fileURLToPath(new URL("../src/post.mjs", import.meta.url));

test("poster sends the payload and key, then deletes the temp file", async () => {
  const received = {};
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      received.method = req.method;
      received.headers = req.headers;
      received.body = body;
      res.writeHead(202, { "content-type": "application/json" }).end("{}");
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lg-telemetry-post-"));
  const payloadFile = path.join(dir, "payload.json");
  fs.writeFileSync(payloadFile, JSON.stringify({ hello: "world" }));

  try {
    await new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [
          POST_SCRIPT,
          `http://127.0.0.1:${port}/api/telemetry`,
          payloadFile,
        ],
        {
          env: { ...process.env, LG_TELEMETRY_KEY: "secret-key" },
          stdio: "ignore",
        },
      );
      child.on("error", reject);
      child.on("exit", (code) => {
        if (code === 0) resolve();
        else reject(new Error(`poster exited with ${code}`));
      });
    });

    assert.equal(received.method, "POST");
    assert.equal(received.headers["x-api-key"], "secret-key");
    assert.equal(received.headers["content-type"], "application/json");
    assert.deepEqual(JSON.parse(received.body), { hello: "world" });
    assert.equal(fs.existsSync(payloadFile), false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("poster queues 5xx failures and drains them on next success via env URL", async () => {
  let failNext = true;
  const bodies = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      if (failNext) {
        res.writeHead(503).end("unavailable");
        return;
      }
      bodies.push(JSON.parse(body));
      res.writeHead(202, { "content-type": "application/json" }).end("{}");
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lg-telemetry-queue-"));
  const queueDir = path.join(dir, "queue");
  const payload1 = path.join(dir, "p1.json");
  const payload2 = path.join(dir, "p2.json");
  fs.writeFileSync(payload1, JSON.stringify({ seq: 1 }));
  fs.writeFileSync(payload2, JSON.stringify({ seq: 2 }));

  const runPoster = (file) =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [POST_SCRIPT, file], {
        env: {
          ...process.env,
          LG_TELEMETRY_URL: `http://127.0.0.1:${port}/api/telemetry`,
          LG_TELEMETRY_KEY: "secret-key",
          LG_TELEMETRY_QUEUE_DIR: queueDir,
        },
        stdio: "ignore",
      });
      child.on("error", reject);
      child.on("exit", (code) => {
        if (code === 0) resolve();
        else reject(new Error(`poster exited with ${code}`));
      });
    });

  try {
    await runPoster(payload1);
    assert.equal(fs.existsSync(payload1), false);
    const queuedAfterFail = fs.readdirSync(queueDir).filter((f) => f.endsWith(".json"));
    assert.equal(queuedAfterFail.length, 1);
    assert.equal(fs.existsSync(path.join(queueDir, "errors.log")), true);

    failNext = false;
    await runPoster(payload2);
    const queuedAfterDrain = fs.readdirSync(queueDir).filter((f) => f.endsWith(".json"));
    assert.equal(queuedAfterDrain.length, 0);
    assert.deepEqual(bodies, [{ seq: 2 }, { seq: 1 }]);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
