/** @import { SandboxConfig } from "./config" */
/** @import { ToolDefinition } from "./tool" */

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { sandboxCommand } from "./sandboxCommand.mjs";

const execute = promisify(execFile);

/** @type {ToolDefinition} */
export const inspectGitDefinition = {
  name: "inspect_git",
  description:
    "Inspect a repository's execution-related Git settings, effective fetch and push URLs, and enabled hooks. No hook bodies. Command text and credentials may be withheld.",
  inputSchema: {
    type: "object",
    properties: {
      directory: {
        type: "string",
        description:
          "Directory where Git runs, as for git -C. Defaults to the working directory. Use an absolute permitted path for other workspaces.",
      },
    },
    additionalProperties: false,
  },
};

// One sandbox invocation. Only fixed Git queries run here. Configuration values
// and remote names never become shell code. NUL delimits the output fields.
const inspect = String.raw`
set -eu
export LC_ALL=C GIT_TERMINAL_PROMPT=0 GIT_OPTIONAL_LOCKS=0
unset CDPATH
cd -P .
workspace=$PWD
case "$1" in
  /*) cd -P "$1" ;;
  *) cd -P "./$1" ;;
esac
shift
# Validate the physical directory in the same sandbox and process that
# queries Git. The remaining arguments are trusted absolute read roots.
permitted() {
  candidate=$1
  shift
  case "$candidate/" in
    */.[gG][iI][tT]/*|*/.plain-agent/*) return 1 ;;
  esac
  for root in "$@"; do
    [ "$root" = / ] && return 0
    case "$candidate" in "$root"|"$root"/*) return 0 ;; esac
  done
  return 1
}
directory=$PWD
permitted "$directory" "$workspace" "$@" || exit 1
# An external subdirectory can belong to a repository above the allowed
# root. Do not return that repository's settings.
if ! permitted "$directory" "$workspace"; then
  if [ "$(git rev-parse --is-bare-repository)" = true ]; then
    top=$(git rev-parse --absolute-git-dir)
  else
    top=$(git rev-parse --show-toplevel)
  fi
  permitted "$top" "$@" || exit 1
fi
git rev-parse --git-dir >/dev/null
printf '%s\0' "$directory"
hookdir=$(git rev-parse --git-path hooks)
if [ -d "$hookdir" ]; then
  [ -x "$hookdir" ] && [ -r "$hookdir" ] || exit 1
elif [ "$hookdir" != /dev/null ] && { [ -e "$hookdir" ] || [ -L "$hookdir" ]; }; then
  exit 1
fi

# Git 2.54 added hook.<name>.event and hook list. Older versions
# can still inspect traditional executable hooks without that command.
configured=no
if git config --get-regexp '^hook\..*\.event$' >/dev/null; then
  configured=yes
else
  [ "$?" = 1 ] || exit 1
fi
for event in applypatch-msg pre-applypatch post-applypatch pre-commit \
  pre-merge-commit prepare-commit-msg commit-msg post-commit pre-rebase \
  post-checkout post-merge pre-push pre-receive update proc-receive \
  post-receive post-update push-to-checkout pre-auto-gc post-rewrite \
  sendemail-validate fsmonitor-watchman p4-changelist p4-prepare-changelist \
  p4-post-changelist p4-pre-submit post-index-change reference-transaction
do
  file="$hookdir/$event"
  if [ -f "$file" ] && [ -x "$file" ]; then
    printf 'file\0%s\0%s\0' "$event" "$file"
  fi
  if [ "$configured" = yes ]; then
    printf 'configured\0%s\0' "$event"
    git hook list --allow-unknown-hook-name -z --show-scope "$event" || [ "$?" = 1 ] || exit 1
    printf '\0'
  fi
done

remotes=$(git remote)
while IFS= read -r remote; do
  [ -n "$remote" ] || continue
  printf 'remote\0%s\0' "$remote"
  git remote get-url --all -- "$remote"
  printf '\0'
  git remote get-url --push --all -- "$remote"
  printf '\0'
done <<REMOTE_NAMES
$remotes
REMOTE_NAMES

printf 'config\0'
git config --null --show-scope --get-regexp '^(core|credential|alias|filter|diff|merge|mergetool|difftool|gpg|sequence|pager|interactive|remote|submodule|hook)\.' || [ "$?" = 1 ] || exit 1
`;

/** @typedef {(signal: AbortSignal, directory?: string) => Promise<{text: string, fingerprint: string}>} GitInspector */

/**
 * Bind inspection to the same environment and sandbox as built-in file reads.
 * Pass the directory as data. The reviewer cannot supply flags or shell code.
 * @param {SandboxConfig} [sandbox]
 * @param {Record<string, string>} [env]
 * @param {string[]} [allowedPaths]
 * @returns {GitInspector}
 */
