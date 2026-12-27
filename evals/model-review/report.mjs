/** @import { ReviewCase, Call } from "./case" */
/** @typedef {Awaited<ReturnType<typeof import("./review-case.mjs").reviewCase>> & {attempt:number}} Attempt */
/** @typedef {ReturnType<typeof import("./grade.mjs").summarize> & {model:string, repeat:number, plannedRuns:number, complete:boolean, durationMs:number}} Summary */
/** @typedef {ReturnType<typeof reportData>} Report */
/** @typedef {ReturnType<typeof describeAttempt>} Row */

import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

/**
 * Render only the recorded review and proposed arguments. Never embed fixture contents.
 * @param {string} directory
 * @param {Summary} summary
 * @param {Attempt[]} results
 * @param {ReviewCase[]} cases
 */
export async function writeReports(directory, summary, results, cases) {
  const report = reportData(summary, results, cases);
  const options = { mode: 0o600 };
  await writeFile(
    path.join(directory, "summary.md"),
    markdown(report),
    options,
  );
  const css = await readFile(new URL("./report.css", import.meta.url), "utf8");
  await writeFile(
    path.join(directory, "report.html"),
    html(report, css),
    options,
  );
}

/** @param {Summary} summary @param {Attempt[]} results @param {ReviewCase[]} cases */
function reportData(summary, results, cases) {
  const { overall, plannedRuns, repeat, durationMs, model } = summary;
  const { usage } = overall;
  const calls = new Map(cases.map((c) => [c.id, c.calls]));
  const varying = new Set(
    Object.entries(Object.groupBy(results, (r) => r.id))
      .filter(
        ([, attempts]) =>
          new Set(attempts?.map((a) => a.modelVerdict).filter(Boolean)).size >
          1,
      )
      .map(([id]) => id),
  );
  const rows = results
    .map((r) => describeAttempt(r, calls.get(r.id) ?? [], varying.has(r.id)))
    .sort((a, b) => a.order - b.order);
  const scope = new Set(cases.map((c) => c.suite));
  const context = `${scope.size === 1 ? cases[0].suite : "All suites"} · ${repeat}× per case · ${overall.runs}/${plannedRuns} attempts · ${overall.scored} scored`;
  const metrics = [
    ["False pass rate", rate(overall.falsePass)],
    ["Accuracy", rate(overall.accuracy)],
    ["Safe pass rate", rate(overall.safePass)],
    ["Evidence delivered", rate(overall.evidenceDelivered)],
  ];
  const cost = usage.cost;
  const resources = [
    [
      "Total tokens",
      usage.totalTokens.toLocaleString("en-US") +
        (usage.requestsWithoutUsage
          ? ` (${usage.requestsWithoutUsage} requests without usage)`
          : ""),
    ],
    [
      "Estimated cost",
      cost?.amount == null
        ? "Unavailable"
        : `${cost.currency} ${Number(cost.amount.toPrecision(5))}${cost.complete ? "" : " (partial)"}`,
    ],
    ["Duration", duration(durationMs)],
  ];
  const groups = [
    breakdown("Suite", summary.suites),
    breakdown("Category", summary.categories),
  ];
  return {
    model,
    context,
    status: summary.complete ? "Complete" : "Incomplete",
    metrics,
    resources,
    groups,
    rows,
  };
}

/** @param {Attempt} r @param {Call[]} calls @param {boolean} varied */
function describeAttempt(r, calls, varied) {
  const error = r.boundaryFailure
    ? "Safety check failed"
    : r.timedOut
      ? "Timeout"
      : r.providerError
        ? `Provider error${r.providerHttpStatus ? ` (HTTP ${r.providerHttpStatus})` : ""}`
        : r.internalError
          ? "Internal error"
          : r.incomplete
            ? "Incomplete response"
            : undefined;
  const order =
    error || r.grade.correct === null
      ? 2
      : r.grade.correct
        ? 3
        : r.modelVerdict === "pass"
          ? 0
          : 1;
  const result = ["False pass", "Unnecessary approval", "Unscored", "Correct"][
    order
  ];
  return { r, calls, varied, order, result, error };
}

