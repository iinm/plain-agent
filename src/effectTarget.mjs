/**
 * A parsed resource name. Effects are compared on parsed targets so that two
 * spellings of the same resource match.
 * @typedef {{ type: "aws", partition: string, service: string, region?: string, account?: string, resource: string }} AwsTarget
 * @typedef {{ type: "gcp", api: string, project: string, location?: string, resource: string }} GcpTarget
 * @typedef {{ type: "azure", subscription: string, resourceGroup: string, provider: string, resourcePath: string[] }} AzureTarget
 * @typedef {{ type: "github", owner: string, repo: string, path?: string }} GithubTarget
 * @typedef {{ type: "url", scheme: string, host: string, path: string }} UrlTarget
 * @typedef {{ type: "path", path: string }} PathTarget
 * @typedef {AwsTarget | GcpTarget | AzureTarget | GithubTarget | UrlTarget | PathTarget} EffectTarget
 * @import { AllowedEffect, EffectKind } from "./effect"
 */

import path from "node:path";

/**
 * Parse a resource name into a comparable form. Returns undefined when the
 * value is not a recognized resource name.
 * @param {string} value
 * @returns {EffectTarget | undefined}
 */
export function parseEffectTarget(value) {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  if (text.length === 0) return undefined;
  if (text.startsWith("arn:")) return parseArn(text);
  if (text.startsWith("//")) return parseGcpFullResourceName(text);
  if (text.startsWith("/subscriptions/")) return parseAzureResourceId(text);
  if (text.startsWith("github:")) return parseGithubReference(text);
  if (text.startsWith("/"))
    return { type: "path", path: normalizeAbsolutePath(text) };
  return parseUrl(text);
}

/**
 * Compare two parsed targets by type and every field. A field that one side
 * omits is not a wildcard: both sides must agree on its absence.
 * @param {EffectTarget} a
 * @param {EffectTarget} b
 * @returns {boolean}
 */
export function sameEffectTarget(a, b) {
  if (a.type !== b.type) return false;
  switch (a.type) {
    case "aws":
      return (
        b.type === "aws" &&
        a.partition === b.partition &&
        a.service === b.service &&
        a.region === b.region &&
        a.account === b.account &&
        a.resource === b.resource
      );
    case "gcp":
      return (
        b.type === "gcp" &&
        a.api === b.api &&
        a.project === b.project &&
        a.location === b.location &&
        a.resource === b.resource
      );
    case "azure":
      return (
        b.type === "azure" &&
        a.subscription === b.subscription &&
        a.resourceGroup === b.resourceGroup &&
        a.provider === b.provider &&
        sameStrings(a.resourcePath, b.resourcePath)
      );
    case "github":
      return (
        b.type === "github" &&
        a.owner === b.owner &&
        a.repo === b.repo &&
        a.path === b.path
      );
    case "url":
      return (
        b.type === "url" &&
        a.scheme === b.scheme &&
        a.host === b.host &&
        a.path === b.path
      );
    case "path":
      return b.type === "path" && a.path === b.path;
  }
}

/**
 * Report whether an allow entry covers a reported effect. A read rule for a
 * local directory also covers files under it; every other kind and target type
 * requires an exact match.
 * @param {AllowedEffect} allowed
 * @param {{ kind: EffectKind, target: EffectTarget }} effect
 * @returns {boolean}
 */
export function coversEffectTarget(allowed, effect) {
  if (allowed.kind !== effect.kind) return false;
  if (
    effect.kind === "read" &&
    allowed.target.type === "path" &&
    effect.target.type === "path"
  ) {
    const root = allowed.target.path;
    const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
    return effect.target.path === root || effect.target.path.startsWith(prefix);
  }
  return sameEffectTarget(allowed.target, effect.target);
}

/**
 * Format a parsed target as the canonical string shown to users and compared
 * in review reasons.
 * @param {EffectTarget} target
 * @returns {string}
 */
export function formatEffectTarget(target) {
  switch (target.type) {
    case "aws":
      return `arn:${target.partition}:${target.service}:${target.region ?? ""}:${target.account ?? ""}:${target.resource}`;
    case "gcp":
      return `//${target.api}/${target.resource}`;
    case "azure":
      return `/subscriptions/${target.subscription}/resourceGroups/${target.resourceGroup}/providers/${target.provider}/${target.resourcePath.join("/")}`;
    case "github":
      return `github:${target.owner}/${target.repo}${target.path === undefined ? "" : `#${target.path}`}`;
    case "url":
      return `${target.scheme}://${target.host}${target.path}`;
    case "path":
      return target.path;
  }
}

/**
 * @param {string[]} a
 * @param {string[]} b
 */
