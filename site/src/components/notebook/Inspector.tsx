"use client";

import { useEffect, useState } from "react";
import posthog, { analyticsEnabled } from "../../lib/posthog";
import {
  type ModelProgress,
  cachedModels,
  errorKind,
  onModelProgress,
} from "../../lib/engine";
import { MODELS, findModel, megabytes } from "../../lib/models";
import {
  type Comparison,
  type Conversion,
  type Facts,
  type LineStatus,
  type Pane,
  PANES,
  type Tab,
  analysisKey,
  analyze,
  isRunning,
  patternLiteral,
  peek,
  useAnswers,
} from "../../lib/notebook";
import { DotGraph } from "../DotGraph";
import { StringsReadout } from "../StringsReadout";
import { capLabel, inputBase, selectChevron } from "../ui/form";
import { Venn } from "./Venn";

export const PATH_ORDERS = ["sweep", "interleave", "shuffled"] as const;
export const CHARACTER_ORDERS = ["ascending", "shuffled"] as const;

export type StringsOptions = {
  offset: number;
  pathOrder: (typeof PATH_ORDERS)[number];
  characterOrder: (typeof CHARACTER_ORDERS)[number];
};

/* How many strings Strings lists at a time. */
export const STRINGS_LIMIT = 12;

export const PANE_LABELS: Record<Pane, string> = {
  facts: "Facts",
  strings: "Strings",
  match: "Match",
  compare: "Compare",
  convert: "Convert",
  rust: "Rust",
};

type InspectorProps = {
  source: string;
  lines: LineStatus[];
  line: LineStatus;
  /* The pane shown; `tab` is the last tab that looks at the line, which the
     Rust pane prints. */
  pane: Pane;
  onPane: (pane: Pane) => void;
  tab: Tab;
  /* The Rust pane's content. */
  rust: React.ReactNode;
  className?: string;
  other: string | null;
  onOther: (name: string) => void;
  format: string;
  onFormat: (format: string) => void;
  inputs: string;
  onInputs: (inputs: string) => void;
  strings: StringsOptions;
  onStrings: (options: StringsOptions) => void;
  onAddLine: (line: string) => void;
};

/* The selected line, looked at one way at a time. Each tab computes its
   answer the first time it is shown for the line, then keeps it. */
