/* The notebook demo's state: what each line is (`status`, run as the visitor
   types), the analyses of a line (computed when a section first shows them, then
   kept), the address bar that carries a notebook, and the notebook the browser
   keeps for the next visit.

   An analysis is keyed by the line's `key` (wasm/src/notebook.rs), which
   changes when the line's term changes and only then: editing one line keeps
   every analysis of the lines it does not reach. */

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { EngineUnavailableError, notebook } from "./engine";
import type { Model } from "./models";

/* A line of the notebook. An `assert` line has no name or key, and `check`
   says whether it holds and why. */
export type LineStatus = {
  line: number;
  name: string | null;
  key: string | null;
  deps: string[];
  rust: string | null;
  /* The line's variable in the Rust program: its name, or the one a name
     Rust keeps is renamed to (`type` is `type_`). */
  rustName: string | null;
  length: [number | null, number | null] | null;
  error: { message: string; from: number; to: number } | null;
  check: { passed: boolean; message: string } | null;
};

/* `log10`: the count of a finite language too large for an integer, as its
   base-10 logarithm. */
export type Facts = {
  cardinality:
    | { kind: "integer"; value: number }
    | { kind: "infinite" }
    | { kind: "bigInteger"; log10: number };
  length: [number | null, number | null];
  finite: boolean;
  empty: boolean;
  total: boolean;
};

export type Comparison = {
  equivalent: boolean;
  subset: boolean;
  superset: boolean;
  disjoint: boolean;
  onlyTarget: string[];
  both: string[];
  onlyOther: string[];
};

export type Conversion = { type: "regex" | "dot"; value: string };


/* Time between the last keystroke and running the notebook. */
const STATUS_DELAY_MS = 200;

/* The lines of `source`, run after the visitor stops typing. While a run is
   under way the previous lines stay, so the editor never flickers.
   `evaluated` is the source they were run from; `running` says a run is
   under way. */
export function useStatus(source: string) {
  const [lines, setLines] = useState<LineStatus[]>([]);
  const [evaluated, setEvaluated] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const latest = useRef(0);
  useEffect(() => {
    const run = ++latest.current;
    const timer = setTimeout(
      () => {
        setRunning(true);
        notebook<{ lines: LineStatus[] }>({ source, analysis: { kind: "status" } })
          .then((answer) => {
            if (run !== latest.current) return;
            setLines(answer.lines);
            setEvaluated(source);
            setError(null);
            setRunning(false);
          })
          .catch((err: Error) => {
            if (run !== latest.current) return;
            setError(err.message);
            setRunning(false);
          });
      },
      // The first run is not a keystroke: no wait.
      run === 1 ? 0 : STATUS_DELAY_MS,
    );
    return () => clearTimeout(timer);
  }, [source]);
  return { lines, evaluated, running, error };
}

/* ---- Analyses ---- */

type Answer = { data?: unknown; error?: string };

const answers = new Map<string, Answer>();
/* How many answers are kept, the oldest dropped first: a long session of
   edits would otherwise keep every answer it ever asked for. */
const ANSWERS_KEPT = 400;

function keep(cacheKey: string, answer: Answer) {
  answers.set(cacheKey, answer);
  while (answers.size > ANSWERS_KEPT) answers.delete(answers.keys().next().value!);
}
const running = new Map<string, Promise<void>>();
const listeners = new Set<() => void>();
let version = 0;

