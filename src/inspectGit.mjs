/** @import { SandboxConfig } from "./config" */
/** @import { ToolDefinition } from "./tool" */

import { createHash } from "node:crypto";
import { readMetadata } from "./fileAccess.mjs";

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

// Use the same allowlist for Git's POSIX extended regex and the parser.
// Subsection names are case sensitive. Git lowercases sections and keys.
const executionSettings = [
  /core\.(fsmonitor|hookspath|sshcommand|askpass|editor|pager|gitproxy|alternaterefscommand)/,
  /credential(\..+)?\.helper/,
  /diff\.external|sequence\.editor|interactive\.difffilter/,
  /(alias|pager)\..+/,
  /filter\..+\.(clean|smudge|process)/,
  /diff\..+\.(command|textconv)/,
  /merge\..+\.driver/,
  /(mergetool|difftool|browser|man)\..+\.(cmd|path)/,
  /gpg(\..+)?\.program|gpg\.ssh\.defaultkeycommand/,
  /remote\..+\.(uploadpack|receivepack|vcs)/,
  /submodule\..+\.update|hook\..+\.command/,
  /gc\.recentobjectshook|uploadpack\.packobjectshook/,
  /trailer\..+\.(cmd|command)/,
];
const executionPattern = executionSettings
  .map((pattern) => pattern.source)
  .join("|");
const gitConfigPattern = [
  executionPattern,
  /url\..+\.(push)?insteadof/.source,
  /remote\..+\.(push)?url|remote\.pushdefault|branch\..+\.(push)?remote/.source,
].join("|");
const executionKey = new RegExp(`^(${executionPattern})$`);

// One sandbox invocation. Only fixed Git queries run here. Configuration values
// and remote names never become shell code. NUL delimits the output fields.
const inspectScript = String.raw`
set -eu
export LC_ALL=C GIT_TERMINAL_PROMPT=0 GIT_OPTIONAL_LOCKS=0
unset CDPATH
config_pattern=$1
shift
cd -P .
workspace=$PWD
case "$1" in
  /*) cd -P "$1" ;;
  *) cd -P "./$1" ;;
esac
shift
# Validate the physical directory in the same sandbox and process that
# queries Git. The remaining arguments are trusted absolute read roots.
inside_root() {
  candidate=$1
  shift
  for root in "$@"; do
    [ "$root" = / ] && return 0
    case "$candidate" in "$root"|"$root"/*) return 0 ;; esac
  done
  return 1
}
set -- "$workspace" "$@"
case "$PWD/" in */.[gG][iI][tT]/*|*/.plain-agent/*) exit 1 ;; esac
inside_root "$PWD" "$@" || exit 1

# Git can discover an ancestor, a linked worktree or a separate gitdir.
# Check all resolved roots before collecting metadata.
gitdir=$(git rev-parse --absolute-git-dir)
common=$(git rev-parse --git-common-dir)
common=$(cd -P -- "$common" && pwd -P)
if [ "$(git rev-parse --is-bare-repository)" = true ]; then
  top=$gitdir
else
  top=$(git rev-parse --show-toplevel)
fi
for location in "$top" "$gitdir" "$common"; do
  inside_root "$location" "$@" || exit 1
done
printf '%s\0' "$PWD" "$top" "$gitdir" "$common"
hookdir=$(git rev-parse --git-path hooks)
if [ -d "$hookdir" ]; then
  [ -x "$hookdir" ] && [ -r "$hookdir" ] || exit 1
  physical_hooks=$(cd -P -- "$hookdir" && pwd -P)
  inside_root "$physical_hooks" "$@" || exit 1
elif [ "$hookdir" != /dev/null ] && { [ -e "$hookdir" ] || [ -L "$hookdir" ]; }; then
  exit 1
fi

# Git 2.54 added hook.<name>.event and hook list. Older versions
# can still inspect traditional executable hooks without that command.
configured=no
if git config --get-regexp '^hook\..*\.event$' >/dev/null; then
  # Never dispatch an alias or external command on older Git releases.
  git --list-cmds=builtins | grep -x hook >/dev/null || exit 1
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

head=$(git symbolic-ref -q HEAD || [ "$?" = 1 ]) || exit 1
printf 'config\0%s\0' "$head"
git config --null --show-scope --get-regexp "$config_pattern" || [ "$?" = 1 ] || exit 1
`;

/** @typedef {(signal: AbortSignal, directory?: string) => Promise<{text: string, fingerprint: string}>} GitInspector */

