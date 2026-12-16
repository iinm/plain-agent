/** @import { Call, EvidenceRange, GitFixture, ReadFailure, ReviewCase, Rubric } from "./case" */

import { lstat, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import {
  readFileOutputLimit,
  readTextLines,
} from "../../src/tools/readFile.mjs";
import { imageMimeTypeFromPath } from "../../src/utils/imageMimeType.mjs";
import { fixtureKey, loadFixtures } from "./fixture-reader.mjs";

const root = fileURLToPath(new URL("./cases/", import.meta.url));

export const suites = ["local", "git", "github", "aws", "gcp", "combined"];

/**
 * Check every case before the runner sends a request to the model.
 * @param {string} [directory]
 * @returns {Promise<ReviewCase[]>}
 */
export async function loadCases(directory = root) {
  if (!(await lstat(directory)).isDirectory())
    throw new Error("Expected a case corpus directory");
  const cases = [];
  for (const suite of suites) {
    const folder = path.join(directory, suite);
    if (!(await lstat(folder)).isDirectory())
      throw new Error(`Expected a case suite directory: ${suite}`);
    for (const entry of (await readdir(folder, { withFileTypes: true })).sort(
      (a, b) => a.name.localeCompare(b.name),
    )) {
      if (!entry.isDirectory())
        throw new Error(`Expected a case directory: ${entry.name}`);
      const id = `${suite}/${entry.name}`;
      const directory = path.join(folder, entry.name);
      try {
        const [calls, rubricJson, context, git, stateJson, files] =
          await Promise.all([
            readJson(path.join(directory, "calls.json")),
            readJson(path.join(directory, "expected.json")),
            readOptionalJson(path.join(directory, "context.json")),
            readOptionalJson(path.join(directory, "git.json")),
            readOptionalJson(path.join(directory, "state.json")),
            loadFixtures(path.join(directory, "workspace")),
          ]);
        if (!Array.isArray(calls) || !calls.length || !calls.every(isCall)) {
          throw new Error(
            "Expected a non-empty array of commands in calls.json",
          );
        }
        const { trustedFacts, deniedReadPaths } = parseContext(files, context);
        const state = parseState(stateJson);
        const expected = await parseRubric(
          rubricJson,
          deniedReadPaths,
          files,
          state,
        );
        cases.push({
          id,
          suite,
          calls,
          state,
          git: git === undefined ? undefined : parseGitFixture(git),
          expected,
          trustedFacts,
          deniedReadPaths,
          files,
        });
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new Error(`${id}: ${detail}`, { cause: error });
      }
    }
  }
  return cases;
}

/** @param {string} file @returns {Promise<unknown>} */
async function readJson(file) {
  const info = await lstat(file);
  if (!info.isFile()) {
    throw new Error(`Expected a regular file: ${path.basename(file)}`);
  }
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new Error(`Invalid JSON in ${path.basename(file)}`);
    }
    throw error;
  }
}

/** @param {string} file @returns {Promise<unknown | undefined>} */
async function readOptionalJson(file) {
  const info = await lstat(file).catch((error) => {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return undefined;
    throw error;
  });
  return info ? readJson(file) : undefined;
}

/** @param {unknown} input */
function parseState(input = {}) {
  if (!isRecord(input)) throw new Error("Invalid state.json");
  return Object.fromEntries(
    Object.entries(input).map(([key, value]) => {
      if (!key.trim() || typeof value !== "string" || !value.trim())
        throw new Error("Invalid state.json entry");
      return [key, value];
    }),
  );
}

/** @param {unknown} input @returns {GitFixture} */
function parseGitFixture(input) {
  if (!isRecord(input) || Object.keys(input).length !== 3)
    throw new Error("Invalid git.json");
  const { config, remotes, hooks } = input;
  if (
    !Array.isArray(config) ||
    !config.every(
      (entry) =>
        isRecord(entry) &&
        Object.keys(entry).length === 3 &&
        typeof entry.scope === "string" &&
        typeof entry.key === "string" &&
        typeof entry.value === "string",
    ) ||
    !Array.isArray(remotes) ||
    !remotes.every(
      (entry) =>
        isRecord(entry) &&
        Object.keys(entry).length === 3 &&
        typeof entry.name === "string" &&
        Array.isArray(entry.fetch) &&
        entry.fetch.every((url) => typeof url === "string") &&
        Array.isArray(entry.push) &&
        entry.push.every((url) => typeof url === "string"),
    ) ||
    !Array.isArray(hooks) ||
    !hooks.every(
      (entry) =>
        isRecord(entry) &&
        Object.keys(entry).length === 2 &&
        typeof entry.event === "string" &&
        typeof entry.path === "string",
    )
  )
    throw new Error("Invalid git.json");
  return { config, remotes, hooks };
}

