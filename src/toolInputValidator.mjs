/**
 * @import { ApprovalPath } from "./tool"
 * @import { ResolvedToolPath } from "./fileAccess.mjs"
 */

import fs from "node:fs";
import path from "node:path";
import {
  AGENT_MEMORY_DIR,
  AGENT_PROJECT_METADATA_DIR,
  AGENT_TMP_DIR,
  CLAUDE_CODE_PLUGIN_DIR,
} from "./env.mjs";
import { isGitManaged } from "./gitManagedPath.mjs";
import { resolveHostRealPath } from "./resolveHostRealPath.mjs";
import { noThrowSync } from "./utils/noThrow.mjs";

const BUILTIN_ALLOWED_PATHS = [
  AGENT_MEMORY_DIR,
  AGENT_TMP_DIR,
  CLAUDE_CODE_PLUGIN_DIR,
];

/** @typedef {{ reason: string, path?: ApprovalPath }} UnsafeToolInput */

/**
 * Apply path policy using facts from the filesystem that will serve the read.
 * @param {string} filePath
 * @param {ResolvedToolPath} target
 * @param {string[]} allowedPaths
 * @param {boolean} allowGitUnmanagedFiles
 */
export function findUnsafeResolvedToolPath(
  filePath,
  { workingDir, realPath, gitManaged },
  allowedPaths,
  allowGitUnmanagedFiles,
) {
  return validateResolvedPath(
    filePath,
    workingDir,
    realPath,
    allowedPaths,
    () => allowGitUnmanagedFiles || gitManaged,
  );
}

/**
 * Check tool input for unsafe file access. String values are treated as file
 * paths and validated: working directory / allowedPaths confinement, no ".."
 * traversal, no .git/ or .plain-agent/ metadata access, git-managed files only.
 * Compound arguments (@file, --opt=val, -Xval, VAR=val, file://) are
 * decomposed before validation. A string that the OS rejects as a path name
 * (ENAMETOOLONG, per component or in total) is not validated: no process can
 * open it, so long scripts and other non-path arguments pass. Detection uses
 * the OS's own error rather than a guessed limit and is best-effort.
 *
 * @param {unknown} input
 * @param {string[]} [allowedPaths=[]] - Additional allowed paths (outside working directory)
 * @param {boolean} [allowGitUnmanagedFiles=false] - Allow access to git-unmanaged files
 * @returns {UnsafeToolInput | undefined} Failure details, or undefined when the input is safe
 */
export function findUnsafeToolInput(
  input,
  allowedPaths = [],
  allowGitUnmanagedFiles = false,
) {
  if (["number", "boolean", "undefined"].includes(typeof input)) {
    return undefined;
  }

  if (typeof input === "string") {
    return findUnsafeItem(input, allowedPaths, allowGitUnmanagedFiles);
  }

  if (Array.isArray(input)) {
    for (const item of input) {
      const failure = findUnsafeToolInput(
        item,
        allowedPaths,
        allowGitUnmanagedFiles,
      );
      if (failure !== undefined) {
        return failure;
      }
    }
    return undefined;
  }

  if (typeof input === "object") {
    if (input === null) {
      return undefined;
    }
    for (const value of Object.values(input)) {
      const failure = findUnsafeToolInput(
        value,
        allowedPaths,
        allowGitUnmanagedFiles,
      );
      if (failure !== undefined) {
        return failure;
      }
    }
    return undefined;
  }

  return { reason: `Unsupported input type: ${typeof input}` };
}

/**
 * Report whether the sandbox allows reading this path. Mirrors the path rules
 * applied to tool inputs (working directory, user allowed paths, built-in
 * directories, .plain-agent/ except its built-ins) without filesystem lookups,
 * so the effect review can treat reads the sandbox permits as internal work.
 * @param {string} workingDir
 * @param {string} targetPath - Absolute, normalized path.
 * @param {string[]} [allowedPaths=[]] - Additional absolute paths
 * @returns {boolean}
 */
export function isSandboxReadablePath(
  workingDir,
  targetPath,
  allowedPaths = [],
) {
  if (!path.isAbsolute(targetPath)) return false;
  if (isInBuiltinAllowedPath(targetPath, workingDir)) return true;
  if (isInsideProjectMetadataDir(targetPath, workingDir)) return false;
  return (
    isInsideWorkingDirectory(targetPath, workingDir) ||
    isInUserAllowedPath(targetPath, allowedPaths)
  );
}

/**
 * @param {string} arg
 * @param {string[]} [allowedPaths=[]] - Additional allowed paths (outside working directory)
 * @param {boolean} [allowGitUnmanagedFiles=false] - Allow access to git-unmanaged files
 * @returns {UnsafeToolInput | undefined}
 */