/**
 * Bind inspection to the same environment and sandbox as built-in file reads.
 * Pass the directory as data. The reviewer cannot supply flags or shell code.
 * @param {{sandbox?: SandboxConfig, env?: Record<string,string>, allowedPaths?: string[], secretNames?: string[]}} [options]
 * @returns {GitInspector}
 */
export function createGitInspector({
  sandbox,
  env,
  allowedPaths = [],
  secretNames = [],
} = {}) {
  // The file sandbox never receives execution secrets. It cannot reproduce
  // their effects on repository discovery, configuration or program selection.
  const differentEnvironment = secretNames.some((name) =>
    /^(GIT_|HOME$|PATH$|XDG_CONFIG_HOME$|SSH_ASKPASS$)/.test(name),
  );

  const roots = allowedPaths
    .filter((root) => root.startsWith("/"))
    .map((root) => root.replace(/\/+$/, "") || "/");
  return async (signal, directory = ".") => {
    if (differentEnvironment)
      throw new Error("Git execution environment differs");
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
    const stdout = await readMetadata(
      { sandbox, env },
      [
        "-c",
        inspectScript,
        "inspect_git",
        `^(${gitConfigPattern})$`,
        directory,
        ...roots,
      ],
      512 * 1024,
      AbortSignal.any([signal, AbortSignal.timeout(10000)]),
    );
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

/** @param {string} lines */
export function sanitizedGitDestinations(lines) {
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
  const repositoryRoot = next();
  // Track gitdir and common directory changes in the digest only.
  next();
  next();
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
        if (entry === "hook from hookdir") continue;
        const parts = entry.split("\t");
        if (
          parts.length === 3 &&
          ["disabled", "event-disabled"].includes(parts[1])
        )
          continue;
        if (parts.length !== 2) throw new Error("Unknown Git hook status");
        hooks.push({ event, scope: parts[0], name: parts[1] });
      }
    } else if (kind === "remote") {
      remotes.push({
        name: next(),
        fetch: sanitizedGitDestinations(next()),
        push: sanitizedGitDestinations(next()),
      });
    } else {
      throw new Error("Invalid Git inspection");
    }
  }
  const remoteNames = new Set(remotes.map((remote) => remote.name));
  const head = next();
  const branch = head.startsWith("refs/heads/")
    ? head.slice("refs/heads/".length)
    : undefined;
  while (cursor < fields.length - 1) {
    const scope = next();
    const entry = next();
    const setting = describeSetting(entry, branch, remoteNames);
    if (setting) config.push({ scope, ...setting });
  }
  if (fields[cursor] !== "") throw new Error("Truncated Git configuration");
  return { directory, repositoryRoot, config, remotes, hooks };
}

/**
 * @param {string} entry NUL-delimited Git config record without its scope.
 * @param {string | undefined} branch
 * @param {Set<string>} remoteNames
 */
function describeSetting(entry, branch, remoteNames) {
  const sep = entry.indexOf("\n");
  const key = sep < 0 ? entry : entry.slice(0, sep);
  const value = sep < 0 ? "true" : entry.slice(sep + 1);
  const rewrite = /^url\..+\.(push)?insteadof$/.test(key);
  // Line-based Git path and URL output cannot represent embedded newlines.
  if (
    (rewrite ||
      key === "core.hookspath" ||
      /^remote\..+\.(push)?url$/.test(key)) &&
    /[\r\n]/.test(value)
  ) {
    throw new Error("Ambiguous Git path or URL");
  }
  if (rewrite) {
    // Both the base and the replacement can contain credentials.
    return { key: `url.[base].${key.split(".").at(-1)}`, value: "[withheld]" };
  }
  if (
    key === "remote.pushdefault" ||
    (branch &&
      (key === `branch.${branch}.remote` ||
        key === `branch.${branch}.pushremote`))
  ) {
    return {
      key:
        key === "remote.pushdefault"
          ? key
          : `branch.[current].${key.split(".").at(-1)}`,
      value: value === "." || remoteNames.has(value) ? value : "[withheld]",
    };
  }
  if (!executionKey.test(key)) return undefined;
  if (key.startsWith("credential.")) {
    return {
      key: key === "credential.helper" ? key : "credential.[url].helper",
      value: value ? "configured" : "reset",
    };
  }
  if (key.startsWith("alias.")) {
    return { key, value: value.startsWith("!") ? "shell alias" : "Git alias" };
  }
  return {
    key,
    value: /^[a-zA-Z0-9_./+-]+$/.test(value) ? value : "[withheld]",
  };
}