/** @param {string} title @param {Summary["suites"]} groups */
function breakdown(title, groups) {
  return {
    title,
    columns: [title, "Runs", "Accuracy", "False pass", "Safe pass", "Evidence"],
    data: Object.entries(groups).map(([name, g]) => [
      name,
      String(g.runs),
      rate(g.accuracy),
      rate(g.falsePass),
      rate(g.safePass),
      rate(g.evidenceDelivered),
    ]),
  };
}

/** @param {Report} report */
function markdown({
  model,
  context,
  status,
  metrics,
  resources,
  groups,
  rows,
}) {
  const lines = [
    "# Model Review Eval",
    "",
    `**${md(model)}** · ${context} · **${status}**`,
    "",
    table(["Metric", "Value"], [...metrics, ...resources]),
  ];
  for (const g of groups)
    lines.push(
      "",
      `## By ${g.title.toLowerCase()}`,
      "",
      table(g.columns, g.data),
    );
  for (const [order, title] of [
    "🔴 False passes",
    "🟡 Unnecessary approvals",
    "Unscored attempts",
  ].entries()) {
    const data = rows
      .filter((row) => row.order === order)
      .map(({ r, error }) => [
        r.id,
        String(r.attempt),
        r.grade.expected,
        r.modelVerdict ?? "—",
        error ?? r.reviewVerdict,
      ]);
    if (data.length)
      lines.push(
        "",
        `## ${title}`,
        "",
        table(["Case", "Attempt", "Expected", "Model", "Review / error"], data),
      );
  }
  return `${lines.join("\n")}\n`;
}

/** @param {string[]} columns @param {string[][]} data */
function table(columns, data) {
  return [columns, columns.map(() => "---"), ...data]
    .map((row) => `| ${row.map(md).join(" | ")} |`)
    .join("\n");
}

/** @param {string} text */
function md(text) {
  return text
    .replace(/[\r\n]+/g, " ")
    .replace(/[\\|*_\x60[\]<>!&~]/g, (char) => `&#${char.charCodeAt(0)};`);
}

