/**
 * @import { ValuePattern } from "./matchValue"
 */

import { matchValue } from "./matchValue.mjs";

/**
 * Evaluate a raw config value: replace `$env`, convert `$regex`, and turn
 * pattern operators into matcher functions. Values that are not patterns are
 * returned as-is with their nested values evaluated.
 *
 * @param {unknown} configItem
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {unknown}
 * @throws {Error} When an operator has an invalid operand or `$env` names an undefined variable
 */
export function evalJSONConfig(configItem, env = process.env) {
  if (Array.isArray(configItem)) {
    return configItem.map((item) => evalJSONConfig(item, env));
  }

  if (typeof configItem === "object" && configItem !== null) {
    const [operator, operand] =
      singleEntry(/** @type {Record<string, unknown>} */ (configItem)) ?? [];

    if (operator === "$regex") {
      if (typeof operand !== "string") {
        throw new Error(
          `The value of '$regex' must be a string, got: ${describeType(operand)}`,
        );
      }
      try {
        return new RegExp(operand);
      } catch (error) {
        throw new Error(
          `The value of '$regex' is not a valid regular expression: ${operand}`,
          { cause: error },
        );
      }
    }

    if (operator === "$env") {
      if (typeof operand !== "string") {
        throw new Error(
          `The value of '$env' must be a string, got: ${describeType(operand)}`,
        );
      }
      const value = Object.hasOwn(env, operand) ? env[operand] : undefined;
      if (value === undefined) {
        throw new Error(`Environment variable '${operand}' is not defined`);
      }
      return value;
    }

    if (operator === "$not") {
      const pattern = /** @type {ValuePattern} */ (
        evalJSONConfig(operand, env)
      );
      /** @param {unknown} value */
      return (value) => !matchValue(value, pattern);
    }

    if (operator === "$has") {
      throw new Error("The '$has' operator was renamed to '$some'");
    }

    if (operator === "$some") {
      const pattern = /** @type {ValuePattern} */ (
        evalJSONConfig(operand, env)
      );
      /** @param {unknown} value */
      return (value) =>
        Array.isArray(value) && value.some((item) => matchValue(item, pattern));
    }

    if (operator === "$every") {
      const pattern = /** @type {ValuePattern} */ (
        evalJSONConfig(operand, env)
      );
      /** @param {unknown} value */
      return (value) =>
        Array.isArray(value) &&
        value.every((item) => matchValue(item, pattern));
    }

    if (operator === "$and") {
      const patterns = evaluatePatternList(operator, operand, env);
      /** @param {unknown} value */
      return (value) => patterns.every((pattern) => matchValue(value, pattern));
    }

    if (operator === "$or") {
      const patterns = evaluatePatternList(operator, operand, env);
      /** @param {unknown} value */
      return (value) => patterns.some((pattern) => matchValue(value, pattern));
    }

    if (operator === "$count") {
      const { of, max } = parseCountConfig(operand);
      const pattern = /** @type {ValuePattern} */ (evalJSONConfig(of, env));
      /** @param {unknown} value */
      return (value) =>
        Array.isArray(value) &&
        value.filter((item) => matchValue(item, pattern)).length > max;
    }

    /** @type {Record<string,unknown>} */
    const clone = {};
    for (const [k, v] of Object.entries(configItem)) {
      clone[k] = evalJSONConfig(v, env);
    }
    return clone;
  }

  return configItem;
}

/**
 * @param {Record<string, unknown>} configItem
 * @returns {[string, unknown] | undefined}
 */
function singleEntry(configItem) {
  const entries = Object.entries(configItem);
  return entries.length === 1 ? entries[0] : undefined;
}

/**
 * @param {string} operator
 * @param {unknown} operand
 * @param {NodeJS.ProcessEnv} env
 * @returns {ValuePattern[]}
 */
function evaluatePatternList(operator, operand, env) {
  if (!Array.isArray(operand)) {
    throw new Error(
      `The value of '${operator}' must be an array of patterns, got: ${describeType(operand)}`,
    );
  }
  return /** @type {ValuePattern[]} */ (evalJSONConfig(operand, env));
}

/**
 * @param {unknown} operand
 * @returns {{ of: unknown, max: number }}
 */
function parseCountConfig(operand) {
  if (
    typeof operand !== "object" ||
    operand === null ||
    Array.isArray(operand)
  ) {
    throw new Error(
      `The value of '$count' must be an object with 'of' and 'max', got: ${describeType(operand)}`,
    );
  }
  if (!Object.hasOwn(operand, "of")) {
    throw new Error("The value of '$count' must have an 'of' pattern");
  }
  const { of, max } = /** @type {Record<string, unknown>} */ (operand);
  if (typeof max !== "number" || !Number.isInteger(max) || max < 0) {
    throw new Error(
      `The value of '$count.max' must be a non-negative integer, got: ${JSON.stringify(max)}`,
    );
  }
  return { of, max };
}

/** @param {unknown} value */
function describeType(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}