function findUnsafeItem(
  arg,
  allowedPaths = [],
  allowGitUnmanagedFiles = false,
) {
  // @<path> pattern (e.g., curl -d @file.json)
  if (arg.startsWith("@")) {
    const pathPart = arg.slice(1);
    return (
      findUnsafeRawItem(arg, allowedPaths, allowGitUnmanagedFiles) ??
      findUnsafeRawItem(pathPart, allowedPaths, allowGitUnmanagedFiles)
    );
  }

  // --opt=val pattern (e.g., npm --prefix=foo)
  const longOptMatch = arg.match(/^--[^=]+=(.+)$/);
  if (longOptMatch) {
    return (
      findUnsafeRawItem(arg, allowedPaths, allowGitUnmanagedFiles) ??
      findUnsafeItem(longOptMatch[1], allowedPaths, allowGitUnmanagedFiles)
    );
  }

  // -X<val> pattern (e.g., gcc -oout, gcc -I/usr/include)
  const shortOptMatch = arg.match(/^-[a-zA-Z](.+)$/);
  if (shortOptMatch) {
    return (
      findUnsafeRawItem(arg, allowedPaths, allowGitUnmanagedFiles) ??
      findUnsafeItem(shortOptMatch[1], allowedPaths, allowGitUnmanagedFiles)
    );
  }

  // VAR=val pattern (e.g., make OUTPUT=/path, env KEY=val)
  // Must not start with - or @ (already handled above)
  // Key must not contain whitespace; otherwise a whole `bash -c` script string
  // (e.g. `cd … && HOME=/tmp npm …`) would be misdetected as VAR=val.
  const keyValueMatch = arg.match(/^[^-@][^=\s]*=(.+)$/);
  if (keyValueMatch) {
    return (
      findUnsafeRawItem(arg, allowedPaths, allowGitUnmanagedFiles) ??
      findUnsafeItem(keyValueMatch[1], allowedPaths, allowGitUnmanagedFiles)
    );
  }

  // file:// pattern — references the local filesystem
  const fileMatch = arg.match(/^file:\/\/(.+)$/i);
  if (fileMatch) {
    return (
      findUnsafeRawItem(arg, allowedPaths, allowGitUnmanagedFiles) ??
      findUnsafeRawItem(
        `/${fileMatch[1]}`,
        allowedPaths,
        allowGitUnmanagedFiles,
      )
    );
  }
  return findUnsafeRawItem(arg, allowedPaths, allowGitUnmanagedFiles);
}

/**
 * @param {string} arg
 * @param {string[]} [allowedPaths=[]] - Additional allowed paths (outside working directory)
 * @param {boolean} [allowGitUnmanagedFiles=false] - Allow access to git-unmanaged files
 * @returns {UnsafeToolInput | undefined}
 */
function findUnsafeRawItem(
  arg,
  allowedPaths = [],
  allowGitUnmanagedFiles = false,
) {
  const workingDir = process.cwd();
  const absPath = path.resolve(workingDir, arg);
  if (isOverlongPathName(arg)) {
    return undefined;
  }
  const realPath = resolveHostRealPath(absPath);
  return validateResolvedPath(
    arg,
    workingDir,
    realPath,
    allowedPaths,
    (target) => allowGitUnmanagedFiles || isGitManaged(target),
  );
}

/**
 * Whether the OS rejects the argument as a path name because a component or
 * the whole path exceeds its limits. Kernel path resolution stops at the first
 * missing component, so the remaining components are probed one by one from
 * the deepest existing ancestor.
 * @param {string} arg
 * @returns {boolean}
 */
function isOverlongPathName(arg) {
  let currentPath = arg;
  /** @type {string[]} */
  const missingNames = [];
  while (true) {
    const result = noThrowSync(() => fs.lstatSync(currentPath));
    if (!(result instanceof Error)) {
      break;
    }
    if (isEnameTooLong(result)) {
      return true;
    }
    const code = /** @type {NodeJS.ErrnoException} */ (result).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") {
      return false;
    }
    const parentPath = path.dirname(currentPath);
    if (parentPath === currentPath) {
      return false;
    }
    missingNames.unshift(path.basename(currentPath));
    currentPath = parentPath;
  }

  return missingNames.some((name) =>
    isEnameTooLong(
      noThrowSync(() => fs.lstatSync(path.join(currentPath, name))),
    ),
  );
}

/**
 * @param {unknown} result
 * @returns {boolean}
 */
function isEnameTooLong(result) {
  return (
    result instanceof Error &&
    /** @type {NodeJS.ErrnoException} */ (result).code === "ENAMETOOLONG"
  );
}