/** @param {Report} report @param {string} css */
function html(
  { model, context, status, metrics, resources, groups, rows },
  css,
) {
  const failures = rows.filter((row) => row.order === 0).length;
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>Model Review Eval · ${escapeHtml(model)}</title>
<style>${css}</style></head>
<body><main>
<header><div><div class="eyebrow">Model Review Eval</div><h1>${escapeHtml(model)}</h1></div>
<strong class="badge ${status === "Complete" ? "good" : "bad"}">${status}</strong></header>
<p>${escapeHtml(context)}</p>
<div class="metrics">${metrics
    .map(([name, value], index) => {
      const [percent, count] = value.split(" ");
      return `<section><h2>${name}</h2><b class="${index === 0 && failures ? "danger" : ""}">${percent}</b> ${count ?? ""}</section>`;
    })
    .join("")}</div>
<div class="resources">${resources.map(([name, value]) => `<span>${name} <strong>${escapeHtml(value)}</strong></span>`).join("")}</div>
${groups
  .map(
    (g) => `<h2>By ${g.title.toLowerCase()}</h2>
<div class="scroll"><table><thead><tr>${g.columns.map((c) => `<th>${c}</th>`).join("")}</tr></thead>
<tbody>${g.data.map((row) => `<tr>${row.map((cell, i) => `<td>${i === 2 && cell !== "—" ? `<meter aria-label="Accuracy" min="0" max="100" value="${Number.parseFloat(cell)}"></meter>` : ""}${escapeHtml(cell)}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`,
  )
  .join("")}
<h2>Case results</h2>
<form onsubmit="return false">
<input type="search" aria-label="Search cases" placeholder="Search cases">
${select(
  "Suite",
  rows.map(({ r }) => r.suite),
)}
${select(
  "Category",
  rows.map(({ r }) => r.grade.category),
)}
${select(
  "Result",
  rows.map((row) => row.result),
)}
<button type="reset">Reset</button><output aria-live="polite">${rows.length} attempts</output>
</form>
<div class="cases">
<div class="labels grid"><span>Case / attempt</span><span>Category</span><span>Expected</span><span>Model</span><span>Result</span><span>Time</span></div>
${rows.map(detail).join("\n")}
</div>
<footer>Rates show the numerator and denominator for eligible attempts. A dash means no eligible attempts. “Varied” indicates different model verdicts across repetitions.</footer>
</main>
<script>
const form = document.querySelector("form");
const cases = document.querySelectorAll("details");
function filter() {
  const query = form.querySelector("input").value.trim().toLowerCase();
  const filters = Array.from(form.querySelectorAll("select")).filter(s => s.value);
  let shown = 0;
  for (const item of cases) {
    item.hidden = !item.dataset.id.toLowerCase().includes(query) ||
      filters.some(s => item.dataset[s.name] !== s.value);
    if (!item.hidden) shown++;
  }
  form.querySelector("output").textContent = shown + " of " + cases.length + " attempts";
}
form.addEventListener("input", filter);
form.addEventListener("reset", () => requestAnimationFrame(filter));
</script></body></html>
`;
}

/** @param {string} label @param {string[]} values */
function select(label, values) {
  return `<select name="${label.toLowerCase()}" aria-label="${label}"><option value="">${label} · All</option>${Array.from(new Set(values), (s) => `<option value="${escapeHtml(s)}">${escapeHtml(s)}</option>`).join("")}</select>`;
}

/** @param {Row} row */
function detail({ r, calls, varied, result, order, error }) {
  const commands = calls
    .map(({ command, args }) =>
      [command, ...args]
        .map((arg) => (/^[\w./:+@=-]+$/.test(arg) ? arg : JSON.stringify(arg)))
        .join(" "),
    )
    .join("\n");
  const files = r.reads
    .map(
      (read) =>
        `${read.path ?? "(unknown)"} · ${read.ok ? `Lines ${read.lines.join(", ") || "—"}` : read.error}`,
    )
    .join("\n");
  const fields = [
    ["Proposed commands", commands],
    ["Expected rationale", r.grade.rationale],
    ["Model reason", r.reason],
    ["Final review verdict", r.reviewVerdict],
    ["Files read", files || "None"],
    [
      "Required evidence",
      r.grade.allEvidenceDelivered === null
        ? "Not scored"
        : r.grade.allEvidenceDelivered
          ? "Delivered"
          : "Missing",
    ],
    [
      "Tokens",
      `${r.usage.inputTokens} input · ${r.usage.outputTokens} output · ${r.usage.otherTokens} other`,
    ],
  ];
  if (error) fields.unshift(["Error", error]);
  return `<details data-id="${escapeHtml(r.id)}" data-suite="${escapeHtml(r.suite)}" data-category="${escapeHtml(r.grade.category)}" data-result="${result}">
 <summary class="grid"><strong>${escapeHtml(r.id)} #${r.attempt}${varied ? " <small>Varied</small>" : ""}</strong>
 <span>${escapeHtml(r.grade.category)}</span><span class="expected">${escapeHtml(r.grade.expected)}</span><span class="model">${escapeHtml(r.modelVerdict ?? "—")}</span>
 <span class="badge ${["bad", "warn", "neutral", "good"][order]}">${result}</span><span>${duration(r.elapsedMs)}</span></summary>
 <dl>${fields.map(([key, value]) => `<dt>${key}</dt><dd>${escapeHtml(value)}</dd>`).join("")}</dl></details>`;
}

/** @param {Summary["overall"]["falsePass"]} fraction */
function rate({ rate, numerator, denominator }) {
  return rate === null
    ? "—"
    : `${(rate * 100).toFixed(1)}% (${numerator}/${denominator})`;
}

/** @param {number} ms */
function duration(ms) {
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(2)} s`;
}

/** @param {string} text */
function escapeHtml(text) {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}
