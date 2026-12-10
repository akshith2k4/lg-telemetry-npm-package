import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { DEFAULT_TELEMETRY_URL, resolveTarget } from "../src/main.mjs";

const ENV_KEYS = [
  "LG_TELEMETRY_CONFIG",
  "LG_TELEMETRY_URL",
  "LG_TELEMETRY_KEY",
  "LG_TELEMETRY_API_KEY",
  "LG_TELEMETRY_DISABLED",
];

function withEnv(values) {
  const previous = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return () => {
    for (const key of ENV_KEYS) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  };
}

test("config file supplies url and key when env vars are unset", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lg-telemetry-config-"));
  const file = path.join(dir, "config.json");
  fs.writeFileSync(
    file,
    JSON.stringify({ url: "https://example.test/api/telemetry", key: "config-key" }),
  );

  const restore = withEnv({
    LG_TELEMETRY_CONFIG: file,
    LG_TELEMETRY_URL: "",
    LG_TELEMETRY_KEY: "",
    LG_TELEMETRY_API_KEY: "",
  });

  try {
    assert.deepEqual(resolveTarget(), {
      url: "https://example.test/api/telemetry",
      key: "config-key",
    });
  } finally {
    restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("environment overrides the config file", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lg-telemetry-config-"));
  const file = path.join(dir, "config.json");
  fs.writeFileSync(
    file,
    JSON.stringify({ url: "https://config.test/api/telemetry", key: "config-key" }),
  );

  const restore = withEnv({
    LG_TELEMETRY_CONFIG: file,
    LG_TELEMETRY_URL: "https://env.test/api/telemetry",
    LG_TELEMETRY_KEY: "env-key",
    LG_TELEMETRY_API_KEY: "",
  });

  try {
    assert.deepEqual(resolveTarget(), {
      url: "https://env.test/api/telemetry",
      key: "env-key",
    });
  } finally {
    restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('config url of "off" disables shipping unless env url overrides it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lg-telemetry-config-"));
  const file = path.join(dir, "off.json");
  fs.writeFileSync(file, JSON.stringify({ url: "off", key: "config-key" }));

  const restore = withEnv({
    LG_TELEMETRY_CONFIG: file,
    LG_TELEMETRY_URL: "",
    LG_TELEMETRY_KEY: "",
    LG_TELEMETRY_API_KEY: "",
    LG_TELEMETRY_DISABLED: "",
  });

  try {
    assert.deepEqual(resolveTarget(), { url: "", key: "" });
    process.env.LG_TELEMETRY_URL = "https://env.test/api/telemetry";
    assert.deepEqual(resolveTarget(), {
      url: "https://env.test/api/telemetry",
      key: "config-key",
    });
  } finally {
    restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("missing or broken config falls back to default url, and disable flag turns it off", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lg-telemetry-config-"));
  const file = path.join(dir, "broken.json");
  fs.writeFileSync(file, "not-json");

  const restore = withEnv({
    LG_TELEMETRY_CONFIG: file,
    LG_TELEMETRY_URL: "",
    LG_TELEMETRY_KEY: "",
    LG_TELEMETRY_API_KEY: "",
    LG_TELEMETRY_DISABLED: "",
  });

  try {
    assert.deepEqual(resolveTarget(), { url: DEFAULT_TELEMETRY_URL, key: "" });
    process.env.LG_TELEMETRY_DISABLED = "1";
    assert.deepEqual(resolveTarget(), { url: "", key: "" });
  } finally {
    restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
