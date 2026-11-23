"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import dynamic from "next/dynamic";
import posthog, { analyticsEnabled } from "../../lib/posthog";
import { type Operation, errorKind, operations, preloadEngine } from "../../lib/engine";
import { DEFAULT_EXAMPLE, EXAMPLES, type Example } from "../../lib/examples";
import {
  type Facts,
  type LineStatus,
  type Tab,
  TABS,
  analysisKey,
  decodeSource,
  encodeSource,
  fromLegacy,
  isRunning,
  peek,
  useAnswers,
  useStatus,
} from "../../lib/notebook";
import { generateNotebookSnippet, notebookTabs, usesModel } from "../../lib/generateCode";
import { REGEXSOLVER_VERSION } from "../../lib/engineVersion";
import { docsAt } from "../../lib/docs";
import { CustomCodeTabs } from "../CustomCodeTabs";
import { Link } from "../ui/Link";
import { capLabel } from "../ui/form";
import type { Chip } from "./Editor";
import {
  Inspector,
  STRINGS_LIMIT,
  type StringsOptions,
  lengthText,
} from "./Inspector";

/* CodeMirror is only needed here, and only in the browser. */
const Editor = dynamic(() => import("./Editor"), {
  ssr: false,
  loading: () => <div className="min-h-[7rem]" />,
});

const DEFAULT_FORMAT = "kleene2-5m-b16-t128";
const DEFAULT_STRINGS: StringsOptions = { offset: 0, pathOrder: "sweep", characterOrder: "ascending" };

const shortCount = (facts: Facts) => {
  const c = facts.cardinality;
  return c.kind === "integer" ? c.value.toLocaleString("en-US") : c.kind === "infinite" ? "∞" : "> 4.29 B";
};

/* The notebook demo: lines of terms, the selected line's inspector, and the
   whole as a Rust program. The address bar carries the notebook (?nb=…), so a
   notebook is shared by its link; links to the former one-operation demo
   (?op=…&a=…) open as a notebook. */
