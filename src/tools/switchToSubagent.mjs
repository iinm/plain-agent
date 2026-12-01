/**
 * @import { Tool, ToolImplementation } from '../tool'
 */

export const switchToSubagentToolName = "switch_to_subagent";

/**
 * This tool does not read files; fileAccess is passed so every injected
 * implementation has the same signature.
 * @param {import("../fileAccess.mjs").FileAccess} fileAccess
 * @returns {Tool}
 */
export function createSwitchToSubagentTool(fileAccess) {
  /** @type {ToolImplementation} */
  let impl = async () => {
    throw new Error("Not implemented");
  };

  /** @type {Tool} */
  const tool = {
    def: {
      name: switchToSubagentToolName,
      description:
        "Switch to a subagent role within the same conversation, focusing on the specified goal. You inherit the current context.",
      inputSchema: {
        type: "object",
        properties: {
          name: {
            type: "string",
            description:
              "Role or name of the subagent. Use 'custom:' prefix for ad-hoc roles.",
          },
          goal: {
            type: "string",
            description: "The goal or task for the subagent to achieve.",
          },
        },
        required: ["name", "goal"],
      },
    },

    // Implementation will be injected by the agent to access its state
    get impl() {
      return impl;
    },

    injectImpl(fn) {
      impl = (input) => fn(input, fileAccess);
    },

    /**
     * @param {Record<string, unknown>} input
     * @returns {Record<string, unknown>}
     */
    maskApprovalInput: (input) => {
      const { name } = /** @type {{name: string}} */ (input);
      return {
        name,
      };
    },
  };

  return tool;
}
