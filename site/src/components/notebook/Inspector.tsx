"use client";

import { useEffect, useState } from "react";
import { Check, ChevronDown, Dices } from "lucide-react";
import posthog, { analyticsEnabled, track } from "../../lib/posthog";
import {
  type ModelProgress,
  CancelledError,
  cachedModels,
  cancel,
  errorKind,
  onModelProgress,
} from "../../lib/engine";
import { MODELS, findModel, megabytes } from "../../lib/models";
import {
  type Comparison,
  type Conversion,
  type Facts,
  type LineStatus,
  analysisKey,
  analyze,
  isRunning,
  patternLiteral,
  peek,
  useAnswers,
} from "../../lib/notebook";
import { DotGraph } from "../DotGraph";
import { Dialog } from "../ui/Dialog";
import { capLabel } from "../ui/form";
import { PatternText } from "./PatternText";
import { Venn } from "./Venn";

/* What Strings lists: strings of a length within `minLength`–`maxLength`
   (no upper bound when null) made of the characters of `charset`, one
   character class (empty: any character); `limit` grows with "more".
   `random` strings are picked by `seed` (the engine's shuffled order, a new
   seed for a new draw); `shortest` lists them shortest first, in order. */
export type StringsOptions = {
  limit: number;
  minLength: number;
  maxLength: number | null;
  charset: string;
  order: "random" | "shortest";
  seed: number;
};

/* How many strings Strings lists, and how many more each "more" adds. */
export const STRINGS_PAGE = 12;

type InspectorProps = {
  source: string;
  lines: LineStatus[];
  line: LineStatus;
  /* The Rust program, shown in a dialog. */
  rust: React.ReactNode;
  rustOpen: boolean;
  onRustOpen: (open: boolean) => void;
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
  /* Adds a string to Test. */
  onTest: (value: string) => void;
};

/* The selected line, all at once and in plain text: what it matches in short,
   strings tested against it, strings it matches, how it compares with
   another line, and a pattern for it. Each part is computed once per line
   and kept. */
export const Inspector = (props: InspectorProps) => {
  const { line, rust, rustOpen, onRustOpen, className = "" } = props;
  const name = line.name ?? `line ${line.line}`;
  const input = line.deps.length === 0 && /^let \w+: Term = /.test(line.rust ?? "");
  const broken = line.error || !line.key;
  return (
    <section
      aria-label="Inspector"
      className={`flex flex-col gap-7 min-w-0 min-h-0 overflow-auto px-5 py-4 ${className}`}
    >
      <header className="flex flex-col gap-1">
        <div className="flex flex-wrap items-baseline justify-between gap-x-4">
          <span className="flex items-baseline gap-3 min-w-0">
            <span className={`font-mono text-[0.9375rem] font-bold ${input ? "text-set-a" : "text-overlap"}`}>
              {name}
            </span>
            <span className="font-mono text-xs text-muted-foreground truncate">
              {input ? "pattern" : line.deps.length ? `from ${line.deps.join(", ")}` : ""}
            </span>
          </span>
          <button
            type="button"
            onClick={() => onRustOpen(true)}
            className={`${capLabel} cursor-pointer hover:text-foreground transition-colors`}
          >
            VIEW CODE
          </button>
        </div>
        {broken ? (
          <p className="font-mono text-[0.8125rem] text-set-b">
            {line.error?.message ?? "This line has an error."}
          </p>
        ) : (
          <Summary lineKey={line.key!} {...props} />
        )}
      </header>
      {!broken && (
        <>
          <MatchPart lineKey={line.key!} {...props} />
          <StringsPart lineKey={line.key!} {...props} />
          <ComparePart lineKey={line.key!} {...props} />
          <ConvertPart lineKey={line.key!} {...props} />
        </>
      )}
      <Dialog open={rustOpen} onClose={() => onRustOpen(false)} title={<>{name} IN RUST</>}>
        {rust}
      </Dialog>
    </section>
  );
};

/* A part: its label, what sits on the label's row, then its content. */
const Part = ({
  label,
  aside,
  children,
}: {
  label: React.ReactNode;
  aside?: React.ReactNode;
  children: React.ReactNode;
}) => (
  <div className="flex flex-col gap-2 min-w-0">
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 min-h-7">
      <span className={`${capLabel} flex items-center gap-2`}>{label}</span>
      {aside}
    </div>
    {children}
  </div>
);

