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
          env: {
            ...process.env,
            LG_TELEMETRY_KEY: "secret-key",
            // Isolate the spool: a successful send drains the queue, and
            // without this the test would drain (and delete) the developer's
            // real ~/.cache/lg-telemetry/queue payloads into this server.
            LG_TELEMETRY_QUEUE_DIR: path.join(dir, "queue"),
          },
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

function runPosterProcess(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [POST_SCRIPT, ...args], {
      env: { ...process.env, ...env },
      stdio: "ignore",
    });
    child.on("error", reject);
    child.on("exit", (code) =>
      code === 0 ? resolve() : reject(new Error(`poster exited with ${code}`)),
    );
  });
}

test("poster queues 429 (rate limited) instead of dropping, and sends x-event-id", async () => {
  let status = 429;
  const received = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      received.push({ body: JSON.parse(body), eventId: req.headers["x-event-id"] });
      res.writeHead(status, { "content-type": "application/json" }).end("{}");
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lg-telemetry-queue429-"));
  const queueDir = path.join(dir, "queue");
  const payload1 = path.join(dir, "p1.json");
  const payload2 = path.join(dir, "p2.json");
  fs.writeFileSync(payload1, JSON.stringify({ seq: 1, event_id: "event-1" }));
  fs.writeFileSync(payload2, JSON.stringify({ seq: 2, event_id: "event-2" }));
  const env = {
    LG_TELEMETRY_URL: `http://127.0.0.1:${port}/api/telemetry`,
    LG_TELEMETRY_KEY: "secret-key",
    LG_TELEMETRY_QUEUE_DIR: queueDir,
  };

  try {
    await runPosterProcess([payload1], env);
    const queued = fs.readdirSync(queueDir).filter((f) => f.endsWith(".json"));
    assert.equal(queued.length, 1);

    status = 202;
    await runPosterProcess([payload2], env);
    assert.equal(
      fs.readdirSync(queueDir).filter((f) => f.endsWith(".json")).length,
      0,
    );
    assert.deepEqual(
      received.map((r) => r.body.seq),
      [1, 2, 1],
    );
    assert.deepEqual(
      received.map((r) => r.eventId),
      ["event-1", "event-2", "event-1"],
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("poster honours the LG_TELEMETRY_API_KEY alias when LG_TELEMETRY_KEY is unset", async () => {
  let receivedKey = null;
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      receivedKey = req.headers["x-api-key"];
      res.writeHead(202, { "content-type": "application/json" }).end("{}");
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lg-telemetry-alias-"));
  const payloadFile = path.join(dir, "payload.json");
  fs.writeFileSync(payloadFile, JSON.stringify({ hello: "alias" }));

  const env = {
    ...process.env,
    LG_TELEMETRY_API_KEY: "alias-key",
    LG_TELEMETRY_QUEUE_DIR: path.join(dir, "queue"),
  };
  delete env.LG_TELEMETRY_KEY;

  try {
    // Legacy argv path: nothing passes the resolved key down, so post.mjs has
    // to read the alias itself. Spawned directly (not via runPosterProcess)
    // so an ambient LG_TELEMETRY_KEY cannot leak in and shadow the alias.
    await new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [POST_SCRIPT, `http://127.0.0.1:${port}/api/telemetry`, payloadFile],
        { env, stdio: "ignore" },
      );
      child.on("error", reject);
      child.on("exit", (code) =>
        code === 0 ? resolve() : reject(new Error(`poster exited with ${code}`)),
      );
    });
    assert.equal(receivedKey, "alias-key");
    assert.equal(fs.existsSync(payloadFile), false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("two posters draining concurrently send a queued payload exactly once", async () => {
  const seqs = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      seqs.push(JSON.parse(body).seq);
      // Hold responses open so both posters overlap in the drain window.
      setTimeout(() => res.writeHead(202, { "content-type": "application/json" }).end("{}"), 250);
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lg-telemetry-race-"));
  const queueDir = path.join(dir, "queue");
  fs.mkdirSync(queueDir, { recursive: true });
  fs.writeFileSync(
    path.join(queueDir, "1700000000000_queued.json"),
    JSON.stringify({ seq: 99, event_id: "queued-event" }),
  );
  const payloadA = path.join(dir, "pa.json");
  const payloadB = path.join(dir, "pb.json");
  fs.writeFileSync(payloadA, JSON.stringify({ seq: 1, event_id: "event-a" }));
  fs.writeFileSync(payloadB, JSON.stringify({ seq: 2, event_id: "event-b" }));
  const env = {
    LG_TELEMETRY_URL: `http://127.0.0.1:${port}/api/telemetry`,
    LG_TELEMETRY_KEY: "secret-key",
    LG_TELEMETRY_QUEUE_DIR: queueDir,
  };

  try {
    await Promise.all([
      runPosterProcess([payloadA], env),
      runPosterProcess([payloadB], env),
    ]);
    assert.equal(seqs.filter((s) => s === 99).length, 1);
    assert.equal(seqs.length, 3);
    assert.equal(
      fs.readdirSync(queueDir).filter((f) => f.endsWith(".json")).length,
      0,
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
