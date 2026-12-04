import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/**
 * Isolates PATH to a single CLI stub. The stub records each invocation and
 * returns a configurable, single-line stdout response and exit status.
 * @param {import("node:test").TestContext} t
 * @param {"aws" | "az"} command
 */
export async function stubCredentialCli(t, command) {
  const directory = await fs.mkdtemp(
    path.join(os.tmpdir(), "plain-agent-cli-"),
  );
  const previousPath = process.env.PATH;
  t.after(async () => {
    if (previousPath === undefined) {
      delete process.env.PATH;
    } else {
      process.env.PATH = previousPath;
    }
    await fs.rm(directory, { recursive: true, force: true });
  });

  const executable = path.join(directory, command);
  const calls = `${executable}.calls`;
  await Promise.all([
    fs.writeFile(calls, ""),
    fs.writeFile(
      executable,
      `#!/bin/sh
printf '.' >> "$0.calls"
{
  IFS= read -r status
  IFS= read -r stdout
} < "$0.result"
printf '%s\n' "$stdout"
if [ "$status" -ne 0 ]; then
  printf '%s\n' 'credential CLI stub failed' >&2
fi
exit "$status"
`,
      { mode: 0o700 },
    ),
  ]);
  process.env.PATH = directory;
  return {
    setResult: (stdout = "", exitCode = 0) =>
      fs.writeFile(`${executable}.result`, `${exitCode}\n${stdout}\n`),
    callCount: async () => (await fs.readFile(calls)).length,
  };
}