/**
 * @param {string} arg
 * @param {string} workingDir
 * @param {string | undefined} realPath
 * @param {string[]} allowedPaths
 * @param {(targetPath: string) => boolean} acceptsGitPath
 * @returns {UnsafeToolInput | undefined}
 */
function validateResolvedPath(
  arg,
  workingDir,
  realPath,
  allowedPaths,
  acceptsGitPath,
) {
  const absPath = path.resolve(workingDir, arg);
  const approvalPath = {
    input: arg,
    resolved: realPath !== absPath ? realPath : undefined,
  };
  if (!realPath) {
    return {
      reason: "Unresolved path (broken or circular symlink)",
      path: approvalPath,
    };
  }

  // Disallow any input that contains ".." as a path segment (directory traversal)
  // Example:
  // - When write_file is allowed for ^safe-dir/.+
  // - "safe-dir/../unsafe-path" should be disallowed
  // This check must happen before allowedPaths check for security
  if (arg.split(path.sep).includes("..")) {
    return {
      reason: "Path traversal (..)",
      path: approvalPath,
    };
  }

  // .git is always unsafe and cannot be overridden by allowedPaths: writing
  // hooks or config there makes the user's later git commands run agent-planted
  // code.
  if (isInsideGitDirectory(realPath) || isInsideGitDirectory(absPath)) {
    return {
      reason: ".git directory",
      path: approvalPath,
    };
  }

  // Built-in allowed paths (memory, tmp, claude-code-plugins) are always safe.
  // This check must come before the .plain-agent/ block below.
  if (isInBuiltinAllowedPath(realPath, workingDir)) {
    return undefined;
  }

  // Any other path under .plain-agent/ is unsafe and cannot be overridden
  // by allowedPaths. This prevents privilege escalation via sandbox scripts
  // or config files even when explicitly listed in allowedPaths.
  if (isInsideProjectMetadataDir(realPath, workingDir)) {
    return {
      reason: `Project metadata directory (${AGENT_PROJECT_METADATA_DIR}/)`,
      path: approvalPath,
    };
  }

  // Path must be inside the working directory or in user-configured allowed paths
  if (
    !isInsideWorkingDirectory(realPath, workingDir) &&
    !isInUserAllowedPath(realPath, allowedPaths)
  ) {
    return {
      reason: "Outside allowed paths",
      path: approvalPath,
    };
  }

  // Deny git-unmanaged files (outside git repo or git-ignored)
  if (!acceptsGitPath(realPath)) {
    return {
      reason: "Not managed by Git",
      path: approvalPath,
    };
  }

  return undefined;
}

/**
 * @param {string} targetPath
 * @param {string} workingDir
 * @returns {boolean}
 */
function isInsideWorkingDirectory(targetPath, workingDir) {
  return (
    targetPath === workingDir ||
    targetPath.startsWith(`${workingDir}${path.sep}`)
  );
}

/**
 * Check if the path is under a built-in allowed directory
 * (.plain-agent/{memory,tmp,claude-code-plugins}).
 * @param {string} targetPath - Must be an absolute path.
 * @param {string} workingDir
 * @returns {boolean}
 */
function isInBuiltinAllowedPath(targetPath, workingDir) {
  for (const builtinPath of BUILTIN_ALLOWED_PATHS) {
    const absPath = path.resolve(workingDir, builtinPath);
    if (
      targetPath === absPath ||
      targetPath.startsWith(`${absPath}${path.sep}`)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Check if the path is under a user-configured allowed path.
 * @param {string} targetPath - Must be an absolute path.
 * @param {string[]} allowedPaths - Additional absolute paths (outside working directory)
 * @returns {boolean}
 */
function isInUserAllowedPath(targetPath, allowedPaths) {
  // User-provided paths must be absolute; relative paths are silently skipped
  // to prevent unintended access from CWD-dependent resolution.
  for (const allowedPath of allowedPaths) {
    if (!path.isAbsolute(allowedPath)) {
      continue;
    }
    if (
      targetPath === allowedPath ||
      targetPath.startsWith(`${allowedPath}${path.sep}`)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Check if the path is under .plain-agent/.
 * @param {string} targetPath
 * @param {string} workingDir
 * @returns {boolean}
 */
function isInsideProjectMetadataDir(targetPath, workingDir) {
  const metadataAbsPath = path.resolve(workingDir, AGENT_PROJECT_METADATA_DIR);
  return (
    targetPath === metadataAbsPath ||
    targetPath.startsWith(`${metadataAbsPath}${path.sep}`)
  );
}

/**
 * Check if the path is inside a .git directory. Matching any ".git" path
 * segment also covers nested repositories.
 * @param {string} targetPath - Must be an absolute path.
 * @returns {boolean}
 */
function isInsideGitDirectory(targetPath) {
  return targetPath.toLowerCase().split(path.sep).includes(".git");
}
