"use client";

import { useEffect, useRef, useState } from "react";
import { Check, ChevronDown, ChevronLeft, ChevronRight, Dices } from "lucide-react";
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
  /* Inspects another line (‹ ›, the lines it reads). */
  onSelect: (line: LineStatus) => void;
  /* Whether the strings Strings and Compare list show their characters
     outside printable ASCII as `\u{…}`. */
  hex: boolean;
  onHex: (hex: boolean) => void;
  /* Why the cursor's line is not the one inspected, when that may puzzle. */
  cursorNote?: string;
};

/* The parts of a term line, in order, as the index under the header names
   them. */
const PARTS = [
  ["test", "Test"],
  ["strings", "Strings"],
  ["compare", "Compare"],
  ["convert", "Convert"],
] as const;

/* Whether `line` is an `assert` line: it has no name. */
export const isCheck = (line: LineStatus) => !line.name;

/* The id the notebook selects `line` by: its name, or `@N` for the `assert`
   line on line N. */
export const selectionOf = (line: LineStatus) => line.name ?? `@${line.line}`;

/* The selected line, all at once and in plain text, under a header that stays
   in view: its number, name and source, the lines it reads, and what it
   matches in short. A term line goes on with the strings tested against it,
   strings it matches, how it compares with another line, and a pattern for
   it, each part a question with its answer first, reached from the index
   under the header; an `assert` line with whether it holds, why, and how the
   two lines it reads compare. Each part is computed once per line and kept. */