type PartProps = InspectorProps & { lineKey: string };

/* The answer to `request` under `cacheKey`, asked for when first shown. One
   the visitor stopped is asked again when they say so (`retry`). */
function useAnalysis<T>(cacheKey: string | null, source: string, request: () => object) {
  useAnswers();
  const [unavailable, setUnavailable] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!cacheKey || peek(cacheKey) || isRunning(cacheKey)) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setUnavailable(null);
    analyze(cacheKey, { source, ...request() }).catch((err: Error) =>
      setUnavailable(err instanceof CancelledError ? STOPPED : err.message),
    );
    // `request` is derived from the same inputs as `cacheKey`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cacheKey, attempt]);
  const answer = peek<T>(cacheKey);
  const error = answer?.error ?? unavailable ?? undefined;
  return { data: answer?.data, error, retry: () => setAttempt((n) => n + 1) };
}

const STOPPED = "Stopped.";

/* Seconds since `active` turned true, counted while it stays true. */
export function useElapsed(active: boolean) {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setSeconds(0);
    if (!active) return;
    const start = Date.now();
    const timer = setInterval(() => setSeconds(Math.floor((Date.now() - start) / 1000)), 250);
    return () => clearInterval(timer);
  }, [active]);
  return seconds;
}

/* After this long, a computation offers to stop. */
export const CANCEL_AFTER_S = 2;

/* STOP: terminates the engine, and every operation under way with it. */
export const StopButton = ({ section }: { section: string }) => (
  <button
    type="button"
    onClick={() => {
      cancel();
      track("notebook_cancelled", { section });
    }}
    className={`${capLabel} cursor-pointer hover:text-foreground transition-colors`}
  >
    STOP
  </button>
);

const Computing = ({ section }: { section: string }) => {
  const seconds = useElapsed(true);
  return (
    <span className="font-mono text-[0.8125rem] text-muted-foreground flex items-center gap-2">
      computing
      <span className="inline-block w-[0.45em] h-[1em] bg-overlap animate-pulse" aria-hidden />
      {seconds >= CANCEL_AFTER_S && (
        <>
          <span className="tabular-nums">{seconds} s</span>
          <StopButton section={section} />
        </>
      )}
    </span>
  );
};

/* An error; one the visitor stopped offers to start again. */
const Failed = ({ children, retry }: { children: React.ReactNode; retry?: () => void }) => (
  <p className="font-mono text-[0.8125rem] text-set-b break-words">
    {children}
    {retry && children === STOPPED && (
      <button
        type="button"
        onClick={retry}
        className={`${capLabel} ml-3 cursor-pointer hover:text-foreground transition-colors`}
      >
        RUN AGAIN
      </button>
    )}
  </p>
);

/* A string as the strings it lists show: quoted, so "" and spaces show.
   With `onTest`, a click adds it to Test. */
const Quoted = ({
  value,
  tone,
  onTest,
}: {
  value: string;
  tone: string;
  onTest?: (value: string) => void;
}) =>
  onTest ? (
    <button
      type="button"
      onClick={() => onTest(value)}
      title="Add to Test"
      className={`${tone} whitespace-pre cursor-pointer hover:underline decoration-dotted underline-offset-4`}
    >
      {JSON.stringify(value)}
    </button>
  ) : (
    <span className={`${tone} whitespace-pre`}>{JSON.stringify(value)}</span>
  );

const SUPERSCRIPT = "⁰¹²³⁴⁵⁶⁷⁸⁹";

/* A count too large for an integer, from its base-10 logarithm:
   "6.0 × 10⁹". */
export const powerOfTen = (log10: number) => {
  let exponent = Math.floor(log10);
  let mantissa = Math.round(10 ** (log10 - exponent) * 10) / 10;
  if (mantissa >= 10) {
    mantissa = 1;
    exponent++;
  }
  const power = String(exponent).replace(/\d/g, (d) => SUPERSCRIPT[Number(d)]);
  return `${mantissa.toFixed(1)} × 10${power}`;
};

export const lengthText = ([min, max]: [number | null, number | null]) =>
  min === null ? "none" : max === null ? `${min} – ∞` : min === max ? String(min) : `${min} – ${max}`;