export const Inspector = (props: InspectorProps) => {
  const { line, pane, onPane, rust, className = "" } = props;
  const name = line.name ?? `line ${line.line}`;
  const input = line.deps.length === 0 && /^let \w+: Term = /.test(line.rust ?? "");
  return (
    <section aria-label="Inspector" className={`flex flex-col min-w-0 min-h-0 ${className}`}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 px-5 py-3">
        <span className={`font-mono text-sm font-bold ${input ? "text-set-a" : "text-overlap"}`}>
          {name}
        </span>
        <span className={capLabel}>
          {line.error
            ? "ERROR"
            : input
              ? "PATTERN"
              : line.deps.length
                ? `FROM ${line.deps.join(", ").toUpperCase()}`
                : "TERM"}
        </span>
      </div>
      <div role="tablist" aria-label="Inspect the line" className="flex border-y border-rule overflow-x-auto shrink-0 [scrollbar-width:none]">
        {PANES.map((p) => (
          <button
            key={p}
            type="button"
            role="tab"
            aria-selected={p === pane}
            onClick={() => onPane(p)}
            className={`px-3 xl:px-4 py-2.5 font-mono text-[0.8125rem] border-r border-rule transition-colors cursor-pointer whitespace-nowrap ${
              p === "rust" ? "ml-auto border-l " : ""
            }${
              p === pane
                ? "text-set-a bg-(--set-a-05) font-medium"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            {PANE_LABELS[p]}
          </button>
        ))}
      </div>
      <div className="flex-1 min-h-0 overflow-auto">
      {pane === "rust" ? (
        rust
      ) : line.error || !line.key ? (
        <Readout label="ERROR" error>
          {line.error?.message ?? "This line has an error."}
        </Readout>
      ) : pane === "facts" ? (
        <FactsTab lineKey={line.key} {...props} />
      ) : pane === "strings" ? (
        <StringsTab lineKey={line.key} {...props} />
      ) : pane === "match" ? (
        <MatchTab lineKey={line.key} {...props} />
      ) : pane === "compare" ? (
        <CompareTab lineKey={line.key} {...props} />
      ) : (
        <ConvertTab lineKey={line.key} {...props} />
      )}
      </div>
    </section>
  );
};

type TabProps = InspectorProps & { lineKey: string };

/* The answer to `request` under `cacheKey`, asked for when first shown. */
function useAnalysis<T>(cacheKey: string | null, source: string, request: () => object) {
  useAnswers();
  const [unavailable, setUnavailable] = useState<string | null>(null);
  useEffect(() => {
    if (!cacheKey || peek(cacheKey) || isRunning(cacheKey)) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setUnavailable(null);
    analyze(cacheKey, { source, ...request() }).catch((err: Error) => setUnavailable(err.message));
    // `request` is derived from the same inputs as `cacheKey`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cacheKey]);
  const answer = peek<T>(cacheKey);
  return { data: answer?.data, error: answer?.error ?? unavailable ?? undefined };
}

const Readout = ({
  label,
  error = false,
  children,
}: {
  label: string;
  error?: boolean;
  children: React.ReactNode;
}) => (
  <div
    aria-live="polite"
    className={`flex items-baseline gap-3 flex-wrap px-4 py-3 font-mono text-[0.8125rem] ${
      error ? "bg-(--set-b-05)" : "bg-(--overlap-08)"
    }`}
  >
    <span className={`${capLabel} ${error ? "text-set-b!" : ""}`}>{label}</span>
    {error ? <span className="text-set-b break-all whitespace-pre-wrap">{children}</span> : children}
  </div>
);

const Computing = ({ label = "computing…" }: { label?: string }) => (
  <span className="text-muted-foreground flex items-center gap-3">
    {label}
    <span className="inline-block w-[0.5em] h-[1.1em] bg-overlap animate-pulse" aria-hidden />
  </span>
);

const FactsTab = ({ lineKey, line, source }: TabProps) => {
  const { data, error } = useAnalysis<Facts>(analysisKey("facts", lineKey), source, () => ({
    target: line.name,
    analysis: { kind: "facts" },
  }));
  if (error) return <Readout label="ERROR" error>{error}</Readout>;
  if (!data)
    return (
      <div className="px-4 py-4 font-mono text-[0.8125rem]">
        <Computing />
      </div>
    );
  const c = data.cardinality;
  const rows: [string, string, string][] = [
    [
      "STRINGS",
      c.kind === "integer" ? c.value.toLocaleString("en-US") : c.kind === "infinite" ? "∞" : "more than 4,294,967,295",
      c.kind === "integer"
        ? "Cardinality::Integer"
        : c.kind === "infinite"
          ? "Cardinality::Infinite"
          : "Cardinality::BigInteger",
    ],
    ["LENGTH", lengthText(data.length), "shortest – longest"],
    ["STATES", String(data.states), "minimal automaton"],
    [
      "FINITE",
      data.finite ? "yes" : "no",
      data.empty ? "empty: matches no string" : data.total ? "total: matches every string" : "",
    ],
  ];
  return (
    <dl className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-6 px-4 pt-2 pb-3 font-mono text-[0.8125rem]">
      {rows.map(([k, v, note]) => (
        <div key={k} className="contents">
          <dt className={`${capLabel} py-2.5 border-b border-rule`}>{k}</dt>
          <dd className="py-2 border-b border-rule flex flex-wrap items-baseline gap-x-3 gap-y-1">
            <span className="is-computed font-medium text-[0.9375rem]">{v}</span>
            <span className="text-muted-foreground text-xs">{note}</span>
          </dd>
        </div>
      ))}
    </dl>
  );
};

export const lengthText = ([min, max]: [number | null, number | null]) =>
  min === null ? "none" : max === null ? `${min} – ∞` : min === max ? String(min) : `${min} – ${max}`;

const StringsTab = ({ lineKey, line, source, strings, onStrings }: TabProps) => {
  const { offset, pathOrder, characterOrder } = strings;
  const { data, error } = useAnalysis<{ strings: string[] }>(
    analysisKey("strings", lineKey, `${offset}:${pathOrder}:${characterOrder}`),
    source,
    () => ({
      target: line.name,
      analysis: { kind: "strings", limit: STRINGS_LIMIT, offset, pathOrder, characterOrder },
    }),
  );
  return (
    <>
      <div className="grid gap-4 sm:grid-cols-2 p-4">
        <label className="flex flex-col gap-2">
          <span className={capLabel}>PATH ORDER</span>
          <span className="relative">
            <select
              value={pathOrder}
              onChange={(e) =>
                onStrings({ ...strings, offset: 0, pathOrder: e.target.value as StringsOptions["pathOrder"] })
              }
              className={`${inputBase} w-full appearance-none cursor-pointer pr-9`}
            >
              {PATH_ORDERS.map((v) => (
                <option key={v}>{v}</option>
              ))}
            </select>
            {selectChevron}
          </span>
        </label>
        <label className="flex flex-col gap-2">
          <span className={capLabel}>CHARACTER ORDER</span>
          <span className="relative">
            <select
              value={characterOrder}
              onChange={(e) =>
                onStrings({
                  ...strings,
                  offset: 0,
                  characterOrder: e.target.value as StringsOptions["characterOrder"],
                })
              }
              className={`${inputBase} w-full appearance-none cursor-pointer pr-9`}
            >
              {CHARACTER_ORDERS.map((v) => (
                <option key={v}>{v}</option>
              ))}
            </select>
            {selectChevron}
          </span>
        </label>
        <div className="flex items-center gap-4 sm:col-span-2">
          <button
            type="button"
            disabled={offset === 0}
            onClick={() => onStrings({ ...strings, offset: Math.max(0, offset - STRINGS_LIMIT) })}
            className={`${capLabel} hover:text-foreground transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-default`}
          >
            PREVIOUS
          </button>
          <button
            type="button"
            disabled={!data || data.strings.length < STRINGS_LIMIT}
            onClick={() => onStrings({ ...strings, offset: offset + STRINGS_LIMIT })}
            className={`${capLabel} hover:text-foreground transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-default`}
          >
            NEXT {STRINGS_LIMIT}
          </button>
        </div>
      </div>
      {error ? (
        <Readout label="ERROR" error>{error}</Readout>
      ) : (
        <Readout label={`STRINGS ${offset + 1}–${offset + STRINGS_LIMIT}`}>
          {data ? <StringsReadout values={data.strings} /> : <Computing />}
        </Readout>
      )}
    </>
  );
};

/* Time between the last keystroke in Match and asking the engine. */
const MATCH_DELAY_MS = 250;

const MatchTab = ({ lineKey, line, source, inputs, onInputs }: TabProps) => {
  const [asked, setAsked] = useState(inputs);
  useEffect(() => {
    const timer = setTimeout(() => setAsked(inputs), MATCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [inputs]);
  const list = asked.split("\n");
  const { data, error } = useAnalysis<{ results: boolean[] }>(
    analysisKey("match", lineKey, asked),
    source,
    () => ({ target: line.name, analysis: { kind: "match", inputs: list } }),
  );
  const shown = list.filter((s) => s.length > 0).length;
  const hits = data ? data.results.filter((r, i) => r && list[i].length > 0).length : 0;
  return (
    <div className="p-4 flex flex-col gap-2.5">
      <label htmlFor="match-inputs" className={capLabel}>
        ONE STRING PER LINE · MATCHED WHOLE
      </label>
      <div className="grid grid-cols-[minmax(0,1fr)_auto] border border-rule rounded-(--radius) overflow-hidden">
        <textarea
          id="match-inputs"
          value={inputs}
          onChange={(e) => onInputs(e.target.value)}
          spellCheck={false}
          rows={Math.max(4, inputs.split("\n").length)}
          className="resize-y px-3 py-2.5 font-mono text-sm leading-7 bg-background focus:outline-none"
        />
        <div
          aria-live="polite"
          className="border-l border-rule px-3 py-2.5 font-mono text-[0.6875rem] font-medium tracking-[0.08em] leading-7 min-w-[5.5rem] text-[0.6875rem]"
        >
          {list.map((s, i) => (
            <div key={i} className="h-7 whitespace-nowrap">
              {s.length === 0 || !data ? (
                " "
              ) : data.results[i] ? (
                <span className="text-overlap">MATCH</span>
              ) : (
                <span className="text-set-b">NO MATCH</span>
              )}
            </div>
          ))}
        </div>
      </div>
      <p className="text-[0.8125rem] text-muted-foreground">
        {error ? <span className="text-set-b">{error}</span> : data ? `${hits} of ${shown} match.` : "matching…"}
      </p>
    </div>
  );
};

const CompareTab = ({ lineKey, line, source, lines, other, onOther }: TabProps) => {
  const candidates = lines.filter((l) => l.name && l.key && !l.error && l.name !== line.name);
  const chosen = candidates.find((l) => l.name === other) ?? candidates[0];
  const { data, error } = useAnalysis<Comparison>(
    chosen ? analysisKey("compare", lineKey, chosen.key!) : null,
    source,
    () => ({ target: line.name, analysis: { kind: "compare", other: chosen!.name } }),
  );
  if (!chosen)
    return (
      <p className="p-4 text-[0.9375rem] text-muted-foreground">
        Add another line to compare <span className="font-mono">{line.name}</span> with.
      </p>
    );
  const a = line.name!;
  const b = chosen.name!;
  const relation = !data
    ? ""
    : data.equivalent
      ? `${a} and ${b} match exactly the same strings.`
      : data.subset
        ? `Every string of ${a} is in ${b}. Not the other way round.`
        : data.superset
          ? `Every string of ${b} is in ${a}. Not the other way round.`
          : data.disjoint
            ? `${a} and ${b} have no string in common.`
            : `${a} and ${b} share strings, and each has strings the other lacks.`;
  return (
    <div className="p-4 flex flex-col gap-4">
      <label className="flex flex-col gap-2 w-full sm:w-1/2">
        <span className={`${capLabel} text-set-b!`}>COMPARE WITH</span>
        <span className="relative">
          <select
            value={b}
            onChange={(e) => onOther(e.target.value)}
            className={`${inputBase} w-full appearance-none cursor-pointer pr-9 text-set-b`}
          >
            {candidates.map((l) => (
              <option key={l.name}>{l.name}</option>
            ))}
          </select>
          {selectChevron}
        </span>
      </label>
      {error ? (
        <p className="font-mono text-[0.8125rem] text-set-b">{error}</p>
      ) : !data ? (
        <div className="font-mono text-[0.8125rem]">
          <Computing />
        </div>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-5">
            <Venn comparison={data} label={relation} />
            <div className="flex-[1_1_240px] min-w-0 flex flex-col gap-1.5">
              <div
                className={`display text-[1.375rem] ${data.equivalent ? "text-overlap" : "text-set-b"}`}
              >
                {data.equivalent ? "Equivalent" : "Not equivalent"}
              </div>
              <p className="text-[0.9375rem]">{relation}</p>
            </div>
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <Examples title={<>IN <span className="text-set-a">{a}</span>, NOT IN <span className="text-set-b">{b}</span></>} values={data.onlyTarget} tone="text-set-a" />
            <Examples title={<>IN <span className="text-set-b">{b}</span>, NOT IN <span className="text-set-a">{a}</span></>} values={data.onlyOther} tone="text-set-b" />
          </div>
        </>
      )}
    </div>
  );
};

const Examples = ({ title, values, tone }: { title: React.ReactNode; values: string[]; tone: string }) => (
  <div className="flex flex-col gap-2 min-w-0">
    <span className="font-mono text-[0.6875rem] font-medium tracking-[0.08em] text-muted-foreground">
      {title}
    </span>
    <div className="flex flex-wrap gap-1.5 font-mono text-[0.8125rem]">
      {values.length === 0 ? (
        <span className="text-muted-foreground">none</span>
      ) : (
        values.map((v, i) => (
          <span
            key={i}
            className={`${tone} font-medium break-all rounded-[2px] border border-rule bg-background px-1.5 py-0.5`}
          >
            {JSON.stringify(v)}
          </span>
        ))
      )}
    </div>
  </div>
);

const ConvertTab = ({ lineKey, line, source, format, onFormat, onAddLine, lines }: TabProps) => {
  useAnswers();
  const [cached, setCached] = useState<Set<string>>(() => new Set());
  const [download, setDownload] = useState<ModelProgress | null>(null);
  const [unavailable, setUnavailable] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    cachedModels(MODELS).then(setCached);
    return onModelProgress(setDownload);
  }, []);
  const model = findModel(format);
  const key = analysisKey("convert", lineKey, format);
  const answer = peek<Conversion>(key);
  const busy = isRunning(key);

  const run = () => {
    setUnavailable(null);
    setDownload(null);
    const wasCached = !!answer;
    analyze(key, { source, target: line.name, analysis: { kind: "convert", format } }, model)
      .then(() => {
        if (model) setCached((s) => new Set(s).add(model.name));
        const result = peek<Conversion>(key);
        if (analyticsEnabled)
          posthog.capture(
            result?.error ? "notebook_error" : "notebook_converted",
            result?.error ? { kind: errorKind(result.error), tab: "convert" } : { format, cached: wasCached },
          );
      })
      .catch((err: Error) => setUnavailable(err.message));
  };

  const taken = new Set(lines.map((l) => l.name));
  let newName = `${line.name}_pattern`;
  for (let i = 2; taken.has(newName); i++) newName = `${line.name}_pattern${i}`;

  return (
    <>
      <div className="p-4 flex flex-col gap-4">
        <label className="flex flex-col gap-2 w-full sm:w-1/2">
          <span className={capLabel}>RESULT AS</span>
          <span className="relative">
            <select
              value={format}
              onChange={(e) => onFormat(e.target.value)}
              className={`${inputBase} w-full appearance-none cursor-pointer pr-9`}
            >
              <option value="automaton">Automaton</option>
              <option value="state_elimination">Pattern, by state elimination</option>
              <optgroup label="Pattern, by neural synthesis">
                {MODELS.map((m) => (
                  <option key={m.name} value={m.name}>
                    {m.name} · {cached.has(m.name) ? "downloaded" : megabytes(m.bytes)}
                  </option>
                ))}
              </optgroup>
            </select>
            {selectChevron}
          </span>
          <span className="text-[0.8125rem] text-muted-foreground">
            {format === "automaton"
              ? "The minimal automaton, drawn as a graph."
              : format === "state_elimination"
                ? "Converts the automaton back to a pattern: correct, but can be long."
                : `A learned model proposes a simpler pattern, checked against the automaton. ${
                    model && !cached.has(model.name)
                      ? `Downloads ${megabytes(model.bytes)} on first use.`
                      : "Downloaded."
                  }`}
          </span>
        </label>
        <div className="flex items-center gap-4 flex-wrap">
          <button
            type="button"
            onClick={run}
            disabled={busy}
            className="font-mono text-[0.6875rem] font-medium tracking-[0.08em] px-4 py-2.5 cursor-pointer rounded-(--radius) border border-overlap bg-overlap text-paper hover:opacity-90 transition-opacity disabled:bg-transparent disabled:text-mute disabled:border-rule disabled:cursor-default"
          >
            {busy ? "CONVERTING…" : "CONVERT"}
          </button>
          {answer?.data?.type === "regex" && (
            <button
              type="button"
              onClick={() => onAddLine(`${newName} = ${patternLiteral(answer.data!.value)}`)}
              className={`${capLabel} hover:text-foreground transition-colors cursor-pointer`}
            >
              USE AS A NEW LINE
            </button>
          )}
          {answer?.data && (
            <button
              type="button"
              onClick={() => {
                navigator.clipboard.writeText(answer.data!.value);
                setCopied(true);
                setTimeout(() => setCopied(false), 2000);
              }}
              className={`${capLabel} hover:text-foreground transition-colors cursor-pointer`}
            >
              {copied ? "COPIED" : "COPY"}
            </button>
          )}
        </div>
      </div>
      {answer?.error || unavailable ? (
        <Readout label="ERROR" error>{answer?.error ?? unavailable}</Readout>
      ) : (
        <Readout label={format === "automaton" ? "AUTOMATON" : "PATTERN"}>
          {busy ? (
            download && model && download.model === model.name ? (
              <span className="text-muted-foreground flex items-center gap-3 flex-wrap">
                downloading {model.name}… {megabytes(download.loaded)} /{" "}
                {megabytes(download.total || model.bytes)}
                <span aria-hidden className="inline-block w-32 h-1 bg-rule rounded-full overflow-hidden">
                  <span
                    className="block h-full bg-overlap"
                    style={{
                      width: `${Math.min(100, (100 * download.loaded) / (download.total || model.bytes))}%`,
                    }}
                  />
                </span>
              </span>
            ) : (
              <Computing />
            )
          ) : answer?.data?.type === "dot" ? (
            <DotGraph dot={answer.data.value} />
          ) : answer?.data ? (
            <span className="is-computed font-medium break-all">{answer.data.value}</span>
          ) : (
            <span className="inline-block w-[0.5em] self-stretch bg-overlap animate-pulse" aria-hidden>
              &nbsp;
            </span>
          )}
        </Readout>
      )}
    </>
  );
};
