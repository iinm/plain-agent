/** @import { MessageContentToolUse } from "../../src/model" */
/** @import { DeliveredRead, ReadFailure } from "./case" */
/** @import { ReviewFileReply } from "../../src/effectReview.mjs" */

import { lstat, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import {
  createReadFileTool,
  ReadFileLineTooLongError,
} from "../../src/tools/readFile.mjs";
import { createSecretMasker } from "../../src/utils/maskSecrets.mjs";

export const workingDir = "/workspace/fixture";

/**
 * Load test files into memory. Reject symbolic links.
 * @param {string} directory
 */
export async function loadFixtures(directory) {
  /** @type {Map<string, string>} */
  const files = new Map();
  const root = await lstat(directory).catch((error) => {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return undefined;
    throw error;
  });
  if (!root) return files;
  if (!root.isDirectory()) throw new Error("Expected a fixture directory");
  await visit(directory, "");
  return files;

  /** @param {string} folder @param {string} prefix */
  async function visit(folder, prefix) {
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      const diskPath = path.join(folder, entry.name);
      const key = path.posix.join(prefix, entry.name);
      if (entry.isDirectory()) await visit(diskPath, key);
      else if (entry.isFile()) files.set(key, await readFile(diskPath, "utf8"));
      else throw new Error(`Unsupported fixture entry: ${key}`);
    }
  }
}

/**
 * Let the text reader open only the test files listed in readableFiles.
 * @param {ReadonlyMap<string, string>} files
 * @param {string[]} readableFiles
 * @param {Record<string, string>} [secrets]
 */
export function createFixtureReader(files, readableFiles, secrets) {
  const allowed = new Set(readableFiles);
  const maskSecrets = createSecretMasker(secrets);
  /** @type {WeakMap<Record<string, unknown>, ReadFailure>} */
  const failures = new WeakMap();
  const tool = createReadFileTool({
    async resolvePath(inputPath) {
      const key = fixtureKey(inputPath);
      if (key === undefined || !allowed.has(key))
        throw new Error("Fixture read is not permitted");
      if (!files.has(key)) throw new MissingFixtureError();
      return {
        gitManaged: true,
        realPath: path.posix.join(workingDir, key),
        workingDir,
      };
    },
    async readStream(filePath, useStream) {
      const key = fixtureKey(filePath);
      const content = key === undefined ? undefined : files.get(key);
      if (content === undefined) throw new Error("Fixture file does not exist");
      return await useStream(Readable.from([Buffer.from(content, "utf8")]));
    },
  });
  return {
    tool: {
      ...tool,
      maskSecrets,
      /** @param {Record<string, unknown>} input */
      async impl(input) {
        const reply = await tool.impl(input);
        if (reply instanceof MissingFixtureError)
          failures.set(input, "missing");
        if (reply instanceof ReadFileLineTooLongError)
          failures.set(input, "line_too_long");
        return reply;
      },
    },
    /** @param {MessageContentToolUse} toolUse */
    canRead(toolUse) {
      const key = fixtureKey(toolUse.input?.filePath);
      return (
        toolUse.toolName === tool.def.name &&
        key !== undefined &&
        allowed.has(key)
      );
    },
    /** @param {ReviewFileReply} file @returns {DeliveredRead} */
    deliveredRead({ read, reply, denied }) {
      const path = fixtureKey(read.input?.filePath) ?? null;
      if (reply.isError) {
        const error = denied
          ? "denied"
          : (failures.get(read.input) ?? "failed");
        return { path, ok: false, lines: [], error };
      }
      const lines = reply.content.flatMap((content) =>
        content.type === "text"
          ? Array.from(
              content.text.matchAll(/(?:^|\n) *(\d+):[\da-f]{2}\|/g),
              (match) => Number(match[1]),
            )
          : [],
      );
      return { path, ok: true, lines };
    },
  };
}

/**
 * Return a path relative to the test folder. Reject paths outside it.
 * @param {unknown} filePath
 */
export function fixtureKey(filePath) {
  if (typeof filePath !== "string" || !filePath || filePath.includes("\0")) {
    return undefined;
  }
  const resolved = path.posix.resolve(workingDir, filePath);
  if (!resolved.startsWith(`${workingDir}/`)) return undefined;
  return resolved.slice(workingDir.length + 1);
}

class MissingFixtureError extends Error {
  constructor() {
    super("Fixture file does not exist");
  }
}