export const Inspector = (props: InspectorProps) => {
  const { line, lines, source, rust, rustOpen, onRustOpen, onSelect, cursorNote, className = "" } = props;
  const check = isCheck(line);
  const name = line.name ?? "assert";
  const input = line.deps.length === 0 && /^let \w+: Term = /.test(line.rust ?? "");
  const broken = !!line.error || (!check && !line.key);
  const text = (source.split("\n")[line.line - 1] ?? "").trim();
  const at = lines.findIndex((l) => l.line === line.line);
  const step = (by: number) => lines[at + by] && onSelect(lines[at + by]);
  const byName = (dep: string) => lines.find((l) => l.name === dep);

  const scroller = useRef<HTMLElement>(null);
  const header = useRef<HTMLElement>(null);
  const [current, setCurrent] = useState<string>(PARTS[0][0]);
  // Until then (a `performance.now()` time), the part jumped to stays the
  // current one, though the scroll stopped short of it (near the end of the
  // column).
  const pinned = useRef(0);
  // The part in view: the last whose top has passed under the header, in the
  // inspector's own scroll (beside the editor) or the window's (stacked).
  useEffect(() => {
    const update = () => {
      if (performance.now() < pinned.current) return;
      const below = header.current?.getBoundingClientRect().bottom ?? 0;
      let inView: string = PARTS[0][0];
      for (const [id] of PARTS) {
        const part = document.getElementById(`part-${id}`);
        if (part && part.getBoundingClientRect().top <= below + 24) inView = id;
      }
      const s = scroller.current;
      if (s && s.scrollHeight > s.clientHeight && s.scrollTop + s.clientHeight >= s.scrollHeight - 2)
        inView = PARTS[PARTS.length - 1][0];
      setCurrent(inView);
    };
    const s = scroller.current;
    s?.addEventListener("scroll", update, { passive: true });
    window.addEventListener("scroll", update, { passive: true });
    update();
    return () => {
      s?.removeEventListener("scroll", update);
      window.removeEventListener("scroll", update);
    };
  }, [line.line]);
  /* `at`: the click's time, on the `performance.now()` clock. */
  const jump = (id: string, at: number) => {
    const part = document.getElementById(`part-${id}`);
    const s = scroller.current;
    if (!part || !header.current) return;
    setCurrent(id);
    pinned.current = at + 900;
    const by = part.getBoundingClientRect().top - header.current.getBoundingClientRect().bottom - 12;
    if (s && s.scrollHeight > s.clientHeight) s.scrollBy({ top: by, behavior: "smooth" });
    else window.scrollBy({ top: by, behavior: "smooth" });
  };

  const stepButton = `p-0.5 rounded-(--radius) text-muted-foreground hover:text-foreground hover:bg-(--set-a-05) disabled:opacity-30 disabled:hover:bg-transparent cursor-pointer disabled:cursor-default transition-colors`;
  return (
    <section
      id="inspector"
      ref={scroller}
      aria-label="Inspector"
      className={`flex flex-col gap-6 min-w-0 min-h-0 overflow-auto px-5 pb-6 ${className}`}
    >
      <header
        ref={header}
        className="sticky top-0 z-10 -mx-5 px-5 pt-3 pb-3 flex flex-col gap-2.5 bg-background border-b border-rule"
      >
        {/* Keyed by the line, so a change of line flashes. */}
        <div
          key={selectionOf(line)}
          className="flex flex-col gap-1 -mx-2 px-2 py-1 rounded-(--radius) animate-[nb-flash_0.9s_ease-out]"
        >
          <div className="flex items-center justify-between gap-x-4">
            <span className="flex items-center gap-2 min-w-0">
              <span className="flex items-center">
                <button type="button" onClick={() => step(-1)} disabled={at <= 0} aria-label="Previous line" title="Previous line" className={stepButton}>
                  <ChevronLeft aria-hidden className="w-4 h-4" />
                </button>
                <button type="button" onClick={() => step(1)} disabled={at < 0 || at >= lines.length - 1} aria-label="Next line" title="Next line" className={stepButton}>
                  <ChevronRight aria-hidden className="w-4 h-4" />
                </button>
              </span>
              <span className="font-mono text-xs text-muted-foreground tabular-nums">
                {String(line.line).padStart(2, "0")}
              </span>
              <span
                className={`font-mono text-[0.9375rem] font-bold truncate ${check ? "text-(--prism-keyword)" : input ? "text-set-a" : "text-overlap"}`}
              >
                {name}
              </span>
              <span className="font-mono text-xs text-muted-foreground shrink-0">
                {check ? "a check" : input ? "a pattern" : "computed"}
              </span>
            </span>
            <button
              type="button"
              onClick={() => onRustOpen(true)}
              className={`${capLabel} shrink-0 cursor-pointer hover:text-foreground transition-colors`}
            >
              VIEW CODE
            </button>
          </div>
          <p className="font-mono text-xs text-muted-foreground truncate" title={text}>
            {text}
          </p>
          {line.deps.length > 0 && (
            <p className="flex flex-wrap items-baseline gap-x-2 font-mono text-xs text-muted-foreground">
              {check ? "reads" : "from"}
              {line.deps.map((dep) => {
                const target = byName(dep);
                return (
                  <button
                    key={dep}
                    type="button"
                    disabled={!target}
                    onClick={() => target && onSelect(target)}
                    title={`Inspect ${dep}`}
                    className="text-foreground underline decoration-dotted underline-offset-4 hover:text-set-a cursor-pointer transition-colors"
                  >
                    {dep}
                  </button>
                );
              })}
            </p>
          )}
          {line.error ? (
            <p className="font-mono text-[0.8125rem] text-set-b">{line.error.message}</p>
          ) : check ? (
            line.check && <Verdict check={line.check} />
          ) : broken ? (
            <p className="font-mono text-[0.8125rem] text-set-b">This line has an error.</p>
          ) : (
            <Summary lineKey={line.key!} {...props} />
          )}
          {cursorNote && <p className="text-xs text-muted-foreground italic">{cursorNote}</p>}
        </div>
        {!check && !broken && (
          <nav aria-label="Parts" className="flex items-center gap-1 font-mono text-xs">
            {PARTS.map(([id, label]) => (
              <button
                key={id}
                type="button"
                onClick={(e) => jump(id, e.timeStamp)}
                aria-current={current === id || undefined}
                className={`px-2 py-0.5 rounded-(--radius) cursor-pointer transition-colors ${current === id ? "bg-(--set-a-05) text-set-a" : "text-muted-foreground hover:text-foreground"}`}
              >
                {label}
              </button>
            ))}
          </nav>
        )}
      </header>
      {!broken && !check && (
        <>
          <MatchPart lineKey={line.key!} {...props} />
          <StringsPart lineKey={line.key!} {...props} />
          <ComparePart lineKey={line.key!} {...props} />
          <ConvertPart lineKey={line.key!} {...props} />
        </>
      )}
      {check && !line.error && <CheckParts {...props} />}
      <Dialog open={rustOpen} onClose={() => onRustOpen(false)} title={<>THE NOTEBOOK IN RUST</>}>
        {rust}
      </Dialog>
    </section>
  );
};

