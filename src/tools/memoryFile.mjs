/**
 * @import { FileAccess, FileTargetPath } from "../fileAccess.mjs"
 */

import { AGENT_MEMORY_DIR } from "../env.mjs";
import { createFileTargetResolver } from "./fileTarget.mjs";

/** @type {WeakMap<FileAccess, (input: Record<string, unknown>) => Promise<FileTargetPath>>} */
const resolvers = new WeakMap();

/**
 * Read a tool's memory target through the filesystem used for its I/O.
 * @param {Record<string, unknown>} input
 * @param {FileAccess} fileAccess
 */
export async function readMemoryFile(input, fileAccess) {
  const target = await createMemoryTargetResolver(fileAccess)(input);
  return (await fileAccess.readFile(target.realPath)).toString("utf8");
}

/**
 * Create the memory target resolver for one filesystem. Approval and
 * execution share it when both receive the same FileAccess, so an input
 * object resolves once per filesystem.
 * @param {FileAccess} fileAccess
 * @returns {(input: Record<string, unknown>) => Promise<FileTargetPath>}
 */
export function createMemoryTargetResolver(fileAccess) {
  let resolver = resolvers.get(fileAccess);
  if (!resolver) {
    resolver = createFileTargetResolver(
      fileAccess,
      (input) => input.memoryPath,
      { within: AGENT_MEMORY_DIR },
    );
    resolvers.set(fileAccess, resolver);
  }
  return resolver;
}
