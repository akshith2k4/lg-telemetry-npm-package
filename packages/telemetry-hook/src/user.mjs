import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";

function readGitUser(cwd) {
  let gitName = "";
  let gitEmail = "";
  try {
    const options = {
      encoding: "utf8",
      timeout: 1000,
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    };
    if (cwd && fs.existsSync(cwd)) options.cwd = cwd;
    const output = execFileSync(
      "git",
      ["config", "--get-regexp", "^user\\.(name|email)$"],
      options,
    );
    for (const line of output.split(/\r?\n/)) {
      if (line.startsWith("user.name ")) {
        gitName = line.slice("user.name ".length).trim();
      } else if (line.startsWith("user.email ")) {
        gitEmail = line.slice("user.email ".length).trim();
      }
    }
  } catch {
    // Missing git or unset keys; fall back to OS user.
  }
  return { gitName, gitEmail };
}

function osUser() {
  try {
    return os.userInfo().username || "";
  } catch {
    return "";
  }
}

/** Resolve developer identity from env override, git config, or OS user. */
export function getUserInfo(cwd) {
  const envName = (process.env.LG_USER_NAME ?? "").trim();
  const { gitName, gitEmail } = readGitUser(cwd);
  const fallback = osUser();
  return {
    user: envName || gitName || fallback,
    userEmail: gitEmail,
    osUser: fallback,
  };
}