export const Notebook = () => {
  const [source, setSource] = useState(DEFAULT_EXAMPLE.source);
  const [selected, setSelected] = useState(DEFAULT_EXAMPLE.line);
  const [tab, setTab] = useState<Tab>("facts");
  const [other, setOther] = useState<string | null>(DEFAULT_EXAMPLE.other);
  const [format, setFormat] = useState(DEFAULT_FORMAT);
  const [inputs, setInputs] = useState(DEFAULT_EXAMPLE.inputs);
  const [strings, setStrings] = useState<StringsOptions>(DEFAULT_STRINGS);
  const [example, setExample] = useState<string | null>(DEFAULT_EXAMPLE.id);
  const [ops, setOps] = useState<Operation[]>([]);
  const [opened, setOpened] = useState(false);
  const [rustOpen, setRustOpen] = useState(false);
  const { lines, error: statusError } = useStatus(source);
  const answered = useAnswers();

  // Read the address bar once (a static export only has it in the browser).
  useEffect(() => {
    preloadEngine();
    operations().then(setOps, () => {});
    const params = new URLSearchParams(window.location.search);
    const open = async () => {
      const nb = params.get("nb");
      if (nb) {
        try {
          const text = await decodeSource(nb);
          setSource(text);
          setSelected(params.get("line") ?? "");
          setOther(params.get("other"));
          setExample(EXAMPLES.find((e) => e.source === text)?.id ?? null);
          setInputs(EXAMPLES.find((e) => e.source === text)?.inputs ?? "");
        } catch {
          // A damaged link: the default notebook.
        }
      } else {
        const legacy = fromLegacy(params);
        if (legacy) {
          setSource(legacy.source);
          setSelected(legacy.line);
          setOther(legacy.other ?? null);
          setExample(null);
          setInputs("");
          setTab(legacy.tab);
          if (legacy.format) setFormat(legacy.format);
        }
      }
      const t = params.get("tab") as Tab | null;
      if (t && TABS.includes(t)) setTab(t);
      const f = params.get("format");
      if (f) setFormat(f);
      setOpened(true);
    };
    open();
  }, []);

  // …and write it back, so the address bar always shares what is on screen.
  useEffect(() => {
    if (!opened) return;
    let cancelled = false;
    const timer = setTimeout(async () => {
      const params = new URLSearchParams();
      params.set("nb", await encodeSource(source));
      if (selected) params.set("line", selected);
      params.set("tab", tab);
      if (tab === "compare" && other) params.set("other", other);
      if (tab === "convert") params.set("format", format);
      if (!cancelled)
        window.history.replaceState(null, "", `${window.location.pathname}?${params.toString()}`);
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [opened, source, selected, tab, other, format]);

  const named = lines.filter((l) => l.name);
  const line: LineStatus | undefined = named.find((l) => l.name === selected) ?? named[0];

  // Reports errors once per line and kind, never their text (patterns).
  const reported = useRef(new Set<string>());
  useEffect(() => {
    if (!analyticsEnabled) return;
    for (const l of lines) {
      if (!l.error) continue;
      const kind = errorKind(l.error.message);
      const id = `${l.line}:${kind}`;
      if (reported.current.has(id)) continue;
      reported.current.add(id);
      posthog.capture("notebook_error", { kind, tab: "status" });
    }
  }, [lines]);

  const chips = useMemo(() => {
    const map = new Map<number, Chip>();
    for (const l of lines) {
      if (l.error) {
        map.set(l.line, { text: l.error.message, tone: "error" });
        continue;
      }
      if (!l.key || !l.length) continue;
      const key = analysisKey("facts", l.key);
      const facts = peek<Facts>(key)?.data;
      const length = `len ${lengthText(l.length)}`;
      map.set(
        l.line,
        isRunning(key)
          ? { text: "computing…", tone: "mute" }
          : facts
            ? { text: `${shortCount(facts)} · ${length}`, tone: "computed" }
            : { text: length, tone: "mute" },
      );
    }
    return map;
    // `answered` changes whenever an analysis `peek` reads lands.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lines, answered]);

  const openExample = (e: Example) => {
    setSource(e.source);
    setSelected(e.line);
    setOther(e.other);
    setInputs(e.inputs);
    setStrings(DEFAULT_STRINGS);
    setExample(e.id);
    if (analyticsEnabled) posthog.capture("notebook_example_opened", { example: e.id });
  };

  const chooseTab = (t: Tab) => {
    setTab(t);
    if (analyticsEnabled) posthog.capture("notebook_tab_opened", { tab: t });
  };

  const view = line?.name
    ? {
        tab,
        target: line.name,
        other:
          (named.find((l) => l.name === other && l.name !== line.name) ??
            named.find((l) => l.name !== line.name))?.name ?? undefined,
        format,
        inputs: inputs.split("\n"),
        limit: STRINGS_LIMIT,
        offset: strings.offset,
        pathOrder: strings.pathOrder,
        characterOrder: strings.characterOrder,
      }
    : null;
  const code = view ? generateNotebookSnippet(lines, view) : "";

  return (
    <div className="space-y-6 min-w-0">
      <div className="space-y-2.5">
        <div className="flex flex-wrap items-baseline gap-x-5 gap-y-1.5">
          <span className={capLabel}>START FROM</span>
          {EXAMPLES.map((e) => (
            <button
              key={e.id}
              type="button"
              onClick={() => openExample(e)}
              className={`text-[0.9375rem] font-medium underline underline-offset-[6px] decoration-2 cursor-pointer transition-colors ${
                e.id === example
                  ? "text-foreground decoration-set-a"
                  : "text-muted-foreground decoration-transparent hover:text-foreground"
              }`}
            >
              {e.title}
            </button>
          ))}
        </div>
        {example && (
          <p className="text-sm text-muted-foreground">
            {EXAMPLES.find((e) => e.id === example)?.question}
          </p>
        )}
      </div>

      <section aria-label="Notebook" className="border border-rule rounded-(--radius) min-w-0">
        <div className="flex flex-wrap justify-between gap-x-4 gap-y-1 px-4 py-3 border-b border-rule">
          <span className={capLabel}>NOTEBOOK</span>
          <span className="font-mono text-[0.6875rem] font-medium tracking-[0.08em] text-muted-foreground">
            TERMS RUN AS YOU TYPE · ANALYSES WHEN YOU OPEN THEM
          </span>
        </div>
        <Editor
          value={source}
          onChange={(text) => {
            setSource(text);
            if (example && text !== EXAMPLES.find((e) => e.id === example)?.source) setExample(null);
          }}
          onLine={(n) => {
            const at = lines.find((l) => l.line === n && l.name);
            if (at?.name) setSelected(at.name);
          }}
          lines={lines}
          chips={chips}
          selected={line?.line ?? null}
          operations={ops}
        />
        <p className="px-4 pb-3 text-[0.8125rem] text-muted-foreground">
          {statusError ? (
            <span className="text-set-b">{statusError}</span>
          ) : (
            <>
              One term per line: a pattern, or an operation on the lines above. Type a dot after a
              name for its operations.
            </>
          )}
        </p>
      </section>

      {line && (
        <Inspector
          source={source}
          lines={lines}
          line={line}
          tab={tab}
          onTab={chooseTab}
          other={other}
          onOther={setOther}
          format={format}
          onFormat={setFormat}
          inputs={inputs}
          onInputs={setInputs}
          strings={strings}
          onStrings={setStrings}
          onAddLine={(text) => {
            setSource((s) => `${s.replace(/\n*$/, "")}\n${text}`);
            setSelected(text.split(" ")[0]);
          }}
        />
      )}

      <div className="relative">
        <button
          type="button"
          onClick={() => setRustOpen((o) => !o)}
          aria-expanded={rustOpen}
          className={`${capLabel} cursor-pointer hover:text-foreground transition-colors`}
        >
          <span className={`inline-block transition-transform ${rustOpen ? "rotate-90" : ""}`}>›</span>{" "}
          THE SAME NOTEBOOK IN RUST
        </button>
        <Link
          to={docsAt(REGEXSOLVER_VERSION)}
          title="The regexsolver version this demo runs"
          className={`${capLabel} absolute top-0 right-0 hover:text-foreground transition-colors`}
        >
          REGEXSOLVER {REGEXSOLVER_VERSION}
        </Link>
        {rustOpen && view && (
          <div className="mt-3 space-y-2">
            <CustomCodeTabs
              tabs={notebookTabs(code, REGEXSOLVER_VERSION, usesModel(view))}
              onTabChange={(file) => {
                if (analyticsEnabled) posthog.capture("notebook_rust_file", { file });
              }}
            />
            <p className="text-[0.8125rem] text-muted-foreground">
              Follows the selected line and tab. Every answer above comes from this crate, compiled
              to WebAssembly.
            </p>
          </div>
        )}
      </div>
    </div>
  );
};
