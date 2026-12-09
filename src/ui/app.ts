/// <reference lib="dom" />
// alleval dashboard: hash routes #/, #/e/<name>, #/r/<id>[?row=<rowid>] over the read-only JSON API.
import { compare, rowFails, toBaseline } from "../compare.ts";
import type { Baseline, RowResult, Run, Score, TraceEvent } from "../types.ts";
import type { ExperimentInfo, RunMeta } from "./server.ts";

// Every interpolation is escaped unless it is already Html.
class Html {
  constructor(readonly s: string) {}
}
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const val = (x: unknown): string =>
  x instanceof Html ? x.s : Array.isArray(x) ? x.map(val).join("") : x == null || x === false ? "" : esc(String(x));
const html = (strs: TemplateStringsArray, ...vals: unknown[]) => new Html(strs.reduce((o, s, i) => o + val(vals[i - 1]) + s));

async function get<T>(path: string): Promise<T> {
  const r = await fetch(path);
  if (!r.ok) throw new Error(((await r.json().catch(() => null)) as { error?: string } | null)?.error ?? r.statusText);
  return r.json() as Promise<T>;
}

const f2 = (n: number | null | undefined) => (n == null ? "–" : n.toFixed(2));
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
function ago(iso: string): string {
  const s = (Date.now() - Date.parse(iso)) / 1000;
  if (s < 45) return "just now";
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}
const stamp = (iso: string) => new Date(iso).toLocaleString();
const ms = (n: number) => (n < 1000 ? `${Math.round(n)} ms` : n < 60_000 ? `${(n / 1000).toFixed(1)} s` : `${Math.floor(n / 60_000)}m ${Math.round((n % 60_000) / 1000)}s`);
const time = (iso: string) => html`<time datetime="${iso}" title="${stamp(iso)}">${ago(iso)}</time>`;
const wbr = (name: string) => new Html(esc(name).replaceAll("-", "-<wbr>"));
const pretty = (x: unknown) => (typeof x === "string" ? x : JSON.stringify(x, null, 2));
const git = (g: Run["git"]) =>
  g.sha
    ? html`<span class="mono" title="${g.sha}">${g.sha.slice(0, 7)}</span>${g.dirty ? html` <span class="tag" title="uncommitted changes when the run started">dirty</span>` : ""}`
    : html`<span class="muted">no git</span>`;
const partialTag = html` <span class="tag" title="filtered to a subset of rows">partial</span>`;
const flakyTag = (r: RowResult) => (r.flaky ? html` <span class="tag" title="trials disagree on pass/fail">flaky</span>` : "");

// Status always shows icon + label, never color alone.
const STATES: Record<string, [string, string]> = {
  passed: ["good", "✓"], passing: ["good", "✓"], failed: ["bad", "✕"], failing: ["bad", "✕"], crashed: ["bad", "✕"],
  error: ["warn", "!"], errored: ["warn", "!"], running: ["run", ""],
};
const badge = (state: string) => html`<span class="badge ${STATES[state]?.[0]}"><i aria-hidden="true">${STATES[state]?.[1]}</i>${state}</span>`;
const runState = (r: { status: string; verdict?: string | null; summary?: { verdict: string } }) =>
  r.status === "finished" ? (r.verdict ?? r.summary?.verdict ?? "error") : r.status;
const rowState = (r: RowResult) => {
  if (r.error !== undefined || Object.values(r.scores).some((x) => x.error)) return "errored";
  return rowFails(r) ? "failing" : "passing";
};
function chip(ev: string, s: Score | undefined) {
  if (!s) return html`<span class="chip">–</span>`;
  const [cls, label] = s.error ? ["warn", "err"] : s.score === null ? ["skip", "skip"] : [s.score >= 1 ? "good" : s.score <= 0 ? "bad" : "mid", f2(s.score)];
  return html`<span class="chip ${cls}" title="${ev}: ${s.reason ?? label}">${label}</span>`;
}

