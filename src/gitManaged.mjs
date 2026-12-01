import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { noThrowSync } from "./utils/noThrow.mjs";

export const GIT_CHECK_IGNORE_ARGS = ["check-ignore", "--no-index", "-q", "--"];
const GIT_CHECK_IGNORE_TIMEOUT_MS = 5_000;

/**
 * Git returns 1 for a path inside a worktree that is not ignored.
 * @param {number | string | null} status
 */
export function isGitManagedExitStatus(status) {
  return String(status) === "1";
}

/**
 * Check whether a resolved host path is inside a Git worktree and not ignored.
 * @param {string} absPath
 */
export function isGitManaged(absPath) {
  const directory = findExistingDirectory(absPath);
  const { error, status } = spawnSync(
    "git",
    ["-C", directory, ...GIT_CHECK_IGNORE_ARGS, absPath],
    {
      stdio: "ignore",
      timeout: GIT_CHECK_IGNORE_TIMEOUT_MS,
      killSignal: "SIGKILL",
    },
  );
  return error === undefined && isGitManagedExitStatus(status);
}

/** @param {string} absPath */
function findExistingDirectory(absPath) {
  const stats = noThrowSync(() => fs.statSync(absPath));
  if (!(stats instanceof Error)) {
    return stats.isDirectory() ? absPath : path.dirname(absPath);
  }
  let directory = absPath;
  while (!fs.existsSync(directory)) {
    const parent = path.dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  return directory;
}
