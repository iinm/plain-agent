import fs from "node:fs";
import path from "node:path";
import { noThrowSync } from "./utils/noThrow.mjs";

/**
 * Resolve an absolute host path, including names that do not exist yet.
 * @param {string} absPath
 * @returns {string | undefined}
 */
export function resolveHostRealPath(absPath) {
  let currentPath = absPath;
  const missingPathParts = [];

  while (true) {
    const realPathResult = noThrowSync(() => fs.realpathSync(currentPath));
    if (!(realPathResult instanceof Error)) {
      return path.resolve(realPathResult, ...missingPathParts);
    }

    if (
      /** @type {NodeJS.ErrnoException} */ (realPathResult).code !== "ENOENT"
    ) {
      return undefined;
    }

    const stats = noThrowSync(() => fs.lstatSync(currentPath));
    if (!(stats instanceof Error)) {
      return undefined;
    }
    if (/** @type {NodeJS.ErrnoException} */ (stats).code !== "ENOENT") {
      return undefined;
    }

    const parentPath = path.dirname(currentPath);
    if (parentPath === currentPath) {
      return undefined;
    }

    missingPathParts.unshift(path.basename(currentPath));
    currentPath = parentPath;
  }
}