// Charts: hand-written SVG on a fixed 0..1 score axis.
function sparkline(values: number[]) {
  if (!values.length) return html`<span class="muted">–</span>`;
  const W = 96, H = 24, p = 4, last = values.length - 1;
  const x = (i: number) => (last ? p + (i * (W - 2 * p)) / last : W / 2);
  const y = (v: number) => p + (1 - v) * (H - 2 * p);
  const d = values.map((v, i) => `${i ? "L" : "M"}${x(i).toFixed(1)} ${y(v).toFixed(1)}`).join("");
  return html`<svg class="spark" width="${W}" height="${H}" role="img" aria-label="overall of last ${values.length} full runs: ${values.map((v) => v.toFixed(2)).join(", ")}"><path d="${d}"/><circle cx="${x(last)}" cy="${y(values[last]!)}" r="3.5"/></svg>`;
}

// Percent x coordinates let the SVG fill its card with no JS measuring; native <title> is the tooltip.
function trendChart(pts: RunMeta[]) {
  const n = pts.length, top = 12, bot = 172;
  const x = (i: number) => (n === 1 ? 50 : 2 + (i * 96) / (n - 1));
  const y = (v: number) => bot - v * (bot - top);
  // Ordinal axis: runs are evenly spaced, so label run order, not clock time (gaps between runs vary wildly).
  const every = Math.ceil(n / 8); // ponytail: at most ~8 "#N" labels by count, not measured; fine down to ~400px wide
  const ticks = pts.map((_, i) => i).filter((i) => (n - 1 - i) % every === 0);
  return html`<div class="chart"><div class="yaxis">${[1, 0.75, 0.5, 0.25, 0].map((v) => html`<span style="top:${y(v)}px">${v.toFixed(2)}</span>`)}</div>
    <svg width="100%" height="196" role="img" aria-label="overall score of ${plural(n, "full run")} by run order, oldest to newest; values are in the runs table">
    ${[0, 0.25, 0.5, 0.75, 1].map((v) => html`<line class="${v ? "grid" : "axis"}" x1="0" x2="100%" y1="${y(v)}" y2="${y(v)}"/>`)}
    ${ticks.map((i) => html`<text class="tick" x="${x(i)}%" y="192" text-anchor="middle">#${i + 1}</text>`)}
    ${pts.slice(1).map((p, i) => html`<line class="line" x1="${x(i)}%" y1="${y(pts[i]!.overall!)}" x2="${x(i + 1)}%" y2="${y(p.overall!)}"/>`)}
    ${pts.map((p, i) => html`<a href="#/r/${p.id}"><title>#${i + 1} ${p.id}
${stamp(p.startedAt)}
overall ${f2(p.overall)}, ${runState(p)}</title>
      <rect class="hit" x="${x(i) - 48 / n}%" width="${96 / n}%" y="0" height="${bot}"/><line class="cross" x1="${x(i)}%" x2="${x(i)}%" y1="${top}" y2="${bot}"/>
      <circle class="dot" cx="${x(i)}%" cy="${y(p.overall!)}" r="4"/></a>`)}</svg>
    <p class="xcap">Run number, #1 = oldest. Evenly spaced regardless of time between runs; hover a point for its run and time, click to open it.</p></div>`;
}

type View = { crumbs: Html; body: Html; live: boolean };
const card = (title: string, sub: Html | string, body: Html) =>
  html`<section class="card"><header><h2>${title}</h2><span class="muted">${sub}</span></header>${body}</section>`;
const stat = (label: string, v: unknown, cls = "", tip = "") => html`<div class="stat" title="${tip}"><span>${label}</span><b class="${cls}">${v}</b></div>`;
const empty = (title: string, body: Html) => html`<div class="empty"><h2>${title}</h2><p>${body}</p></div>`;

