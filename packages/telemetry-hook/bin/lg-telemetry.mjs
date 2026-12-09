#!/usr/bin/env node
import { runCli } from "../src/cli.mjs";

// A telemetry hook must never break the host session. Any unexpected failure
// still prints the empty hook response the harness expects.
runCli().catch(() => {
  process.stdout.write("{}\n");
  process.exitCode = 0;
});