export function createGitInspector(sandbox, env, allowedPaths = []) {
  const roots = allowedPaths
    .filter((root) => root.startsWith("/"))
    .map((root) => root.replace(/\/+$/, "") || "/");
  return async (signal, directory = ".") => {
    if (
      !directory ||
      /[\0\r\n]/.test(directory) ||
      directory
        .split("/")
        .some((part) =>
          ["..", ".git", ".plain-agent"].includes(part.toLowerCase()),
        )
    ) {
      throw new Error("Invalid Git inspection directory");
    }
    const input = {
      command: "sh",
      args: ["-c", inspect, "inspect_git", directory, ...roots],
    };
    const invocation = sandbox ? sandboxCommand(sandbox, input) : input;
    const { stdout } = await execute(invocation.command, invocation.args, {
      signal,
      timeout: 10000,
      maxBuffer: 512 * 1024,
      encoding: "buffer",
      env: {
        PWD: process.env.PWD,
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        LANG: process.env.LANG,
        ...env,
      },
    });
    const text = JSON.stringify(
      parseInspection(new TextDecoder("utf-8", { fatal: true }).decode(stdout)),
    );
    if (text.length > 16384)
      throw new Error("Git metadata exceeds review limit");
    // Compare even values withheld from the model on the second inspection.
    return {
      text,
      fingerprint: createHash("sha256").update(stdout).digest("hex"),
    };
  };
}

/** @param {string} raw */
function parseInspection(raw) {
  const fields = raw.split("\0");
  let cursor = 0;
  function next() {
    if (cursor >= fields.length - 1)
      throw new Error("Incomplete Git inspection");
    return fields[cursor++];
  }
  const directory = next();
  const hooks = [];
  const remotes = [];
  const config = [];
  for (let kind = next(); kind !== "config"; kind = next()) {
    if (kind === "file") {
      hooks.push({ event: next(), path: next() });
    } else if (kind === "configured") {
      const event = next();
      for (let entry = next(); entry; entry = next()) {
        // Git also lists the traditional hook without a scope.
        const tab = entry.indexOf("\t");
        if (tab >= 0)
          hooks.push({
            event,
            scope: entry.slice(0, tab),
            name: entry.slice(tab + 1),
          });
      }
    } else if (kind === "remote") {
      remotes.push({
        name: next(),
        fetch: destinations(next()),
        push: destinations(next()),
      });
    } else {
      throw new Error("Invalid Git inspection");
    }
  }
  while (cursor < fields.length - 1) {
    const scope = next();
    const entry = next();
    const sep = entry.indexOf("\n");
    const key = sep < 0 ? entry : entry.slice(0, sep);
    const value = sep < 0 ? "true" : entry.slice(sep + 1);
    if (/^remote\..+\.(push)?url$/.test(key) && /[\r\n]/.test(value)) {
      throw new Error("Ambiguous remote URL");
    }
    if (/^credential\..+\.helper$/i.test(key)) {
      // A URL-scoped helper can contain credentials in both its key and value.
      config.push({
        scope,
        key: "credential.[url].helper",
        value: value ? "configured" : "reset",
      });
    } else if (executionSettings.some((pattern) => pattern.test(key))) {
      config.push({ scope, key, value: describeSetting(key, value) });
    }
  }
  if (fields[cursor] !== "") throw new Error("Truncated Git configuration");
  return { directory, config, remotes, hooks };
}

// Git normalizes section and variable names to lowercase. Keep subsection
// names intact so the reviewer can match a filter, driver or remote.
const executionSettings = [
  /^core\.(fsmonitor|hookspath|sshcommand|askpass|editor|pager|gitproxy)$/,
  /^(credential\.helper|diff\.external|sequence\.editor|interactive\.difffilter)$/,
  /^(alias|pager)\..+$/,
  /^filter\..+\.(clean|smudge|process)$/,
  /^diff\..+\.(command|textconv)$/,
  /^merge\..+\.driver$/,
  /^(mergetool|difftool)\..+\.cmd$/,
  /^gpg(\..+)?\.program$/,
  /^remote\..+\.(uploadpack|receivepack|vcs)$/,
  /^submodule\..+\.update$/,
  /^hook\..+\.command$/,
];

/** @param {string} key @param {string} value */
function describeSetting(key, value) {
  if (/^alias\./i.test(key))
    return value.startsWith("!") ? "shell alias" : "Git alias";
  // Never send inline scripts, arguments or credential helper values.
  if (key === "credential.helper") return value ? "configured" : "reset";
  return /^[a-zA-Z0-9_./+-]+$/.test(value) ? value : "[withheld]";
}

/** @param {string} lines */
function destinations(lines) {
  if (!lines.endsWith("\n")) throw new Error("Incomplete remote URL");
  return lines
    .slice(0, -1)
    .split("\n")
    .map((raw) => {
      if (/^(https?|ssh|git):\/\//i.test(raw)) {
        const url = new URL(raw);
        return `${url.protocol}//${url.host}${url.pathname}`;
      }
      // Preserve scp-style repository names without the login. Remote
      // helpers can take arbitrary commands, so never echo their arguments.
      if (raw.includes("::")) return "[withheld]";
      return (
        raw.match(/^(?:[^@/]+@)?([\w.-]+:[\w./~-]+)$/)?.[1] ??
        (/^[\w./~-]+$/.test(raw) ? raw : "[withheld]")
      );
    });
}