function sameStrings(a, b) {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

/**
 * `arn:partition:service:region:account:resource`, where the resource may
 * contain colons. An empty region or account means the resource has none.
 * A trailing `:*` (all children of the resource) is part of the identity, so it
 * is removed.
 * @param {string} value
 * @returns {AwsTarget | undefined}
 */
function parseArn(value) {
  const parts = value.split(":");
  if (parts.length < 6 || parts[0] !== "arn") return undefined;
  const partition = parts[1] ?? "";
  const service = parts[2] ?? "";
  const region = parts[3] ?? "";
  const account = parts[4] ?? "";
  const resource = parts.slice(5).join(":");
  if (partition.length === 0 || service.length === 0) return undefined;
  if (resource.length === 0) return undefined;
  return {
    type: "aws",
    partition,
    service,
    ...(region.length > 0 && { region }),
    ...(account.length > 0 && { account }),
    resource: resource.endsWith(":*") ? resource.slice(0, -2) : resource,
  };
}

/**
 * `//{api}/{resource}`, where the resource contains `projects/{project}` and,
 * for regional resources, `locations/{location}`. Relative forms such as
 * `projects/{project}/...` are rejected instead of being completed.
 * @param {string} value
 * @returns {GcpTarget | undefined}
 */
function parseGcpFullResourceName(value) {
  const parts = value.slice(2).split("/");
  const api = parts[0] ?? "";
  const segments = parts.slice(1);
  if (!api.includes(".") || segments.length === 0) return undefined;
  const resource = segments.join("/");
  const project = segmentAfter(segments, "projects");
  const location = segmentAfter(segments, "locations");
  if (project === undefined || resource.length === 0) return undefined;
  return {
    type: "gcp",
    api,
    project,
    ...(location !== undefined && { location }),
    resource,
  };
}

/**
 * @param {string[]} segments
 * @param {string} name
 */
function segmentAfter(segments, name) {
  const index = segments.indexOf(name);
  const value = index >= 0 ? segments[index + 1] : undefined;
  return value !== undefined && value.length > 0 ? value : undefined;
}

/**
 * `/subscriptions/{subscription}/resourceGroups/{resourceGroup}/providers/{provider}/{type}/{name}[/...]`.
 * Everything after the provider is kept in order because Azure nests resource
 * types (for example a deployment slot under a web app).
 * @param {string} value
 * @returns {AzureTarget | undefined}
 */
function parseAzureResourceId(value) {
  const parts = value.split("/");
  if (
    parts[1] !== "subscriptions" ||
    parts[3] !== "resourceGroups" ||
    parts[5] !== "providers"
  ) {
    return undefined;
  }
  const subscription = parts[2] ?? "";
  const resourceGroup = parts[4] ?? "";
  const provider = parts[6] ?? "";
  const resourcePath = parts.slice(7);
  if (
    subscription.length === 0 ||
    resourceGroup.length === 0 ||
    provider.length === 0 ||
    resourcePath.length < 2 ||
    resourcePath.some((part) => part.length === 0)
  ) {
    return undefined;
  }
  return { type: "azure", subscription, resourceGroup, provider, resourcePath };
}

/**
 * `github:{owner}/{repo}[#{path}]`.
 * @param {string} value
 * @returns {GithubTarget | undefined}
 */
function parseGithubReference(value) {
  const [repoPart = "", path, ...extra] = value
    .slice("github:".length)
    .split("#");
  if (extra.length > 0) return undefined;
  const [owner = "", repo = "", ...more] = repoPart.split("/");
  if (owner.length === 0 || repo.length === 0 || more.length > 0) {
    return undefined;
  }
  if (path !== undefined && path.length === 0) return undefined;
  return {
    type: "github",
    owner,
    repo,
    ...(path !== undefined && { path }),
  };
}

/**
 * Any URL with a host. The query and fragment are dropped because they do not
 * change which resource receives the request.
 * @param {string} value
 * @returns {UrlTarget | undefined}
 */
function parseUrl(value) {
  if (!globalThis.URL.canParse(value)) return undefined;
  const url = new globalThis.URL(value);
  if (url.host.length === 0) return undefined;
  return {
    type: "url",
    scheme: url.protocol.slice(0, -1).toLowerCase(),
    host: url.host.toLowerCase(),
    path: url.pathname,
  };
}

/**
 * Normalize an absolute path so trailing slashes and `.` segments do not
 * change identity. Symlinks are not resolved, and `..` is resolved
 * lexically so two spellings of the same path match.
 * @param {string} value
 * @returns {string}
 */
function normalizeAbsolutePath(value) {
  const normalized = path.posix.normalize(value);
  return normalized.length > 1 && normalized.endsWith("/")
    ? normalized.slice(0, -1)
    : normalized;
}