async function home(): Promise<View> {
  const data = await get<{ root: string; hasEvals: boolean; experiments: ExperimentInfo[] }>("/api/experiments");
  const crumbs = html`<span>Experiments</span>`;
  if (!data.experiments.length) {
    return { crumbs, live: false, body: empty("No experiments yet", html`${data.hasEvals ? "" : html`No <code>evals/</code> directory under <code>${data.root}</code>. `}Ask your coding agent to "set up evals for this agent using alleval and run them", or write <code>evals/&lt;name&gt;.eval.ts</code> and run <code>alleval run &lt;name&gt;</code>.`) };
  }
  const rows = data.experiments.map((e) => {
    const l = e.latest, href = `#/e/${encodeURIComponent(e.name)}`;
    return html`<tr data-href="${href}">
      <td><a href="${href}" class="strong">${e.name}</a>${e.hasEval ? "" : html` <span class="tag" title="evals/${e.name}.eval.ts no longer exists">eval file missing</span>`}</td>
      <td>${l ? badge(runState(l)) : html`<span class="muted">no runs</span>`}</td>
      <td class="num strong">${f2(l?.overall)}</td><td>${sparkline(e.trend)}</td>
      <td class="num">${e.runs}</td><td class="num muted">${l ? time(l.startedAt) : "–"}</td></tr>`;
  });
  const latest = data.experiments.flatMap((e) => (e.latest && e.latest.status !== "running" ? [runState(e.latest)] : []));
  const n = (...v: string[]) => latest.filter((x) => v.includes(x)).length;
  const reg = data.experiments.filter((e) => e.regressed !== null), regN = reg.reduce((a, e) => a + e.regressed!, 0);
  const last = data.experiments.map((e) => e.latest?.startedAt ?? "").sort().at(-1);
  const stats = html`<div class="stats">${stat("Experiments", data.experiments.length)}
    ${stat("Passing", n("passed"), "", "experiments whose latest run passed")}
    ${stat("Failing", n("failed"), n("failed") ? "bad-ink" : "", "experiments whose latest run failed")}
    ${stat("Errored", n("error", "crashed"), n("error", "crashed") ? "warn-ink" : "", "experiments whose latest run errored or crashed")}
    ${reg.length ? stat("Regressed rows", regN, regN ? "bad-ink" : "", "rows that pass in the saved baseline but fail in the latest run, summed over experiments with a baseline") : ""}
    ${stat("Last run", last ? time(last) : "–")}</div>`;
  return {
    crumbs,
    live: data.experiments.some((e) => e.latest?.status === "running"),
    body: html`${stats}${card("Experiments", html`<span class="mono">${data.root}</span>`, html`<div class="scroll"><table class="click">
      <thead><tr><th>Experiment</th><th>Latest</th><th class="num">Overall</th><th>Trend</th><th class="num">Runs</th><th class="num">Last run</th></tr></thead>
      <tbody>${rows}</tbody></table></div>`)}`,
  };
}

async function experiment(name: string): Promise<View> {
  const runs = await get<RunMeta[]>(`/api/runs?experiment=${encodeURIComponent(name)}`);
  const crumbs = html`<a href="#/">Experiments</a><span>${name}</span>`;
  const head = html`<div class="title"><h1>${name}</h1><span class="muted">${plural(runs.length, "run")}</span></div>`;
  if (!runs.length) return { crumbs, live: false, body: html`${head}${empty("No runs yet", html`Run <code>alleval run ${name}</code>, or ask your coding agent to run the evals.`)}` };
  const evs = [...new Set(runs.flatMap((r) => Object.keys(r.evaluators)))];
  const pts = runs.filter((r) => r.status === "finished" && !r.partial && r.overall !== null).reverse();
  const rows = runs.map((r) => html`<tr data-href="#/r/${r.id}">
    <td class="muted nowrap">${time(r.startedAt)}</td>
    <td class="nowrap"><a class="mono" href="#/r/${r.id}">${r.id}</a>${r.partial ? partialTag : ""}</td>
    <td class="nowrap">${git(r.git)}</td><td>${badge(runState(r))}</td>
    <td class="num strong">${f2(r.overall)}</td>${evs.map((e) => html`<td class="num">${f2(r.evaluators[e])}</td>`)}
    <td class="num">${r.rowsDone === r.rowsTotal ? r.rowsTotal : `${r.rowsDone}/${r.rowsTotal}`}</td></tr>`);
  return {
    crumbs,
    live: runs.some((r) => r.status === "running"),
    body: html`${head}${pts.length ? card("Overall score", `${plural(pts.length, "full run")}, oldest to newest. Partial and unfinished runs are left out.`, trendChart(pts)) : ""}
      ${card("Runs", "Newest first. Evaluator columns are means.", html`<div class="scroll"><table class="click">
      <thead><tr><th>Started</th><th>Run</th><th>Git</th><th>Verdict</th><th class="num">Overall</th>${evs.map((e) => html`<th class="num ev">${wbr(e)}</th>`)}<th class="num">Rows</th></tr></thead>
      <tbody>${rows}</tbody></table></div>`)}`,
  };
}