function changed() {
  version++;
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/* Re-renders the caller whenever an analysis lands or starts; returns a
   number that changes each time. */
export function useAnswers() {
  return useSyncExternalStore(
    subscribe,
    () => version,
    () => 0,
  );
}

/* The answer to `cacheKey`, if it has been computed. */
export function peek<T>(cacheKey: string | null): { data?: T; error?: string } | undefined {
  return cacheKey ? (answers.get(cacheKey) as { data?: T; error?: string }) : undefined;
}

export function isRunning(cacheKey: string | null) {
  return !!cacheKey && running.has(cacheKey);
}

/* Whether an analysis of the line whose key is `lineKey` is under way. */
export function isLineBusy(lineKey: string) {
  for (const key of running.keys()) if (key.split(":")[1] === lineKey) return true;
  return false;
}

/* Computes `request` once under `cacheKey`. An engine that could not load is
   not an answer: the next call tries again. */
export function analyze(cacheKey: string, request: object, model?: Model): Promise<void> {
  if (answers.has(cacheKey)) return Promise.resolve();
  const inFlight = running.get(cacheKey);
  if (inFlight) return inFlight;
  const run = notebook(request, model)
    .then(
      (data) => {
        keep(cacheKey, { data });
      },
      (err: Error) => {
        if (!(err instanceof EngineUnavailableError))
          keep(cacheKey, { error: err.message });
        else throw err;
      },
    )
    .finally(() => {
      running.delete(cacheKey);
      changed();
    });
  running.set(cacheKey, run);
  changed();
  return run;
}

/* The cache key of an analysis of the line whose key is `lineKey`. */
export const analysisKey = (kind: string, lineKey: string, extra = "") =>
  `${kind}:${lineKey}:${extra}`;

/* ---- The address bar ---- */

/* `source` as a compact, URL-safe string: deflated, then base64url. */
export async function encodeSource(source: string): Promise<string> {
  const stream = new Blob([source])
    .stream()
    .pipeThrough(new CompressionStream("deflate-raw"));
  const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
  let binary = "";
  bytes.forEach((b) => (binary += String.fromCharCode(b)));
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/* The most a link's notebook may inflate to: a few thousand lines. A link
   crafted to inflate further (a deflate bomb) would fill the tab's memory. */
const MAX_SOURCE_BYTES = 1_000_000;

export async function decodeSource(encoded: string): Promise<string> {
  const binary = atob(encoded.replace(/-/g, "+").replace(/_/g, "/"));
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  const reader = new Blob([bytes])
    .stream()
    .pipeThrough(new DecompressionStream("deflate-raw"))
    .getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_SOURCE_BYTES) {
      await reader.cancel();
      throw new Error("This notebook is too large.");
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    all.set(chunk, at);
    at += chunk.length;
  }
  return new TextDecoder().decode(all);
}

/* ---- The notebooks the browser keeps ---- */

/* What a notebook shows: its text, the line selected, Compare's other line,
   Convert's format, Test's strings. */
export type Saved = {
  source: string;
  line: string;
  other: string | null;
  format: string;
  inputs: string;
};

/* An open notebook, a tab: what it shows, its title, and the example it was
   opened from, if any. */
export type Tab = Saved & { id: string; title: string; example?: string };

/* The open notebooks and the one on screen. */
export type Workspace = { tabs: Tab[]; active: string };

const WORKSPACE_KEY = "notebook-tabs";
/* Before tabs: the notebook on screen, and the visitor's own one set aside
   while an example was open. Read once, into tabs, then forgotten. */
const OLD_KEYS = ["notebook-mine", "notebook"];

const isSaved = (value: unknown): value is Saved =>
  !!value && typeof (value as Saved).source === "string";

/* Storage can be blocked or full: then nothing is kept. */
function read(key: string): unknown {
  try {
    return JSON.parse(localStorage.getItem(key) ?? "null");
  } catch {
    return null;
  }
}

export function loadWorkspace(): Workspace | null {
  const value = read(WORKSPACE_KEY) as Workspace | null;
  const valid =
    value &&
    Array.isArray(value.tabs) &&
    value.tabs.length > 0 &&
    value.tabs.every((t) => isSaved(t) && typeof t.id === "string" && typeof t.title === "string");
  if (!valid) return null;
  return value.tabs.some((t) => t.id === value.active) ? value : { ...value, active: value.tabs[0].id };
}

export function saveWorkspace(workspace: Workspace) {
  try {
    localStorage.setItem(WORKSPACE_KEY, JSON.stringify(workspace));
    for (const key of OLD_KEYS) localStorage.removeItem(key);
  } catch {
    // Nothing is kept.
  }
}

/* The notebooks kept before tabs, the one last on screen last. */
export const loadOldNotebooks = (): Saved[] => OLD_KEYS.map(read).filter(isSaved);

/* A new tab's id. */
export const newTabId = () => Math.random().toString(36).slice(2, 10);

/* `pattern` as a notebook pattern: between slashes, each slash written `\/`
   (`lex_pattern` in wasm/src/notebook.rs reads it back). */
export const patternLiteral = (pattern: string) => `/${pattern.replace(/\//g, "\\/")}/`;

export type Opening = {
  source: string;
  line: string;
  other?: string;
  format?: string;
};

const MANY = new Set(["union", "intersection", "symmetric_difference", "concat"]);

/* A link to the former one-operation demo (?op=…&a=…&b=…), as a notebook:
   its patterns as lines, its operation as the line it opens on. */
export function fromLegacy(params: URLSearchParams): Opening | null {
  const op = params.get("op");
  const a = params.get("a");
  if (!op || a === null) return null;
  const b = params.get("b") ?? "";
  const format = params.get("format") ?? undefined;
  const lines = [`a = ${patternLiteral(a)}`];
  const two = (rest: string) =>
    [...lines, `b = ${patternLiteral(b)}`, rest].filter(Boolean).join("\n");
  if (MANY.has(op))
    return { source: two(`result = a.${op}(b)`), line: "result", format };
  if (op === "difference")
    return { source: two("result = a.difference(b)"), line: "result", format };
  if (op === "equivalent" || op === "subset")
    return { source: two(""), line: "a", other: "b" };
  if (op === "complement")
    return {
      source: [...lines, "result = a.complement()"].join("\n"),
      line: "result",
      format,
    };
  if (op === "repeat") {
    const min = parseInt(params.get("min") ?? "", 10) || 0;
    const max = parseInt(params.get("max") ?? "", 10);
    const range = Number.isFinite(max) ? `${min}, ${max}` : `${min}, _`;
    return {
      source: [...lines, `result = a.repeat(${range})`].join("\n"),
      line: "result",
      format,
    };
  }
  return {
    source: lines.join("\n"),
    line: "a",
    format: op === "dot" ? "automaton" : format,
  };
}