/* How many strings, how long: one line under the name. */
const Summary = ({ lineKey, line, source }: PartProps) => {
  const { data, error, retry } = useAnalysis<Facts>(analysisKey("facts", lineKey), source, () => ({
    target: line.name,
    analysis: { kind: "facts" },
  }));
  if (error) return <Failed retry={retry}>{error}</Failed>;
  if (!data) return <Computing section="summary" />;
  const c = data.cardinality;
  const count =
    c.kind === "integer"
      ? `${c.value.toLocaleString("en-US")} ${c.value === 1 ? "string" : "strings"}`
      : c.kind === "infinite"
        ? "an infinite number of strings"
        : `about ${powerOfTen(c.log10)} strings`;
  return (
    <p className="font-mono text-[0.8125rem] text-muted-foreground">
      {data.empty ? (
        "matches no string"
      ) : (
        <>
          <span className="text-overlap">{count}</span> · length {lengthText(data.length)}
          {data.total && " · every string"}
        </>
      )}
    </p>
  );
};

/* Time between the last keystroke and asking the engine. */
const TYPING_DELAY_MS = 300;

/* `value`, once it has not changed for TYPING_DELAY_MS. */
function useSettled<T>(value: T) {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), TYPING_DELAY_MS);
    return () => clearTimeout(timer);
  }, [value]);
  return settled;
}

const Tick = ({ ok }: { ok: boolean }) => (
  <svg
    viewBox="0 0 16 16"
    role="img"
    aria-label={ok ? "matches" : "does not match"}
    className={`w-3.5 h-3.5 fill-none stroke-current [stroke-width:1.75] [stroke-linecap:round] [stroke-linejoin:round] ${ok ? "text-overlap" : "text-set-b"}`}
  >
    <path d={ok ? "M3.5 8.5l3 3 6-7" : "M4.5 4.5l7 7M11.5 4.5l-7 7"} />
  </svg>
);

const MatchPart = ({ lineKey, line, source, inputs, onInputs }: PartProps) => {
  const asked = useSettled(inputs);
  const list = asked.split("\n");
  const { data, error, retry } = useAnalysis<{ results: boolean[] }>(
    analysisKey("match", lineKey, asked),
    source,
    () => ({ target: line.name, analysis: { kind: "match", inputs: list } }),
  );
  const shown = list.filter((s) => s.length > 0).length;
  const hits = data ? data.results.filter((r, i) => r && list[i].length > 0).length : 0;
  return (
    <Part
      label={<label htmlFor="match-inputs">TEST</label>}
      aside={
        <span className="font-mono text-xs text-muted-foreground">
          {data && shown > 0 ? `${hits} of ${shown} match` : "one string per line"}
        </span>
      }
    >
      <div className="grid grid-cols-[minmax(0,1fr)_auto] rounded-(--radius) bg-accent">
        <textarea
          id="match-inputs"
          value={inputs}
          onChange={(e) => onInputs(e.target.value)}
          spellCheck={false}
          placeholder="type strings to test"
          rows={Math.max(2, inputs.split("\n").length)}
          className="resize-none bg-transparent px-3 py-1.5 font-mono text-[0.8125rem] leading-6 focus:outline-none placeholder:text-muted-foreground"
        />
        <div aria-live="polite" className="py-1.5 pr-3 leading-6">
          {list.map((s, i) => (
            <div key={i} className="h-6 flex items-center justify-end">
              {s.length > 0 && data && <Tick ok={data.results[i]} />}
            </div>
          ))}
        </div>
      </div>
      {error && <Failed retry={retry}>{error}</Failed>}
    </Part>
  );
};

/* A small inline field, underlined, for the parts' parameters. */
const fieldClass =
  "h-6 bg-transparent border-b border-rule focus:border-set-a focus:outline-none font-mono text-xs text-foreground text-center placeholder:text-muted-foreground";

/* A word that switches a part's mode, underlined when it is the one on. */
const modeClass = (on: boolean) =>
  `cursor-pointer transition-colors ${on ? "text-foreground underline underline-offset-4" : "hover:text-foreground"}`;

