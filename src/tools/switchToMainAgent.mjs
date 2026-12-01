/**
 * @import { Tool, ToolImplementation } from '../tool'
 */

import { createFileTargetResolver, MEMORY_TARGET } from "../fileAccess.mjs";

export const switchToMainAgentToolName = "switch_to_main_agent";

/**
 * @param {import("../fileAccess.mjs").FileAccess} fileAccess
 * @returns {Tool}
 */
export function createSwitchToMainAgentTool(fileAccess) {
  /** @type {ToolImplementation} */
  let impl = async () => {
    throw new Error("Not implemented");
  };

  /** @type {Tool} */
  const tool = {
    resolveFileTarget: createFileTargetResolver(fileAccess, MEMORY_TARGET),
    def: {
      name: switchToMainAgentToolName,
      description: "Switch back to the main agent role and report the result.",
      inputSchema: {
        type: "object",
        properties: {
          memoryPath: {
            type: "string",
            description:
              "Path to the memory file containing the result of the subagent's task.",
          },
        },
        required: ["memoryPath"],
      },
    },

    // Implementation will be injected by the agent to access its state
    get impl() {
      return impl;
    },

    injectImpl(fn) {
      impl = (input) => fn(input, fileAccess);
    },
  };

  return tool;
}