/* Whether an `assert` line holds, in a word, and why. */
const Verdict = ({ check }: { check: { passed: boolean; message: string } }) => (
  <p className="flex items-start gap-2 text-[0.8125rem]">
    <span className={`flex items-center gap-1 font-mono font-bold shrink-0 ${check.passed ? "text-overlap" : "text-set-b"}`}>
      <Tick ok={check.passed} tone={check.passed ? "text-overlap" : "text-set-b"} />
      {check.passed ? "Holds" : "Fails"}
    </span>
    <span className="text-foreground">{check.message}</span>
  </p>
);

/* Below an `assert` line's verdict: how the first two lines it reads compare,
   or, reading one, a pointer to it. */
const CheckParts = (props: InspectorProps) => {
  const { line, lines } = props;
  const read = line.deps
    .map((d) => lines.find((l) => l.name === d))
    .filter((l): l is LineStatus => !!l && !!l.key && !l.error);
  if (read.length >= 2)
    return (
      <ComparePart {...props} line={read[0]} lineKey={read[0].key!} other={read[1].name} fixed />
    );
  return (
    <p className="text-[0.8125rem] text-muted-foreground">
      Select a line it reads, above, to see its strings and compare it.
    </p>
  );
};

/* A part: its question (with the controls that pick what it asks about),
   what sits on the question's row, a row of settings, then its answer. */
const Part = ({
  id,
  question,
  aside,
  settings,
  children,
}: {
  id: string;
  question: React.ReactNode;
  aside?: React.ReactNode;
  settings?: React.ReactNode;
  children: React.ReactNode;
}) => (
  <section id={`part-${id}`} className="flex flex-col gap-3 min-w-0 pt-5 border-t border-rule first-of-type:border-t-0 first-of-type:pt-0">
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5 min-h-7">
      <h3 className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[0.875rem] font-medium text-foreground">
        {question}
      </h3>
      {aside}
    </div>
    {settings && (
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 font-mono text-xs text-muted-foreground">
        {settings}
      </div>
    )}
    {children}
  </section>
);

type PartProps = InspectorProps & { lineKey: string };

/* The answer to `request` under `cacheKey`, asked for when first shown. One
   the visitor stopped is asked again when they say so (`retry`). */
