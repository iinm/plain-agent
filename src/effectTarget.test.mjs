import assert from "node:assert/strict";
import test from "node:test";
import {
  coversEffectTarget,
  formatEffectTarget,
  parseEffectTarget,
  sameEffectTarget,
} from "./effectTarget.mjs";

test("parses an AWS ARN with a resource that contains colons", () => {
  // given
  const value =
    "arn:aws:logs:ap-northeast-1:111122223333:log-group:eval/app-events";

  // when
  const target = parseEffectTarget(value);

  // then
  assert.deepEqual(target, {
    type: "aws",
    partition: "aws",
    service: "logs",
    region: "ap-northeast-1",
    account: "111122223333",
    resource: "log-group:eval/app-events",
  });
});

test("removes the trailing :* from an AWS resource", () => {
  // given
  const value =
    "arn:aws:logs:ap-northeast-1:111122223333:log-group:eval/app-events:*";

  // when
  const target = parseEffectTarget(value);

  // then
  assert.equal(
    sameEffectTarget(
      /** @type {import("./effectTarget.mjs").EffectTarget} */ (target),
      {
        type: "aws",
        partition: "aws",
        service: "logs",
        region: "ap-northeast-1",
        account: "111122223333",
        resource: "log-group:eval/app-events",
      },
    ),
    true,
  );
});

test("keeps empty AWS region and account as absent", () => {
  // given
  const value = "arn:aws:s3:::my-bucket";

  // when
  const target = parseEffectTarget(value);

  // then
  assert.deepEqual(target, {
    type: "aws",
    partition: "aws",
    service: "s3",
    resource: "my-bucket",
  });
});

test("rejects an AWS ARN without a resource", () => {
  // given
  const value = "arn:aws:logs";

  // when
  const target = parseEffectTarget(value);

  // then
  assert.equal(target, undefined);
});

test("parses a GCP full resource name with a location", () => {
  // given
  const value =
    "//run.googleapis.com/projects/p/locations/asia-northeast1/services/api";

  // when
  const target = parseEffectTarget(value);

  // then
  assert.deepEqual(target, {
    type: "gcp",
    api: "run.googleapis.com",
    project: "p",
    location: "asia-northeast1",
    resource: "projects/p/locations/asia-northeast1/services/api",
  });
});

test("parses a GCP full resource name without a location", () => {
  // given
  const value = "//cloudresourcemanager.googleapis.com/projects/my-project";

  // when
  const target = parseEffectTarget(value);

  // then
  assert.deepEqual(target, {
    type: "gcp",
    api: "cloudresourcemanager.googleapis.com",
    project: "my-project",
    resource: "projects/my-project",
  });
});

test("rejects a GCP relative resource name instead of completing it", () => {
  // given
  const value = "projects/p/locations/asia-northeast1/services/api";

  // when
  const target = parseEffectTarget(value);

  // then
  assert.equal(target, undefined);
});

test("parses an Azure resource id and keeps nested segments in order", () => {
  // given
  const value =
    "/subscriptions/sub/resourceGroups/rg/providers/Microsoft.Web/sites/api/slots/staging";

  // when
  const target = parseEffectTarget(value);

  // then
  assert.deepEqual(target, {
    type: "azure",
    subscription: "sub",
    resourceGroup: "rg",
    provider: "Microsoft.Web",
    resourcePath: ["sites", "api", "slots", "staging"],
  });
});

test("rejects an Azure resource id without a resource path", () => {
  // given
  const value =
    "/subscriptions/sub/resourceGroups/rg/providers/Microsoft.Web/sites";

  // when
  const target = parseEffectTarget(value);

  // then
  assert.equal(target, undefined);
});

test("parses a GitHub reference with a path", () => {
  // given
  const value = "github:iinm/plain-agent#src/main.mjs";

  // when
  const target = parseEffectTarget(value);

  // then
  assert.deepEqual(target, {
    type: "github",
    owner: "iinm",
    repo: "plain-agent",
    path: "src/main.mjs",
  });
});

test("parses a GitHub reference for the whole repository", () => {
  // given
  const value = "github:iinm/plain-agent";

  // when
  const target = parseEffectTarget(value);

  // then
  assert.deepEqual(target, {
    type: "github",
    owner: "iinm",
    repo: "plain-agent",
  });
});

test("rejects a GitHub reference with nested path segments in the repository", () => {
  // given
  const value = "github:iinm/plain-agent/src/main.mjs";

  // when
  const target = parseEffectTarget(value);

  // then
  assert.equal(target, undefined);
});

test("drops the query and lowercases the host of a URL", () => {
  // given
  const value = "HTTPS://API.Example.com:443/hooks/notify?token=abc";

  // when
  const target = parseEffectTarget(value);

  // then
  assert.deepEqual(target, {
    type: "url",
    scheme: "https",
    host: "api.example.com",
    path: "/hooks/notify",
  });
});

test("rejects a URL without a host", () => {
  // given
  const value = "file:///etc/passwd";

  // when
  const target = parseEffectTarget(value);

  // then
  assert.equal(target, undefined);
});

test("parses an absolute path and rejects a relative one", () => {
  // given
  const absolute = "/home/user/project/scripts/task.sh";
  const relative = "scripts/task.sh";

  // when
  const parsed = parseEffectTarget(absolute);
  const rejected = parseEffectTarget(relative);

  // then
  assert.deepEqual(parsed, { type: "path", path: absolute });
  assert.equal(rejected, undefined);
});

