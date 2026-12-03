/**
 * @import { Tool } from '../tool'
 * @import { WriteFileInput } from './writeFile'
 */

import { noThrow } from "../utils/noThrow.mjs";
import { createFileTargetResolver } from "./fileTarget.mjs";

/**
 * @param {import("../fileAccess.mjs").FileAccess} fileAccess
 * @returns {Tool}
 */
export function createWriteFileTool(fileAccess) {
  const resolveFileTarget = createFileTargetResolver(
    fileAccess,
    (input) => input.filePath,
  );
  return {
    resolveFileTarget,
    def: {
      name: "write_file",
      description: "Write a file",
      inputSchema: {
        type: "object",
        properties: {
          filePath: {
            type: "string",
          },
          content: {
            type: "string",
          },
        },
        required: ["filePath", "content"],
      },
    },

    validateInput: validateWriteInput,

    /**
     * @param {WriteFileInput} input
     * @returns {Promise<string | Error>}
     */
    impl: async (input) =>
      await noThrow(async () => {
        const invalidInput = validateWriteInput(input);
        if (invalidInput) return invalidInput;

        const { filePath, content } = input;
        const target = await resolveFileTarget(input);

        await fileAccess.writeFile(target.realPath, content, {
          createParents: true,
        });
        return `Wrote to file: ${filePath}`;
      }),

    /**
     * @param {Record<string, unknown>} input
     * @returns {Record<string, unknown>}
     */
    maskApprovalInput: (input) => {
      const writeFileInput = /** @type {WriteFileInput} */ (input);
      return {
        filePath: writeFileInput.filePath,
      };
    },
  };
}

/** @param {Record<string, unknown>} input */
function validateWriteInput(input) {
  if (!input || typeof input !== "object") {
    return new Error("write_file input must be an object");
  }

  const { filePath, content } = input;
  if (
    typeof filePath !== "string" ||
    filePath.length === 0 ||
    filePath.includes("\0")
  ) {
    return new Error("filePath must be a non-empty path without null bytes");
  }
  if (typeof content !== "string") {
    return new Error("content must be a string");
  }
  return undefined;
}
