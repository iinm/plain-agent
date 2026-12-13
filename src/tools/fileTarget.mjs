/**
 * @import { FileAccess, FileTargetPath } from "../fileAccess.mjs"
 */

import path from "node:path";

/**
 * Create a resolver from a tool input to its file target. The same input
 * object shares one resolution across approval, preview and execution.
 * @param {Pick<FileAccess, "resolvePath">} fileAccess
 * @param {(input: Record<string, unknown>) => unknown} getPath
 * @param {{ within?: string }} [options]
 * @returns {(input: Record<string, unknown>) => Promise<FileTargetPath>}
 */
export function createFileTargetResolver(fileAccess, getPath, { within } = {}) {
  /** @type {WeakMap<Record<string, unknown>, Promise<FileTargetPath>>} */
  const resolutions = new WeakMap();

  return (input) => {
    const planned = resolutions.get(input);
    if (planned) return planned;

    const target = resolve(input);
    resolutions.set(input, target);
    return target;
  };

  /** @param {Record<string, unknown>} input */
  async function resolve(input) {
    const inputPath = getPath(input);
    if (
      typeof inputPath !== "string" ||
      !inputPath ||
      inputPath.includes("\0")
    ) {
      throw new Error("Expected a non-empty file path without null bytes");
    }

    const resolved = await fileAccess.resolvePath(inputPath);
    if (within) {
      const directory = path.resolve(resolved.workingDir, within);
      if (
        !isWithin(directory, path.resolve(resolved.workingDir, inputPath)) ||
        !isWithin(directory, resolved.realPath)
      ) {
        throw new Error(`Access denied: path must be within ${within}`);
      }
    }
    return { ...resolved, inputPath };
  }
}

/** @param {string} directory @param {string} filePath */
function isWithin(directory, filePath) {
  const relative = path.relative(directory, filePath);
  return (
    relative !== "" &&
    !path.isAbsolute(relative) &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`)
  );
}