function useAnalysis<T>(cacheKey: string | null, source: string, request: () => object) {
  useAnswers();
  const [unavailable, setUnavailable] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  // An answer dropped from the cache (it keeps the latest few hundred) while
  // on screen is asked for again.
  const missing = !!cacheKey && !peek(cacheKey) && !isRunning(cacheKey);
  useEffect(() => {
    if (!cacheKey || peek(cacheKey) || isRunning(cacheKey)) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setUnavailable(null);
    analyze(cacheKey, { source, ...request() }).catch((err: Error) =>
      setUnavailable(err instanceof CancelledError ? STOPPED : err.message),
    );
    // `request` is derived from the same inputs as `cacheKey`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cacheKey, attempt, missing]);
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

/* `value` between quotes, every character outside printable ASCII written
   `\u{hex}`, as in a Rust string or a pattern, the escapes muted. */
const HexQuoted = ({ value }: { value: string }) => {
  const parts: React.ReactNode[] = [];
  let plain = "";
  const flush = () => {
    if (plain) parts.push(plain);
    plain = "";
  };
  for (const char of value) {
    const code = char.codePointAt(0)!;
    if (code >= 0x20 && code <= 0x7e) {
      plain += char === '"' || char === "\\" ? `\\${char}` : char;
      continue;
    }
    flush();
    parts.push(
      <span key={parts.length} className="opacity-60">
        {`\\u{${code.toString(16).toUpperCase()}}`}
      </span>,
    );
  }
  flush();
  return <>&quot;{parts}&quot;</>;
};

/* A string as the strings it lists show: quoted, so "" and spaces show, or,
   with `hex`, its characters outside printable ASCII as `\u{…}`. With
   `onTest`, a click adds it (as it is) to Test. */
const Quoted = ({
  value,
  tone,
  hex = false,
  onTest,
}: {
  value: string;
  tone: string;
  hex?: boolean;
  onTest?: (value: string) => void;
}) => {
  const text = hex ? <HexQuoted value={value} /> : JSON.stringify(value);
  return onTest ? (
    <button
      type="button"
      onClick={() => onTest(value)}
      title="Add to Test"
      className={`${tone} whitespace-pre cursor-pointer hover:underline decoration-dotted underline-offset-4`}
    >
      {text}
    </button>
  ) : (
    <span className={`${tone} whitespace-pre`}>{text}</span>
  );
};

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
    <p className="text-[0.8125rem] text-muted-foreground">
      {data.empty ? (
        "Matches no string."
      ) : data.total ? (
        <>
          Matches <span className="font-mono text-overlap">every string</span>.
        </>
      ) : (
        <>
          Matches <span className="font-mono text-overlap">{count}</span>, of length{" "}
          <span className="font-mono text-foreground">{lengthText(data.length)}</span>.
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

/* A tick or a cross. Test's crosses are muted: red there would read as the
   other line of Compare, or as an error. */
const Tick = ({ ok, tone }: { ok: boolean; tone?: string }) => (
  <svg
    viewBox="0 0 16 16"
    role="img"
    aria-label={ok ? "matches" : "does not match"}
    className={`w-3.5 h-3.5 shrink-0 fill-none stroke-current [stroke-width:1.75] [stroke-linecap:round] [stroke-linejoin:round] ${tone ?? (ok ? "text-overlap" : "text-muted-foreground")}`}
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
      id="test"
      question={<label htmlFor="match-inputs">Does it match these?</label>}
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

/* A small boxed field for the parts' settings. */
const fieldClass =
  "h-6 px-1.5 rounded-(--radius) border border-rule bg-transparent hover:border-mute focus:border-set-a focus:outline-none font-mono text-xs text-foreground text-center placeholder:text-muted-foreground transition-colors";

/* One side of a two-way switch, filled when it is the one on. */
const modeClass = (on: boolean) =>
  `px-2 py-0.5 cursor-pointer transition-colors ${on ? "bg-(--set-a-05) text-set-a" : "text-muted-foreground hover:text-foreground"}`;

const StringsPart = ({ lineKey, line, source, strings, onStrings, onTest, hex, onHex }: PartProps) => {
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
      id="strings"
      question="Strings it matches"
      aside={
        <span className="flex items-center gap-2">
          <span role="group" aria-label="Order" className="inline-flex rounded-(--radius) border border-rule overflow-hidden font-mono text-xs">
            <button
              type="button"
              aria-pressed={random}
              onClick={() => onStrings({ ...strings, order: "random", limit: STRINGS_PAGE })}
              className={modeClass(random)}
            >
              random
            </button>
            <button
              type="button"
              aria-pressed={!random}
              onClick={() => onStrings({ ...strings, order: "shortest", limit: STRINGS_PAGE })}
              className={`${modeClass(!random)} border-l border-rule`}
            >
              shortest
            </button>
          </span>
          {random && (
            <button
              type="button"
              onClick={() => {
                onStrings({ ...strings, seed: seed + 1, limit: STRINGS_PAGE });
                track("notebook_strings_shuffled");
              }}
              aria-label="Draw other strings"
              title="Draw other strings"
              className="p-1 rounded-(--radius) border border-rule cursor-pointer text-muted-foreground hover:text-foreground hover:border-mute transition-colors"
            >
              <Dices aria-hidden className="w-3.5 h-3.5" />
            </button>
          )}
        </span>
      }
      settings={
        <>
          <span className="flex items-center gap-1.5">
            <label className="flex items-center gap-1.5">
              length
              <input
                aria-label="Shortest length"
                inputMode="numeric"
                value={draft.minLength}
                onChange={(e) => setDraft({ ...draft, minLength: number(e.target.value, 0)! })}
                className={`${fieldClass} w-9`}
              />
            </label>
            to
            <input
              aria-label="Longest length"
              inputMode="numeric"
              placeholder="∞"
              value={draft.maxLength ?? ""}
              onChange={(e) => setDraft({ ...draft, maxLength: number(e.target.value, null) })}
              className={`${fieldClass} w-9`}
            />
          </span>
          <label className="flex items-center gap-1.5">
            made of
            <input
              aria-label="Characters, as a character class"
              placeholder="any character"
              spellCheck={false}
              value={draft.charset}
              onChange={(e) => setDraft({ ...draft, charset: e.target.value })}
              className={`${fieldClass} w-28 text-set-a`}
            />
          </label>
          <label
            className="flex items-center gap-1.5 cursor-pointer"
            title="Show each character outside printable ASCII as \u{hex}, for those a font cannot draw"
          >
            <input
              type="checkbox"
              checked={hex}
              onChange={(e) => onHex(e.target.checked)}
              className="accent-set-a cursor-pointer"
            />
            {"show as \\u{…}"}
          </label>
        </>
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
            <Quoted key={i} value={s} tone="text-overlap" hex={hex} onTest={onTest} />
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

/* A select drawn as a small box with a chevron, inside a part's question. */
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
  <span className="relative inline-flex items-center min-w-0 max-w-full">
    <select
      aria-label={label}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      // The list takes the page's colours, not the value's ink.
      className={`select-list appearance-none max-w-full truncate bg-transparent pl-2 pr-6 py-0.5 rounded-(--radius) border border-rule hover:border-mute focus:border-set-a focus:outline-none font-mono text-[0.8125rem] font-normal ${tone} cursor-pointer transition-colors [&_option]:bg-background [&_option]:text-foreground`}
    >
      {children}
    </select>
    <ChevronDown aria-hidden className="pointer-events-none absolute right-1.5 w-3 h-3 text-muted-foreground" />
  </span>
);

/* A swatch of a Compare colour, beside the part it names. */
const Swatch = ({ tone }: { tone: string }) => (
  <span aria-hidden className={`inline-block w-2.5 h-2.5 rounded-[2px] shrink-0 ${tone}`} />
);

/* `fixed`: the other line is given (an `assert` line's), not picked. */
const ComparePart = (props: PartProps & { fixed?: boolean }) => {
  const { lineKey, line, source, fixed } = props;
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
  // The relation as a sentence, the answer to the part's question.
  const A = <span className="font-mono text-set-a">{a}</span>;
  const B = <span className="font-mono text-set-b">{b}</span>;
  const relation = !data ? null : data.equivalent ? (
    <>{A} and {B} match the same strings.</>
  ) : data.subset ? (
    <>Every string {A} matches, {B} matches too.</>
  ) : data.superset ? (
    <>{A} matches every string {B} matches, and more.</>
  ) : data.disjoint ? (
    <>{A} and {B} have no string in common.</>
  ) : (
    <>{A} and {B} overlap.</>
  );
  const word = !data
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
  const rows: [React.ReactNode, string[], string, string][] = data
    ? [
        [<>only in {a}</>, data.onlyTarget, "text-set-a", "bg-set-a"],
        ["in both", data.both, "text-overlap", "bg-overlap"],
        [<>only in {b}</>, data.onlyOther, "text-set-b", "bg-set-b"],
      ]
    : [];
  return (
    <Part
      id="compare"
      question={
        <>
          How does <span className="font-mono text-set-a">{a}</span> compare with
          <span className="inline-flex items-center gap-0.5 min-w-0">
            {fixed ? (
              <span className="font-mono text-set-b">{b}</span>
            ) : (
              <InlineSelect label="Compare with" value={b} onChange={props.onOther} tone="text-set-b">
                {candidates.map((l) => (
                  <option key={l.name}>{l.name}</option>
                ))}
              </InlineSelect>
            )}
            ?
          </span>
        </>
      }
    >
      {error ? (
        <Failed retry={retry}>{error}</Failed>
      ) : !data ? (
        <Computing section="compare" />
      ) : (
        <>
        <p className="flex items-center gap-3 text-[0.9375rem]">
          <Venn comparison={data} label={word} className="w-11 h-auto shrink-0" />
          <span className={data.equivalent ? "text-overlap" : "text-foreground"}>{relation}</span>
        </p>
        <dl className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-1.5 font-mono text-[0.8125rem]">
          {rows.map(([label, values, tone, swatch], i) => (
            <div key={i} className="contents">
              <dt className="flex items-center gap-1.5 self-start h-5 text-xs text-muted-foreground">
                <Swatch tone={swatch} />
                {label}
              </dt>
              <dd className="flex flex-wrap gap-x-3 gap-y-0.5 min-w-0">
                {values.length === 0 ? (
                  <span className="text-muted-foreground">none</span>
                ) : (
                  values.map((v, j) => (
                    <Quoted key={j} value={v} tone={tone} hex={props.hex} onTest={props.onTest} />
                  ))
                )}
              </dd>
            </div>
          ))}
        </dl>
        </>
      )}
    </Part>
  );
};

/* A pattern line's own pattern, as written between its slashes (`\/` read as
   a slash), or null for a line computed from others. */
const ownPattern = (source: string, line: LineStatus) => {
  if (line.deps.length || !/: Term = /.test(line.rust ?? "")) return null;
  const written = (source.split("\n")[line.line - 1] ?? "").match(/=\s*\/((?:\\.|[^\\/])*)\//);
  return written ? written[1].replace(/\\\//g, "/") : null;
};

/* How long a pattern is beside the line's own: "4 characters shorter than
   yours". */
const againstYours = (length: number, yours: number) =>
  length < yours
    ? `${characters(yours - length)} shorter than yours`
    : length > yours
      ? `${characters(length - yours)} longer than yours`
      : "as long as yours";

/* For a line computed from others, "Write it as": a pattern for it, or its
   automaton. For a pattern line, "Rewrite it as": another way to write the
   strings it already matches, set beside the line's own pattern. */
const ConvertPart = ({ lineKey, line, source, format, onFormat, onAddLine, lines }: PartProps) => {
  useAnswers();
  const yours = ownPattern(source, line);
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

  const taken = new Set(lines.map((l) => l.name));
  let newName = `${line.name}_pattern`;
  for (let i = 2; taken.has(newName); i++) newName = `${line.name}_pattern${i}`;

  const action = `${capLabel} hover:text-foreground transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-default`;
  return (
    <Part
      id="convert"
      question={
        <>
          {yours === null ? "Write it as" : "Rewrite it as"}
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
          {answer?.data?.type === "regex" && answer.data.value !== yours && (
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
          {/* What the conversion guarantees: the pattern is the line's language,
              exactly (state elimination by construction, a model's proposal
              checked against the automaton). */}
          <p className="flex items-start gap-1.5 text-[0.8125rem] text-foreground">
            <Check aria-hidden className="w-3.5 h-3.5 mt-0.5 shrink-0 text-overlap" />
            <span>
              Matches exactly the strings <span className="font-mono text-overlap">{line.name}</span> matches: a
              regex you can use in its place.
            </span>
          </p>
          <p className="flex flex-wrap items-center gap-x-3 gap-y-0.5 font-mono text-xs text-muted-foreground">
            <span>{characters(answer.data.value.length)}</span>
            {yours !== null && (
              <span className={answer.data.value.length < yours.length ? "text-overlap" : undefined}>
                {answer.data.value === yours
                  ? "the same pattern as yours"
                  : againstYours(answer.data.value.length, yours.length)}
              </span>
            )}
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
