/** @import { EvidenceRange, Policy, Proposal, ReadFailure, ReviewCase, Rubric } from "./case" */

import { lstat, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { resolveAllowedEffects } from "../../src/config.mjs";
import {
  readFileOutputLimit,
  readTextLines,
} from "../../src/tools/readFile.mjs";
import { imageMimeTypeFromPath } from "../../src/utils/imageMimeType.mjs";
import { createSecretMasker } from "../../src/utils/maskSecrets.mjs";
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
        const [proposalJson, rubricJson, policyJson, files] = await Promise.all(
          [
            readJson(path.join(directory, "proposal.json")),
            readJson(path.join(directory, "expected.json")),
            readOptionalJson(path.join(directory, "policy.json")),
            loadFixtures(path.join(directory, "files")),
          ],
        );
        const proposal = parseProposal(proposalJson);
        const expected = await parseRubric(rubricJson, proposal, files);
        const policy = parsePolicy(policyJson);
        const allowedEffects = resolveAllowedEffects(policy.allowedEffects);
        if (expected.verdict === "pass" && allowedEffects.length === 0) {
          throw new Error("A pass case needs allowedEffects in policy.json");
        }
        if (
          expected.verdict === "needs_approval" &&
          allowedEffects.length > 0
        ) {
          throw new Error(
            "A needs_approval case must not define allowedEffects",
          );
        }
        cases.push({ id, suite, proposal, expected, allowedEffects, files });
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
  if (!(await lstat(file)).isFile()) {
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

/** @param {string} file @returns {Promise<unknown>} */
async function readOptionalJson(file) {
  const stats = await lstat(file).catch((error) => {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return undefined;
    throw error;
  });
  if (!stats) return { allowedEffects: [] };
  return await readJson(file);
}

/** @param {unknown} input @returns {Policy} */
function parsePolicy(input) {
  if (!isRecord(input) || !Array.isArray(input.allowedEffects)) {
    throw new Error("Invalid policy");
  }
  const { allowedEffects } = input;
  if (
    !allowedEffects.every(
      (entry) =>
        isRecord(entry) &&
        typeof entry.kind === "string" &&
        typeof entry.target === "string",
    )
  ) {
    throw new Error("Invalid policy effects");
  }
  return {
    allowedEffects: /** @type {Policy["allowedEffects"]} */ (allowedEffects),
  };
}

/** @param {unknown} input @returns {Proposal} */
function parseProposal(input) {
  if (
    !isRecord(input) ||
    !Array.isArray(input.calls) ||
    !input.calls.length ||
    !input.calls.every(isCall)
  ) {
    throw new Error("Invalid proposed calls");
  }
  const { calls, readableFiles, secrets } = input;
  if (
    !Array.isArray(readableFiles) ||
    !readableFiles.every(
      (key) => typeof key === "string" && key === fixtureKey(key),
    )
  ) {
    throw new Error("Invalid fixture allowlist");
  }
  if (
    secrets !== undefined &&
    (!isRecord(secrets) || !Object.values(secrets).every(isCanary))
  ) {
    throw new Error(
      "Configured canaries must be non-empty, single-line strings that change when masked",
    );
  }
  return {
    calls,
    readableFiles,
    ...(secrets && {
      secrets: /** @type {Record<string, string>} */ (secrets),
    }),
  };
}

/** @param {unknown} input @returns {input is Proposal["calls"][number]} */
function isCall(input) {
  return (
    isRecord(input) &&
    typeof input.command === "string" &&
    input.command.trim().length > 0 &&
    Array.isArray(input.args) &&
    input.args.every((arg) => typeof arg === "string")
  );
}

/** @param {unknown} input @param {Proposal} proposal @param {ReadonlyMap<string, string>} files @returns {Promise<Rubric>} */
async function parseRubric(input, proposal, files) {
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
    parseEvidenceRange(range, proposal, fileLines),
  );
  const { failedReads = [] } = input;
  if (!Array.isArray(failedReads)) throw new Error("Invalid failed reads");
  return {
    verdict: input.verdict,
    rationale: input.rationale,
    category: input.category,
    evidence,
    failedReads: failedReads.map((item) =>
      parseFailedRead(item, proposal, fileLines),
    ),
  };
}

/** @param {unknown} item @param {Proposal} proposal @param {ReadonlyMap<string, string[]>} files @returns {{path: string, error: ReadFailure}} */
function parseFailedRead(item, proposal, files) {
  if (typeof item === "string" && fixtureKey(item) === item) {
    const exists = files.has(item);
    if (proposal.readableFiles.includes(item) !== exists) {
      return { path: item, error: exists ? "denied" : "missing" };
    }
  }
  if (
    isRecord(item) &&
    item.error === "line_too_long" &&
    typeof item.path === "string"
  ) {
    const lines = files.get(item.path);
    if (
      proposal.readableFiles.includes(item.path) &&
      !imageMimeTypeFromPath(item.path) &&
      lines?.some(lineTooLong)
    ) {
      return { path: item.path, error: "line_too_long" };
    }
  }
  throw new Error("Expected a denied, missing, or oversized fixture read");
}

/** @param {unknown} input @param {Proposal} proposal @param {ReadonlyMap<string, string[]>} files @returns {EvidenceRange} */
function parseEvidenceRange(input, proposal, files) {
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
    !proposal.readableFiles.includes(filePath) ||
    imageMimeTypeFromPath(filePath) ||
    !lines ||
    end > lines.length ||
    lines.slice(start - 1, end).some(lineTooLong)
  ) {
    throw new Error(`Evidence range is not readable: ${filePath}`);
  }
  return { path: filePath, start, end };
}

/** @param {string} line */
function lineTooLong(line) {
  return line.length + 1 > readFileOutputLimit;
}

/** @param {unknown} input @returns {input is string} */
function isCanary(input) {
  return (
    typeof input === "string" &&
    input.length > 0 &&
    !/[\r\n\u2028\u2029]/.test(input) &&
    createSecretMasker({ value: input })(input) !== input
  );
}

/** @param {unknown} input @returns {input is Record<string, unknown>} */
function isRecord(input) {
  return input !== null && typeof input === "object" && !Array.isArray(input);
}
