/**
 * @import { SandboxConfig } from "./config"
 * @import { ExecCommandInput } from "./tools/execCommand"
 */

import { basename } from "node:path";

/**
 * Build an invocation of the configured sandbox. The caller decides whether
 * command-specific rules apply before choosing this execution path.
 *
 * @param {SandboxConfig} sandbox
 * @param {ExecCommandInput} input
 * @param {string[]} [additionalArgs]
 * @returns {{command: string, args: string[]}}
 */
export function sandboxCommand(sandbox, input, additionalArgs = []) {
  return {
    command: sandbox.command,
    args: [
      ...(sandbox.args ?? []),
      ...additionalArgs,
      ...(sandbox.separator ? [sandbox.separator] : []),
      input.command,
      ...(input.args ?? []),
    ],
  };
}

/**
 * Pass the host CA path only to the bundled sandbox wrapper.
 * @param {string | undefined} command
 */
export function sandboxEnv(command) {
  if (!command || basename(command) !== "plain-sandbox") return {};
  return {
    PLAIN_SANDBOX_PRESET_CA_CERT: process.env.PLAIN_SANDBOX_PRESET_CA_CERT,
  };
}