let rowFilter = "all", filterFor = "";
async function runView(id: string, rowId: string | null): Promise<View> {
  const run = await get<Run>(`/api/runs/${encodeURIComponent(id)}`);
  if (filterFor !== id) [rowFilter, filterFor] = ["all", id];
  const list = await get<RunMeta[]>(`/api/runs?experiment=${encodeURIComponent(run.experiment)}`);
  const prevId = list.find((r) => r.id < run.id && r.status === "finished" && !r.partial)?.id;
  const prev = prevId ? await get<Run>(`/api/runs/${prevId}`) : undefined;
  // A saved baseline replaces the previous full run as the comparison point.
  const saved = await get<Baseline | null>(`/api/baseline?experiment=${encodeURIComponent(run.experiment)}`);
  const base = saved ?? (prev && toBaseline(prev, prev.startedAt));
  const diff = base && compare(base, run);
  const s = run.summary, evs = s ? Object.keys(s.evaluators) : [...new Set(run.rows.flatMap((r) => Object.keys(r.scores)))];
  const dur = Date.parse(run.finishedAt ?? new Date().toISOString()) - Date.parse(run.startedAt);
  const crumbs = html`<a href="#/">Experiments</a><a href="#/e/${encodeURIComponent(run.experiment)}">${run.experiment}</a><span class="mono">${run.id}</span>`;

  const header = html`<div class="title"><h1 class="mono">${run.id}</h1>${badge(runState(run))}${run.partial ? partialTag : ""}</div>
    <div class="stats">${stat("Overall", f2(s?.overall), "big")}${stat("Rows", run.rows.length === run.rowsTotal ? run.rowsTotal : `${run.rows.length} / ${run.rowsTotal}`)}
    ${stat("Duration", ms(dur))}${stat("Started", time(run.startedAt))}${stat("Git", git(run.git))}</div>
    ${run.status === "running" ? html`<progress value="${run.rows.length}" max="${run.rowsTotal}" aria-label="rows done"></progress>` : ""}
    ${run.status === "crashed" ? html`<div class="alert"><b>Run crashed</b><pre>${run.error ?? "the run process exited before finishing"}</pre></div>` : ""}
    ${s?.reasons.length ? html`<ul class="alert ${s.verdict === "failed" ? "" : "warn"}">${s.reasons.map((r) => html`<li>${r}</li>`)}</ul>` : ""}`;

  const evTable = !s ? "" : card("Evaluators", base ? "Mean over scored rows" : "Mean over scored rows. No earlier full run to compare with.", html`<div class="scroll"><table>
    <thead><tr><th>Evaluator</th><th>Mean</th><th class="num">Scored</th><th class="num">Skipped</th><th class="num">Errors</th>${diff ? html`<th class="num">${saved ? "Δ baseline" : "Δ prev"}</th>` : ""}</tr></thead>
    <tbody>${evs.map((e) => {
      const x = s.evaluators[e]!, d = diff ? diff.evaluators[e]?.delta ?? null : null;
      const flat = d === null || Math.abs(d) < 0.005;
      return html`<tr><td class="strong">${e}</td>
        <td><span class="meter"><span class="num strong">${f2(x.mean)}</span><meter min="0" max="1" value="${x.mean ?? 0}"></meter></span></td>
        <td class="num">${x.n}</td><td class="num ${x.skipped ? "" : "muted"}">${x.skipped}</td><td class="num ${x.errors ? "warn-ink strong" : "muted"}">${x.errors}</td>
        ${diff ? html`<td class="num ${flat ? "muted" : d > 0 ? "good-ink" : "bad-ink"}">${flat ? (d === null ? "–" : "0.00") : `${d > 0 ? "+" : "−"}${Math.abs(d).toFixed(2)}`}</td>` : ""}</tr>`;
    })}</tbody></table></div>`);

  const rowHref = (r: string) => `#/r/${run.id}?row=${encodeURIComponent(r)}`;
  let cmp: Html | "" = "";
  if (diff) {
    const byId = new Map(run.rows.map((r) => [r.id, r]));
    const col = (title: string, ids: string[], cls: string) =>
      html`<div class="delta-col"><h3><i class="ldot ${cls}"></i>${title} <span class="muted">${ids.length}</span></h3>${ids.length
        ? html`<ul>${ids.map((id) => html`<li><a class="mono" href="${rowHref(id)}">${id}</a>${badge(rowState(byId.get(id)!))}</li>`)}</ul>`
        : html`<p class="muted">None</p>`}</div>`;
    const id = diff.baseline_run_id;
    cmp = card(saved ? "Compared with baseline" : "Compared with previous full run", html`<a class="mono" href="#/r/${id}">${id}</a> · ${saved ? html`saved ${time(saved.createdAt)}` : time(prev!.startedAt)}`,
      html`<div class="delta">${col("Regressed", diff.regressed, "bad")}${col("Fixed", diff.fixed, "good")}</div>`);
  }

  const counts = { all: run.rows.length, failing: 0, errored: 0, passing: 0 };
  for (const r of run.rows) counts[rowState(r)]++;
  const shown = run.rows.filter((r) => rowFilter === "all" || rowState(r) === rowFilter);
  const rowsCard = card("Rows", `${run.rows.length} of ${run.rowsTotal}${run.status === "running" ? ", updating" : ""}`, html`
    <div class="toolbar"><div class="seg" role="group" aria-label="Filter rows">${(["all", "failing", "errored"] as const).map((f) =>
      html`<button data-filter="${f}" aria-pressed="${rowFilter === f}">${f[0]!.toUpperCase() + f.slice(1)} <span>${counts[f]}</span></button>`)}</div></div>
    <div class="scroll">${shown.length ? html`<table class="click"><thead><tr><th>Row</th><th>Status</th><th>Output</th>${evs.map((e) => html`<th class="ev">${wbr(e)}</th>`)}<th class="num">Time</th></tr></thead>
    <tbody>${shown.map((r) => html`<tr data-href="${rowHref(r.id)}">
      <td class="nowrap"><a class="mono" href="${rowHref(r.id)}">${r.id}</a></td><td class="nowrap">${badge(rowState(r))}${flakyTag(r)}</td>
      <td class="out" title="${r.output ?? r.error}">${r.output ?? html`<span class="warn-ink">${r.error}</span>`}</td>
      ${evs.map((e) => html`<td>${chip(e, r.scores[e])}</td>`)}<td class="num muted">${ms(r.ms)}</td></tr>`)}</tbody></table>`
    : html`<p class="muted pad">${run.rows.length ? "No rows match this filter." : "Waiting for the first row."}</p>`}</div>`);

  const row = run.rows.find((r) => r.id === rowId);
  const close = html`<a class="x" href="#/r/${run.id}" aria-label="Close">×</a>`;
  const drawer = rowId === null ? "" : html`<a class="backdrop" href="#/r/${run.id}" tabindex="-1" aria-hidden="true"></a><aside class="drawer" role="dialog" aria-label="Row ${rowId}">
    ${row ? rowDetail(row, close) : html`<div class="drawer-head"><h2 class="mono">${rowId}</h2>${close}</div><p class="muted pad">This row is not in the run${run.status === "running" ? " yet" : ""}.</p>`}</aside>`;
  return { crumbs, live: run.status === "running", body: html`${header}<div class="grid2">${evTable}${cmp}</div>${rowsCard}${drawer}` };
}