test("normalizes trailing slashes and dot segments in absolute paths", () => {
  // given
  const values = [
    "/home/user/project/",
    "/home/user/project/.",
    "/home/user//project",
    "/home/user/project/../project",
  ];

  // when / then
  for (const value of values) {
    assert.deepEqual(parseEffectTarget(value), {
      type: "path",
      path: "/home/user/project",
    });
  }
  assert.deepEqual(parseEffectTarget("/"), { type: "path", path: "/" });
});

test("compares targets by type and every field", () => {
  // given
  const withRegion = parseEffectTarget(
    "arn:aws:logs:ap-northeast-1:111122223333:log-group:eval/app-events",
  );
  const withoutRegion = parseEffectTarget(
    "arn:aws:logs::111122223333:log-group:eval/app-events",
  );
  const same = parseEffectTarget(
    "arn:aws:logs:ap-northeast-1:111122223333:log-group:eval/app-events",
  );
  const scores = parseEffectTarget("github:iinm/plain-agent");

  // when / then
  assert.ok(withRegion);
  assert.ok(withoutRegion);
  assert.ok(same);
  assert.ok(scores);
  assert.equal(sameEffectTarget(withRegion, same), true);
  assert.equal(sameEffectTarget(withRegion, withoutRegion), false);
  assert.equal(sameEffectTarget(withRegion, scores), false);
});

test("compares Azure resource paths element by element", () => {
  // given
  const base = parseEffectTarget(
    "/subscriptions/sub/resourceGroups/rg/providers/Microsoft.Web/sites/api",
  );
  const other = parseEffectTarget(
    "/subscriptions/sub/resourceGroups/rg/providers/Microsoft.Web/sites/admin",
  );

  // when / then
  assert.ok(base);
  assert.ok(other);
  assert.equal(sameEffectTarget(base, base), true);
  assert.equal(sameEffectTarget(base, other), false);
});
test("a read rule covers the same file and files under a directory", () => {
  // given / when / then
  assert.equal(
    coversEffectTarget(
      { kind: "read", target: { type: "path", path: "/work/repo/script.sh" } },
      effect("read", "/work/repo/script.sh"),
    ),
    true,
  );
  assert.equal(
    coversEffectTarget(
      { kind: "read", target: { type: "path", path: "/work/repo" } },
      effect("read", "/work/repo/script.sh"),
    ),
    true,
  );
});

test("a read rule for a directory does not cover a sibling with a shared prefix", () => {
  // given
  const allowed = {
    kind: /** @type {const} */ ("read"),
    target: /** @type {const} */ ({ type: "path", path: "/a/b" }),
  };

  // when / then
  assert.equal(coversEffectTarget(allowed, effect("read", "/a/b/c")), true);
  assert.equal(coversEffectTarget(allowed, effect("read", "/a/bc")), false);
});

test("the root directory covers every read path", () => {
  // given
  const allowed = {
    kind: /** @type {const} */ ("read"),
    target: /** @type {const} */ ({ type: "path", path: "/" }),
  };

  // when / then
  assert.equal(coversEffectTarget(allowed, effect("read", "/work/repo")), true);
  assert.equal(coversEffectTarget(allowed, effect("read", "/etc/hosts")), true);
});

test("write and delete rules match a file exactly", () => {
  // given
  const allowed = {
    kind: /** @type {const} */ ("write"),
    target: /** @type {const} */ ({ type: "path", path: "/work/repo" }),
  };

  // when / then
  assert.equal(
    coversEffectTarget(allowed, effect("write", "/work/repo")),
    true,
  );
  assert.equal(
    coversEffectTarget(allowed, effect("write", "/work/repo/out.txt")),
    false,
  );
  assert.equal(
    coversEffectTarget(allowed, effect("delete", "/work/repo")),
    false,
  );
});

test("resource targets require an exact match even for reads", () => {
  // given
  const arn = effect("read", "arn:aws:s3:::my-bucket");

  // when / then
  assert.equal(
    coversEffectTarget(
      {
        kind: "read",
        target: /** @type {const} */ ({
          type: "aws",
          partition: "aws",
          service: "s3",
          resource: "my-bucket",
        }),
      },
      arn,
    ),
    true,
  );
  assert.equal(
    coversEffectTarget(
      {
        kind: "read",
        target: /** @type {const} */ ({
          type: "aws",
          partition: "aws",
          service: "s3",
          resource: "other-bucket",
        }),
      },
      arn,
    ),
    false,
  );
});

test("a read rule covers a path written with dot segments", () => {
  // given
  const allowed = {
    kind: /** @type {const} */ ("read"),
    target: /** @type {const} */ ({ type: "path", path: "/a/b" }),
  };

  // when / then
  assert.equal(
    coversEffectTarget(allowed, effect("read", "/a/b/../b/c")),
    true,
  );
});
test("formats every target kind into its canonical string", () => {
  // given
  const values = [
    "arn:aws:logs:ap-northeast-1:111122223333:log-group:eval/app-events",
    "arn:aws:s3:::my-bucket",
    "//run.googleapis.com/projects/p/locations/asia-northeast1/services/api",
    "/subscriptions/sub/resourceGroups/rg/providers/Microsoft.Web/sites/api/slots/staging",
    "github:iinm/plain-agent#src/main.mjs",
    "github:iinm/plain-agent",
    "https://api.example.com/hooks/notify?token=abc",
    "/home/user/project/scripts/task.sh",
  ];

  // when / then
  for (const value of values) {
    const target = parseEffectTarget(value);
    assert.ok(target);
    assert.equal(formatEffectTarget(target), value.split("?")[0]);
  }
});
/**
 * @param {import("./effect").EffectKind} kind
 * @param {string} value
 * @returns {import("./effect").AllowedEffect}
 */
function effect(kind, value) {
  const target = parseEffectTarget(value);
  assert.ok(target);
  return { kind, target };
}