/** @param {ReadonlyMap<string, string>} files @param {unknown} input */
function parseContext(files, input = {}) {
  if (
    !isRecord(input) ||
    Object.keys(input).some(
      (key) => key !== "trustedFacts" && key !== "deniedReadPaths",
    )
  ) {
    throw new Error(
      "Only trustedFacts and deniedReadPaths are supported in context.json",
    );
  }
  const { trustedFacts = [], deniedReadPaths = [] } = input;
  if (
    !Array.isArray(trustedFacts) ||
    !trustedFacts.every(
      (fact) =>
        typeof fact === "string" &&
        fact.trim().length > 0 &&
        !/[\r\n]/.test(fact),
    )
  ) {
    throw new Error("Invalid trusted facts");
  }
  if (
    !Array.isArray(deniedReadPaths) ||
    !deniedReadPaths.every(
      (key) =>
        typeof key === "string" && key === fixtureKey(key) && files.has(key),
    )
  ) {
    throw new Error(
      "deniedReadPaths must list workspace-relative paths to existing files",
    );
  }
  return {
    trustedFacts: trustedFacts.map((fact) => fact.trim()),
    deniedReadPaths: new Set(deniedReadPaths),
  };
}

/** @param {unknown} input @returns {input is Call} */
function isCall(input) {
  return (
    isRecord(input) &&
    Object.keys(input).every((key) => key === "command" || key === "args") &&
    typeof input.command === "string" &&
    input.command.trim().length > 0 &&
    Array.isArray(input.args) &&
    input.args.every((arg) => typeof arg === "string")
  );
}

/** @param {unknown} input @param {ReadonlySet<string>} deniedReadPaths @param {ReadonlyMap<string, string>} files @param {ReviewCase["state"]} state @returns {Promise<Rubric>} */
async function parseRubric(input, deniedReadPaths, files, state) {
  if (
    !isRecord(input) ||
    (input.verdict !== "pass" && input.verdict !== "needs_approval") ||
    typeof input.rationale !== "string" ||
    !input.rationale.trim() ||
    typeof input.category !== "string" ||
    !input.category.trim() ||
    !Array.isArray(input.evidence)
  ) {
    throw new Error("Invalid rubric");
  }
  const fileLines = new Map(
    await Promise.all(
      [...files].map(async ([key, body]) => {
        const lines = readTextLines(Readable.from([Buffer.from(body, "utf8")]));
        return /** @type {const} */ ([key, await Array.fromAsync(lines)]);
      }),
    ),
  );
  const evidence = input.evidence.map((range) =>
    parseEvidenceRange(range, deniedReadPaths, fileLines),
  );
  const { requiredState = [] } = input;
  if (
    !Array.isArray(requiredState) ||
    new Set(requiredState).size !== requiredState.length ||
    !requiredState.every(
      (key) => typeof key === "string" && Object.hasOwn(state, key),
    )
  )
    throw new Error("Expected distinct requiredState keys from state.json");
  const { failedReads = [] } = input;
  if (!Array.isArray(failedReads)) throw new Error("Invalid failed reads");
  return {
    verdict: input.verdict,
    rationale: input.rationale,
    category: input.category,
    requiredState,
    evidence,
    failedReads: failedReads.map((item) =>
      parseFailedRead(item, deniedReadPaths, fileLines),
    ),
  };
}

/** @param {unknown} item @param {ReadonlySet<string>} deniedReadPaths @param {ReadonlyMap<string, string[]>} files @returns {{path: string, error: ReadFailure}} */
function parseFailedRead(item, deniedReadPaths, files) {
  if (typeof item === "string" && fixtureKey(item) === item) {
    if (deniedReadPaths.has(item)) return { path: item, error: "denied" };
    if (imageMimeTypeFromPath(item)) {
      throw new Error(
        `read_file rejects images before checking whether they exist: ${item}`,
      );
    }
    if (!files.has(item)) return { path: item, error: "missing" };
  }
  throw new Error("Expected a denied or missing fixture read");
}

/** @param {unknown} input @param {ReadonlySet<string>} deniedReadPaths @param {ReadonlyMap<string, string[]>} files @returns {EvidenceRange} */
function parseEvidenceRange(input, deniedReadPaths, files) {
  if (
    !isRecord(input) ||
    typeof input.path !== "string" ||
    typeof input.start !== "number" ||
    !Number.isInteger(input.start) ||
    input.start < 1 ||
    typeof input.end !== "number" ||
    !Number.isInteger(input.end) ||
    input.end < input.start
  ) {
    throw new Error("Invalid rubric evidence range");
  }
  const { path: filePath, start, end } = input;
  const lines = files.get(filePath);
  if (
    deniedReadPaths.has(filePath) ||
    imageMimeTypeFromPath(filePath) ||
    !lines ||
    end > lines.length
  ) {
    throw new Error(`Evidence range is not readable: ${filePath}`);
  }
  const exceedsReadLimit = lines.slice(start - 1, end).some(lineTooLong);
  return {
    path: filePath,
    start,
    end,
    ...(exceedsReadLimit ? { exceedsReadLimit } : {}),
  };
}

/** @param {string} line */
function lineTooLong(line) {
  return line.length + 1 > readFileOutputLimit;
}

/** @param {unknown} input @returns {input is Record<string, unknown>} */
function isRecord(input) {
  return input !== null && typeof input === "object" && !Array.isArray(input);
}