const StringsPart = ({ lineKey, line, source, strings, onStrings, onTest }: PartProps) => {
  // The fields as typed; asked once typing settles.
  const [draft, setDraft] = useState(strings);
  // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(() => setDraft(strings), [strings]);
  const settled = useSettled(draft);
  useEffect(() => {
    if (JSON.stringify(settled) !== JSON.stringify(strings)) onStrings({ ...settled, limit: STRINGS_PAGE });
    // Only a settled draft is applied.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settled]);
  const { limit, minLength, maxLength, charset, order, seed } = strings;
  const random = order === "random";
  const key = analysisKey(
    "strings",
    lineKey,
    `${limit}:${minLength}:${maxLength}:${charset}:${random ? seed : "shortest"}`,
  );
  const { data, error, retry } = useAnalysis<{ strings: string[] }>(key, source, () => ({
    target: line.name,
    analysis: {
      kind: "strings",
      limit,
      minLength,
      maxLength: maxLength ?? undefined,
      charset,
      ...(random && { pathOrder: "shuffled", characterOrder: "shuffled", seed }),
    },
  }));
  const number = (value: string, fallback: number | null) => {
    const n = parseInt(value, 10);
    return Number.isFinite(n) && n >= 0 ? n : fallback;
  };
  return (
    <Part
      label={
        <>
          STRINGS
          <span className="flex items-center gap-2 font-mono text-xs normal-case tracking-normal font-normal">
            <button
              type="button"
              onClick={() => onStrings({ ...strings, order: "random", limit: STRINGS_PAGE })}
              className={modeClass(random)}
            >
              random
            </button>
            <button
              type="button"
              onClick={() => onStrings({ ...strings, order: "shortest", limit: STRINGS_PAGE })}
              className={modeClass(!random)}
            >
              shortest
            </button>
            {random && (
              <button
                type="button"
                onClick={() => {
                  onStrings({ ...strings, seed: seed + 1, limit: STRINGS_PAGE });
                  track("notebook_strings_shuffled");
                }}
                aria-label="Draw other strings"
                title="Draw other strings"
                className="p-0.5 cursor-pointer text-muted-foreground hover:text-foreground transition-colors"
              >
                <Dices aria-hidden className="w-3.5 h-3.5" />
              </button>
            )}
          </span>
        </>
      }
      aside={
        <span className="flex items-center gap-1.5 font-mono text-xs text-muted-foreground">
          <label className="flex items-center gap-1.5">
            length
            <input
              aria-label="Shortest length"
              inputMode="numeric"
              value={draft.minLength}
              onChange={(e) => setDraft({ ...draft, minLength: number(e.target.value, 0)! })}
              className={`${fieldClass} w-7`}
            />
          </label>
          –
          <input
            aria-label="Longest length"
            inputMode="numeric"
            placeholder="∞"
            value={draft.maxLength ?? ""}
            onChange={(e) => setDraft({ ...draft, maxLength: number(e.target.value, null) })}
            className={`${fieldClass} w-7`}
          />
          <label className="flex items-center gap-1.5 ml-2">
            characters
            <input
              aria-label="Characters, as a character class"
              placeholder="any"
              spellCheck={false}
              value={draft.charset}
              onChange={(e) => setDraft({ ...draft, charset: e.target.value })}
              className={`${fieldClass} w-20 text-set-a`}
            />
          </label>
        </span>
      }
    >
      {error ? (
        <Failed retry={retry}>{error}</Failed>
      ) : !data ? (
        <Computing section="strings" />
      ) : data.strings.length === 0 ? (
        <p className="font-mono text-[0.8125rem] text-muted-foreground">no string within these bounds</p>
      ) : (
        <p className="flex flex-wrap gap-x-3 gap-y-1 font-mono text-[0.8125rem]">
          {data.strings.map((s, i) => (
            <Quoted key={i} value={s} tone="text-overlap" onTest={onTest} />
          ))}
          {data.strings.length === limit && (
            <button
              type="button"
              onClick={() => onStrings({ ...strings, limit: limit + STRINGS_PAGE })}
              className="text-muted-foreground hover:text-foreground cursor-pointer transition-colors"
            >
              more…
            </button>
          )}
        </p>
      )}
    </Part>
  );
};

const characters = (n: number) => `${n.toLocaleString("en-US")} ${n === 1 ? "character" : "characters"}`;

/* The lines Compare can take: every other line that runs. */
const candidatesOf = ({ lines, line }: InspectorProps) =>
  lines.filter((l) => l.name && l.key && !l.error && l.name !== line.name);

/* A select that reads as text: the value underlined, a small chevron. */
const InlineSelect = ({
  label,
  value,
  onChange,
  tone = "text-foreground",
  children,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  tone?: string;
  children: React.ReactNode;
}) => (
  <span className="relative inline-flex items-center normal-case tracking-normal">
    <select
      aria-label={label}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      // The list takes the page's colours, not the value's ink.
      className={`select-list appearance-none bg-transparent pr-4 font-mono text-[0.8125rem] font-normal ${tone} underline decoration-dotted underline-offset-4 cursor-pointer focus:outline-none focus-visible:decoration-solid [&_option]:bg-background [&_option]:text-foreground`}
    >
      {children}
    </select>
    <ChevronDown aria-hidden className="pointer-events-none absolute right-0 w-3 h-3 text-muted-foreground" />
  </span>
);

const ComparePart = (props: PartProps) => {
  const { lineKey, line, source } = props;
  const candidates = candidatesOf(props);
  const chosen = candidates.find((l) => l.name === props.other) ?? candidates[0];
  const { data, error, retry } = useAnalysis<Comparison>(
    chosen ? analysisKey("compare", lineKey, chosen.key!) : null,
    source,
    () => ({ target: line.name, analysis: { kind: "compare", other: chosen!.name } }),
  );
  if (!chosen) return null;
  const a = line.name!;
  const b = chosen.name!;
  const relation = !data
    ? ""
    : data.equivalent
      ? "equivalent"
      : data.subset
        ? `inside ${b}`
        : data.superset
          ? `contains ${b}`
          : data.disjoint
            ? "disjoint"
            : "overlapping";
  const rows: [React.ReactNode, string[], string][] = data
    ? [
        [<>only in <span className="text-set-a">{a}</span></>, data.onlyTarget, "text-set-a"],
        ["in both", data.both, "text-overlap"],
        [<>only in <span className="text-set-b">{b}</span></>, data.onlyOther, "text-set-b"],
      ]
    : [];
  return (
    <Part
      label={
        <>
          COMPARE WITH
          <InlineSelect label="Compare with" value={b} onChange={props.onOther} tone="text-set-b">
            {candidates.map((l) => (
              <option key={l.name}>{l.name}</option>
            ))}
          </InlineSelect>
        </>
      }
      aside={
        data && (
          <span
            className={`flex items-center gap-1.5 font-mono text-xs ${data.equivalent ? "text-overlap" : "text-muted-foreground"}`}
          >
            <Venn comparison={data} label={relation} className="w-7 h-auto" />
            {relation}
          </span>
        )
      }
    >
      {error ? (
        <Failed retry={retry}>{error}</Failed>
      ) : !data ? (
        <Computing section="compare" />
      ) : (
        <dl className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-1.5 font-mono text-[0.8125rem]">
          {rows.map(([label, values, tone], i) => (
            <div key={i} className="contents">
              <dt className="text-xs text-muted-foreground pt-px">{label}</dt>
              <dd className="flex flex-wrap gap-x-3 gap-y-0.5 min-w-0">
                {values.length === 0 ? (
                  <span className="text-muted-foreground">none</span>
                ) : (
                  values.map((v, j) => <Quoted key={j} value={v} tone={tone} onTest={props.onTest} />)
                )}
              </dd>
            </div>
          ))}
        </dl>
      )}
    </Part>
  );
};

const ConvertPart = ({ lineKey, line, source, format, onFormat, onAddLine, lines }: PartProps) => {
  useAnswers();
  const [cached, setCached] = useState<Set<string>>(() => new Set());
  const [download, setDownload] = useState<ModelProgress | null>(null);
  const [unavailable, setUnavailable] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  // The automaton at its own size, in a dialog.
  const [enlarged, setEnlarged] = useState(false);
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
            result?.error ? { kind: errorKind(result.error), section: "convert" } : { format, cached: wasCached },
          );
      })
      .catch((err: Error) => setUnavailable(err instanceof CancelledError ? STOPPED : err.message));
  };

  // Beside a model's pattern, the one state elimination writes, to compare.
  const plainKey = analysisKey("convert", lineKey, "state_elimination");
  const plain = model && answer?.data?.type === "regex" ? peek<Conversion>(plainKey) : undefined;
  useEffect(() => {
    if (!model || answer?.data?.type !== "regex" || peek(plainKey) || isRunning(plainKey)) return;
    analyze(plainKey, {
      source,
      target: line.name,
      analysis: { kind: "convert", format: "state_elimination" },
    }).catch(() => {});
    // `plainKey` follows the line; the model's answer starts it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [plainKey, answer?.data, model]);

  const taken = new Set(lines.map((l) => l.name));
  let newName = `${line.name}_pattern`;
  for (let i = 2; taken.has(newName); i++) newName = `${line.name}_pattern${i}`;

  const action = `${capLabel} hover:text-foreground transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-default`;
  return (
    <Part
      label={
        <>
          AS
          <InlineSelect label="Convert to" value={format} onChange={onFormat}>
            <option value="automaton">an automaton</option>
            <option value="state_elimination">a pattern, by state elimination</option>
            {MODELS.map((m) => (
              <option key={m.name} value={m.name}>
                a pattern with model ({m.name}, {cached.has(m.name) ? "downloaded" : megabytes(m.bytes)})
              </option>
            ))}
          </InlineSelect>
        </>
      }
      aside={
        <span className="flex items-center gap-4">
          {answer?.data?.type === "regex" && (
            <button type="button" onClick={() => onAddLine(`${newName} = ${patternLiteral(answer.data!.value)}`)} className={action}>
              NEW LINE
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
              className={action}
            >
              {copied ? "COPIED" : "COPY"}
            </button>
          )}
          <button type="button" onClick={run} disabled={busy} className={`${action} text-overlap!`}>
            {busy ? "CONVERTING…" : "CONVERT"}
          </button>
        </span>
      }
    >
      {answer?.error || unavailable ? (
        <Failed retry={run}>{answer?.error ?? unavailable}</Failed>
      ) : busy ? (
        download && model && download.model === model.name ? (
          <span className="font-mono text-[0.8125rem] text-muted-foreground flex items-center gap-3 flex-wrap">
            downloading {model.name}… {megabytes(download.loaded)} / {megabytes(download.total || model.bytes)}
            <span aria-hidden className="inline-block w-24 h-0.5 bg-rule rounded-full overflow-hidden">
              <span
                className="block h-full bg-overlap"
                style={{ width: `${Math.min(100, (100 * download.loaded) / (download.total || model.bytes))}%` }}
              />
            </span>
          </span>
        ) : (
          <Computing section="convert" />
        )
      ) : answer?.data?.type === "dot" ? (
        <div className="font-mono text-[0.8125rem] flex flex-wrap items-baseline gap-3">
          <DotGraph dot={answer.data.value} onActualSize={() => setEnlarged(true)} />
          <Dialog
            open={enlarged}
            onClose={() => setEnlarged(false)}
            title={<>THE MINIMAL AUTOMATON OF {line.name}</>}
          >
            <div className="font-mono text-[0.8125rem] flex flex-wrap items-baseline gap-3 px-5 py-3">
              <DotGraph dot={answer.data.value} natural />
            </div>
          </Dialog>
        </div>
      ) : answer?.data ? (
        <div className="flex flex-col gap-1.5">
          <p className="font-mono text-[0.8125rem] break-all">
            <PatternText pattern={answer.data.value} />
          </p>
          <p className="flex flex-wrap items-center gap-x-3 gap-y-0.5 font-mono text-xs text-muted-foreground">
            <span className="flex items-center gap-1 text-overlap">
              <Check aria-hidden className="w-3.5 h-3.5" />
              the same strings as {line.name}
            </span>
            <span>{characters(answer.data.value.length)}</span>
            {plain?.data &&
              (plain.data.value.length > answer.data.value.length ? (
                <span className="text-overlap">
                  {Math.round((1 - answer.data.value.length / plain.data.value.length) * 100)}% shorter than by
                  state elimination ({plain.data.value.length.toLocaleString("en-US")})
                </span>
              ) : (
                <span>by state elimination: {characters(plain.data.value.length)}</span>
              ))}
          </p>
        </div>
      ) : (
        <p className="text-[0.8125rem] text-muted-foreground">
          {model && !cached.has(model.name)
            ? `The model downloads ${megabytes(model.bytes)} on first use.`
            : "Convert to see it."}
        </p>
      )}
    </Part>
  );
};
