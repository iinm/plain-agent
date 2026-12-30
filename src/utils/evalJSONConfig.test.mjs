import assert from "node:assert";
import { describe, it } from "node:test";
import { evalJSONConfig } from "./evalJSONConfig.mjs";

describe("evalJSONConfig", () => {
  it("should pass through primitives", () => {
    assert.strictEqual(evalJSONConfig(123), 123);
    assert.strictEqual(evalJSONConfig("abc"), "abc");
    assert.strictEqual(evalJSONConfig(null), null);
    assert.strictEqual(evalJSONConfig(true), true);
  });

  it("should convert {$regex: string} to RegExp", () => {
    const out = evalJSONConfig({ $regex: "^a+$" });
    assert.ok(out instanceof RegExp);
    const outReg = /** @type {RegExp} */ (out);
    assert.strictEqual(outReg.source, "^a+$");
  });

  it("should throw when $regex value is not a string", () => {
    // when: / then:
    for (const operand of [123, null, true, ["a"], { $env: "PAT" }]) {
      assert.throws(
        () => evalJSONConfig({ $regex: operand }),
        /The value of '\$regex' must be a string, got: /,
      );
    }
  });

  it("should throw when $regex value is not a valid regular expression", () => {
    // when: / then:
    assert.throws(
      () => evalJSONConfig({ $regex: "[" }),
      /The value of '\$regex' is not a valid regular expression: \[/,
    );
  });

  it("should not convert object with other keys", () => {
    const input = { $regex: "abc", other: 1 };
    const out = evalJSONConfig(input);
    assert.strictEqual(typeof out, "object");
    const outObj = /** @type {{$regex:string, other:number}} */ (out);
    assert.strictEqual(outObj.$regex, "abc");
    assert.strictEqual(outObj.other, 1);
  });

  it("should handle arrays and nested structures", () => {
    const input = {
      a: [{ $regex: "\\d+" }],
      b: "x",
      c: [1, { d: { $regex: "foo" } }],
    };
    const out = evalJSONConfig(input);
    const outAny = /** @type {any} */ (out);
    assert.ok(Array.isArray(outAny.a));
    assert.ok(outAny.a[0] instanceof RegExp);
    assert.strictEqual(outAny.a[0].source, "\\d+");
    assert.strictEqual(outAny.b, "x");
    assert.strictEqual(outAny.c[0], 1);
    assert.ok(outAny.c[1].d instanceof RegExp);
    assert.strictEqual(outAny.c[1].d.source, "foo");
  });

  it("should convert {$not: string} to a function that negates string match", () => {
    // given:
    const fn = /** @type {(value: unknown) => boolean} */ (
      evalJSONConfig({ $not: "foo" })
    );

    // when: / then:
    assert.strictEqual(typeof fn, "function");
    assert.strictEqual(fn("foo"), false);
    assert.strictEqual(fn("bar"), true);
  });

  it("should convert {$not: {$regex: string}} to a function that negates regex match", () => {
    // given:
    const fn = /** @type {(value: unknown) => boolean} */ (
      evalJSONConfig({ $not: { $regex: "[|><&]" } })
    );

    // when: / then:
    assert.strictEqual(typeof fn, "function");
    assert.strictEqual(fn("echo hello"), true);
    assert.strictEqual(fn("echo hello | grep foo"), false);
    assert.strictEqual(fn("echo hello > file"), false);
    assert.strictEqual(fn(123), true);
  });

  it("should convert {$not: function} to a function that negates the inner function", () => {
    // given:
    const fn = /** @type {(value: unknown) => boolean} */ (
      evalJSONConfig({ $not: { $some: "secret" } })
    );

    // when: / then:
    assert.strictEqual(typeof fn, "function");
    assert.strictEqual(fn(["secret", "public"]), false);
    assert.strictEqual(fn(["public", "open"]), true);
  });

  it("should convert {$some: string} to a function", () => {
    const fn = /** @type {(value: unknown) => boolean} */ (
      evalJSONConfig({ $some: "foo" })
    );
    assert.strictEqual(typeof fn, "function");
    assert.strictEqual(fn(["foo", "foo2"]), true);
    assert.strictEqual(fn(["foo1", "foo2"]), false);
    assert.strictEqual(fn("foo"), false);
  });

  it("should convert {$some: {$regex: string}} to a function", () => {
    const fn = /** @type {(value: unknown) => boolean} */ (
      evalJSONConfig({ $some: { $regex: "^bar$" } })
    );
    assert.strictEqual(typeof fn, "function");
    assert.strictEqual(fn(["bar", "foo2"]), true);
    assert.strictEqual(fn(["bar-", "foo2"]), false);
  });

  it("should convert {$env: string} to environment variable value", () => {
    process.env.__TEST_ENV_VAR__ = "hello";
    const out = evalJSONConfig({ $env: "__TEST_ENV_VAR__" });
    assert.strictEqual(out, "hello");
    delete process.env.__TEST_ENV_VAR__;
  });

  it("should throw when $env variable is not defined", () => {
    delete process.env.__TEST_MISSING_ENV_VAR__;
    assert.throws(
      () => evalJSONConfig({ $env: "__TEST_MISSING_ENV_VAR__" }),
      /Environment variable '__TEST_MISSING_ENV_VAR__' is not defined/,
    );
  });

  it("should throw when $env value is not a string", () => {
    assert.throws(
      () => evalJSONConfig({ $env: 123 }),
      /The value of '\$env' must be a string/,
    );
  });

  it("should not treat object with $env and other keys as special", () => {
    process.env.__TEST_ENV_VAR__ = "hello";
    const out = evalJSONConfig({ $env: "__TEST_ENV_VAR__", other: 1 });
    const outAny = /** @type {any} */ (out);
    assert.strictEqual(outAny.$env, "__TEST_ENV_VAR__");
    assert.strictEqual(outAny.other, 1);
    delete process.env.__TEST_ENV_VAR__;
  });

  it("should support $env nested inside $some", () => {
    process.env.__TEST_ENV_VAR__ = "foo";
    const fn = /** @type {(value: unknown) => boolean} */ (
      evalJSONConfig({ $some: { $env: "__TEST_ENV_VAR__" } })
    );
    assert.strictEqual(typeof fn, "function");
    assert.strictEqual(fn(["foo", "bar"]), true);
    assert.strictEqual(fn(["bar", "baz"]), false);
    delete process.env.__TEST_ENV_VAR__;
  });

  it("should convert nested {$some: {$some: string}} to a function", () => {
    const fn = /** @type {(value: unknown) => boolean} */ (
      evalJSONConfig({ $some: { $some: "foo" } })
    );
    assert.strictEqual(typeof fn, "function");
    assert.strictEqual(fn([["foo", "bar"], ["baz"]]), true);
    assert.strictEqual(fn([["bar"], ["baz"]]), false);
  });

  it("should treat null pattern as non-matching", () => {
    // given:
    const has = /** @type {(value: unknown) => boolean} */ (
      evalJSONConfig({ $some: null })
    );
    const every = /** @type {(value: unknown) => boolean} */ (
      evalJSONConfig({ $every: null })
    );
    const and = /** @type {(value: unknown) => boolean} */ (
      evalJSONConfig({ $and: [null] })
    );
    const or = /** @type {(value: unknown) => boolean} */ (
      evalJSONConfig({ $or: [null] })
    );

    // when: / then:
    assert.strictEqual(has(["foo"]), false);
    assert.strictEqual(every(["foo"]), false);
    assert.strictEqual(and("foo"), false);
    assert.strictEqual(or("foo"), false);
  });

  it("should convert {$count: {of, max}} to a function that denies duplicates", () => {
    // given:
    const fn = /** @type {(value: unknown) => boolean} */ (
      evalJSONConfig({ $count: { of: { $regex: "^(--method|-X)$" }, max: 1 } })
    );

    // when: / then:
    assert.strictEqual(typeof fn, "function");
    assert.strictEqual(
      fn(["api", "--method", "GET", "repos/x/y/issues/1"]),
      false,
    );
    assert.strictEqual(
      fn([
        "api",
        "--method",
        "GET",
        "repos/x/y/issues/1",
        "--method",
        "DELETE",
      ]),
      true,
    );
    assert.strictEqual(fn("not-an-array"), false);
  });

  it("should convert {$and: patterns} to a function that requires every pattern", () => {
    // given:
    const fn = /** @type {(value: unknown) => boolean} */ (
      evalJSONConfig({
        $and: [{ $regex: "^--" }, { $not: { $regex: "^--force" } }],
      })
    );

    // when: / then:
    assert.strictEqual(typeof fn, "function");
    assert.strictEqual(fn("--verbose"), true);
    assert.strictEqual(fn("--force"), false);
    assert.strictEqual(fn("foo"), false);
  });

  it("should treat empty {$and: []} as always true", () => {
    // given:
    const fn = /** @type {(value: unknown) => boolean} */ (
      evalJSONConfig({ $and: [] })
    );

    // when: / then:
    assert.strictEqual(fn("anything"), true);
    assert.strictEqual(fn(undefined), true);
  });

  it("should throw when $and value is not an array", () => {
    // when: / then:
    assert.throws(
      () => evalJSONConfig({ $and: { $regex: "^--" } }),
      /The value of '\$and' must be an array/,
    );
  });

  it("should convert {$or: patterns} to a function that accepts any pattern", () => {
    // given:
    const fn = /** @type {(value: unknown) => boolean} */ (
      evalJSONConfig({ $or: ["foo", { $regex: "^bar" }] })
    );

    // when: / then:
    assert.strictEqual(typeof fn, "function");
    assert.strictEqual(fn("foo"), true);
    assert.strictEqual(fn("barbaz"), true);
    assert.strictEqual(fn("baz"), false);
  });

  it("should treat empty {$or: []} as always false", () => {
    // given:
    const fn = /** @type {(value: unknown) => boolean} */ (
      evalJSONConfig({ $or: [] })
    );

    // when: / then:
    assert.strictEqual(fn("anything"), false);
  });

  it("should throw when $or value is not an array", () => {
    // when: / then:
    assert.throws(
      () => evalJSONConfig({ $or: "foo" }),
      /The value of '\$or' must be an array/,
    );
  });

  it("should convert {$every: pattern} to a function that requires all elements to match", () => {
    // given:
    const fn = /** @type {(value: unknown) => boolean} */ (
      evalJSONConfig({ $every: { $regex: "^--" } })
    );

    // when: / then:
    assert.strictEqual(typeof fn, "function");
    assert.strictEqual(fn(["--a", "--b"]), true);
    assert.strictEqual(fn(["--a", "b"]), false);
    assert.strictEqual(fn([]), true);
    assert.strictEqual(fn("--a"), false);
  });

  it("should support nested operators inside $every", () => {
    // given:
    const fn = /** @type {(value: unknown) => boolean} */ (
      evalJSONConfig({ $every: { $or: ["a", { $regex: "^b" }] } })
    );

    // when: / then:
    assert.strictEqual(fn(["a", "b1"]), true);
    assert.strictEqual(fn(["a", "c"]), false);
  });

  it("should support $and inside $some", () => {
    // given:
    const fn = /** @type {(value: unknown) => boolean} */ (
      evalJSONConfig({
        $some: { $and: [{ $regex: "^foo" }, { $regex: "bar$" }] },
      })
    );

    // when: / then:
    assert.strictEqual(fn(["foobar", "baz"]), true);
    assert.strictEqual(fn(["foo", "bar"]), false);
  });

  it("should support $every inside $some", () => {
    // given:
    const fn = /** @type {(value: unknown) => boolean} */ (
      evalJSONConfig({ $some: { $every: { $regex: "^bar" } } })
    );

    // when: / then:
    assert.strictEqual(fn([["bar1", "bar2"], ["foo"]]), true);
    assert.strictEqual(fn([["bar1", "foo"]]), false);
  });

  it("should support $or inside $not", () => {
    // given:
    const fn = /** @type {(value: unknown) => boolean} */ (
      evalJSONConfig({ $not: { $or: ["a", "b"] } })
    );

    // when: / then:
    assert.strictEqual(fn("a"), false);
    assert.strictEqual(fn("b"), false);
    assert.strictEqual(fn("c"), true);
  });

  it("should support $and inside $count.of", () => {
    // given:
    const fn = /** @type {(value: unknown) => boolean} */ (
      evalJSONConfig({
        $count: {
          of: { $and: [{ $regex: "^--" }, { $not: { $regex: "^--ok" } }] },
          max: 1,
        },
      })
    );

    // when: / then:
    assert.strictEqual(fn(["--bad", "--ok"]), false);
    assert.strictEqual(fn(["--bad", "--worse"]), true);
    assert.strictEqual(fn("not-an-array"), false);
  });

  it("should match object patterns inside $not, $some, and $count", () => {
    // given:
    const notGit = /** @type {(value: unknown) => boolean} */ (
      evalJSONConfig({ $not: { command: "git" } })
    );
    const hasOne = /** @type {(value: unknown) => boolean} */ (
      evalJSONConfig({ $some: { a: "1" } })
    );
    const countOne = /** @type {(value: unknown) => boolean} */ (
      evalJSONConfig({ $count: { of: { a: "1" }, max: 1 } })
    );

    // when: / then:
    assert.strictEqual(notGit({ command: "git" }), false);
    assert.strictEqual(notGit({ command: "ls" }), true);
    assert.strictEqual(notGit({}), true);
    assert.strictEqual(hasOne([{ a: "1" }, { a: "2" }]), true);
    assert.strictEqual(hasOne([{ a: "2" }]), false);
    assert.strictEqual(countOne([{ a: "1" }, { a: "1" }]), true);
    assert.strictEqual(countOne([{ a: "1" }, { a: "2" }]), false);
  });

  it("should match array patterns inside $not, $some, and $count", () => {
    // given:
    const notPrefix = /** @type {(value: unknown) => boolean} */ (
      evalJSONConfig({ $not: ["a", "b"] })
    );
    const hasPrefix = /** @type {(value: unknown) => boolean} */ (
      evalJSONConfig({ $some: ["a", "b"] })
    );
    const countPrefix = /** @type {(value: unknown) => boolean} */ (
      evalJSONConfig({ $count: { of: ["a", "b"], max: 0 } })
    );

    // when: / then:
    assert.strictEqual(notPrefix(["a", "b", "c"]), false);
    assert.strictEqual(notPrefix(["a"]), true);
    assert.strictEqual(hasPrefix([["a", "b", "x"], ["c"]]), true);
    assert.strictEqual(hasPrefix([["a", "c"]]), false);
    assert.strictEqual(countPrefix([["a", "b", "x"]]), true);
    assert.strictEqual(countPrefix([["a", "c"]]), false);
  });

  it("should treat null inside $not and $count as non-matching", () => {
    // given:
    const notNull = /** @type {(value: unknown) => boolean} */ (
      evalJSONConfig({ $not: null })
    );
    const countNull = /** @type {(value: unknown) => boolean} */ (
      evalJSONConfig({ $count: { of: null, max: 0 } })
    );

    // when: / then:
    assert.strictEqual(notNull("foo"), true);
    assert.strictEqual(notNull(undefined), true);
    assert.strictEqual(countNull(["foo"]), false);
  });

  it("should throw when $count is not an object", () => {
    // when: / then:
    assert.throws(
      () => evalJSONConfig({ $count: null }),
      /The value of '\$count' must be an object/,
    );
    assert.throws(
      () => evalJSONConfig({ $count: ["a"] }),
      /The value of '\$count' must be an object/,
    );
  });

  it("should throw when $count has no of pattern", () => {
    // when: / then:
    assert.throws(
      () => evalJSONConfig({ $count: { max: 1 } }),
      /The value of '\$count' must have an 'of' pattern/,
    );
  });

  it("should throw when $count.max is not a non-negative integer", () => {
    // when: / then:
    for (const max of [-1, 1.5, "1", null, undefined]) {
      assert.throws(
        () => evalJSONConfig({ $count: { of: "a", max } }),
        /The value of '\$count\.max' must be a non-negative integer/,
      );
    }
  });

  it("should report the operand type when $and or $or value is not an array", () => {
    // when: / then:
    assert.throws(
      () => evalJSONConfig({ $and: null }),
      /The value of '\$and' must be an array of patterns, got: null/,
    );
    assert.throws(
      () => evalJSONConfig({ $or: null }),
      /The value of '\$or' must be an array of patterns, got: null/,
    );
  });

  it("should throw when the renamed $has operator is used", () => {
    // when: / then:
    assert.throws(
      () => evalJSONConfig({ $has: "foo" }),
      /The '\$has' operator was renamed to '\$some'/,
    );
  });
});
