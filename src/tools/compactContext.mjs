/**
 * @import { Tool, ToolImplementation } from '../tool'
 * @import { CompactContextInput } from './compactContext'
 */

import {
  createFileTargetResolver,
  MEMORY_TARGET,
  readMemoryFile,
} from "../fileAccess.mjs";
import { noThrow } from "../utils/noThrow.mjs";

export const compactContextToolName = "compact_context";

/**
 * @param {import("../fileAccess.mjs").FileAccess} fileAccess
 * @returns {Tool}
 */
export function createCompactContextTool(fileAccess) {
  /** @type {ToolImplementation} */
  let impl = async () => {
    throw new Error("Not implemented");
  };

  /** @type {Tool} */
  const tool = {
    resolveFileTarget: createFileTargetResolver(fileAccess, MEMORY_TARGET),
    def: {
      name: compactContextToolName,
      description:
        "Discard prior messages and reload task state from a memory file.",
      inputSchema: {
        type: "object",
        properties: {
          memoryPath: {
            type: "string",
            description: "Path to the memory file.",
          },
          reason: {
            type: "string",
            description: "The reason for compacting the context.",
          },
        },
        required: ["memoryPath", "reason"],
      },
    },

    // Implementation is injected by the agent so it can access subagent
    // state (compact_context is not allowed during subagent execution).
    get impl() {
      return impl;
    },

    injectImpl(fn) {
      impl = (input) => fn(input, fileAccess);
    },
  };

  return tool;
}

/**
 * Read a memory file and return the compact_context tool result string.
 * Validates that the memoryPath is within the project memory directory.
 * @param {CompactContextInput} input
 * @param {import("../fileAccess.mjs").FileAccess} fileAccess
 * @returns {Promise<string | Error>}
 */
export async function readMemoryForCompaction(input, fileAccess) {
  return await noThrow(async () => {
    const memoryContent = await readMemoryFile(input, fileAccess);

    return [
      "Context compacted. Prior conversation has been discarded.",
      `Reason: ${input.reason}`,
      `Memory file: ${input.memoryPath}`,
      "",
      "Resume the task using the memory file contents below.",
      "",
      memoryContent,
    ].join("\n");
  });
}