const block = (label: string, x: unknown, cls = "") => html`<section class="field"><h3>${label}</h3><pre class="${cls}">${pretty(x)}</pre></section>`;
function rowDetail(r: RowResult, close: Html): Html {
  const ev = (e: TraceEvent) =>
    e.type === "tool_call"
      ? html`<li><div class="ev-head"><span class="tag">tool</span><b class="mono">${e.name}</b>${e.ms !== undefined ? html`<span class="muted num">${ms(e.ms)}</span>` : ""}</div>
          ${e.input !== undefined ? block("input", e.input) : ""}${e.error !== undefined ? block("error", e.error, "bad-ink") : e.output !== undefined ? block("output", e.output) : ""}</li>`
      : html`<li><div class="ev-head"><span class="tag">${e.role}</span></div><pre>${e.text}</pre></li>`;
  // ponytail: run files hold no row input/expected_output; show them once types.ts stores them per row.
  const trace = (t: TraceEvent[]) => (t.length ? html`<ol class="trace">${t.map(ev)}</ol>` : html`<p class="muted">No trace events.</p>`);
  // With trials, output and trace live per trial; top-level scores are the means.
  const trials = r.trials && html`<section class="field"><h3>Trials <span class="muted">${r.trials.length}</span></h3><ol class="scores">${r.trials.map((t, i) =>
    html`<li><div class="ev-head trial-head"><b>Trial ${i + 1}</b>${Object.entries(t.scores).map(([name, s]) => html`<span>${chip(name, s)} <span class="muted">${name}</span></span>`)}<span class="muted num">${ms(t.ms)}</span></div>
      ${t.output !== null ? html`<pre>${t.output}</pre>` : html`<pre class="warn-ink">${t.error}</pre>`}
      <details><summary>Trace <span class="muted">${plural(t.trace.length, "event")}</span></summary>${trace(t.trace)}</details></li>`)}</ol></section>`;
  return html`<div class="drawer-head"><h2 class="mono">${r.id}</h2>${badge(rowState(r))}${flakyTag(r)}<span class="muted num">${ms(r.ms)}</span>${close}</div>
    <div class="pad">${r.input !== undefined ? block("Input", r.input) : ""}${r.expected_output !== undefined ? block("Expected output", r.expected_output) : ""}${trials ? "" : html`${r.output !== null ? block("Output", r.output) : ""}${r.error !== undefined ? block("Error", r.error, "warn-ink") : ""}`}
    <section class="field"><h3>Scores${trials ? html` <span class="muted">mean of ${r.trials!.length} trials</span>` : ""}</h3><ul class="scores">${Object.entries(r.scores).map(([name, s]) =>
      html`<li><div class="ev-head">${chip(name, s)}<b>${name}</b>${s.model ? html`<span class="muted mono">${s.model}</span>` : ""}</div>${s.reason ? html`<p>${s.reason}</p>` : ""}</li>`)}</ul></section>
    ${trials || html`<section class="field"><h3>Trace <span class="muted">${plural(r.trace.length, "event")}</span></h3>${trace(r.trace)}</section>`}</div>`;
}

const main = document.getElementById("main")!, crumbsEl = document.getElementById("crumbs")!;
let token = 0, timer: ReturnType<typeof setTimeout> | undefined, lastPath = "", lastHash = "";
async function render() {
  const my = ++token;
  clearTimeout(timer);
  const [path = "", qs = ""] = location.hash.slice(1).split("?");
  const [kind, arg] = path.split("/").filter(Boolean).map(decodeURIComponent);
  let v: View;
  try {
    v = kind === "e" && arg ? await experiment(arg) : kind === "r" && arg ? await runView(arg, new URLSearchParams(qs).get("row")) : await home();
  } catch (e) {
    v = { crumbs: html`<a href="#/">Experiments</a>`, live: false, body: empty("Could not load this page", html`${(e as Error).message}`) };
  }
  if (my !== token) return; // a newer navigation won
  const y = scrollY, drawerY = document.querySelector(".drawer")?.scrollTop ?? 0, opened = location.hash !== lastHash;
  crumbsEl.innerHTML = v.crumbs.s;
  main.innerHTML = v.body.s;
  scrollTo(0, path === lastPath ? y : 0);
  const drawer = document.querySelector<HTMLElement>(".drawer");
  document.body.classList.toggle("has-drawer", !!drawer);
  if (drawer && opened) drawer.querySelector<HTMLElement>(".x")?.focus();
  else if (drawer) drawer.scrollTop = drawerY;
  [lastPath, lastHash] = [path, location.hash];
  document.title = `${arg ?? "Experiments"} · alleval`;
  if (v.live) timer = setTimeout(render, 2000);
}

main.addEventListener("click", (e) => {
  const t = e.target as HTMLElement, f = t.closest<HTMLElement>("[data-filter]"), tr = t.closest<HTMLElement>("tr[data-href]");
  if (f) {
    rowFilter = f.dataset.filter!;
    void render();
  } else if (tr && !t.closest("a") && !getSelection()?.toString()) location.hash = tr.dataset.href!;
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && document.querySelector(".drawer")) location.hash = location.hash.replace(/\?.*$/, "");
});
addEventListener("hashchange", render);
render();
