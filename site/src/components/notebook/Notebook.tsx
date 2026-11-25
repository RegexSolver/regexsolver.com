"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import dynamic from "next/dynamic";
import { CircleHelp } from "lucide-react";
import posthog, { analyticsEnabled } from "../../lib/posthog";
import { type Operation, errorKind, operations, preloadEngine } from "../../lib/engine";
import { INITIAL } from "../../lib/examples";
import {
  type LineStatus,
  decodeSource,
  encodeSource,
  fromLegacy,
  isLineBusy,
  useAnswers,
  useStatus,
} from "../../lib/notebook";
import {
  type NotebookView,
  generateNotebookSnippet,
  notebookTabs,
  usesModel,
} from "../../lib/generateCode";
import { REGEXSOLVER_VERSION } from "../../lib/engineVersion";
import { docsAt } from "../../lib/docs";
import { CustomCodeTabs } from "../CustomCodeTabs";
import { Link } from "../ui/Link";
import { capLabel } from "../ui/form";
import { Cheatsheet } from "./Cheatsheet";
import type { Mark } from "./Editor";
import {
  Inspector,
  STRINGS_PAGE,
  type StringsOptions,
} from "./Inspector";

/* CodeMirror is only needed here, and only in the browser. */
const Editor = dynamic(() => import("./Editor"), {
  ssr: false,
  loading: () => <div className="h-full min-h-[16rem]" />,
});

const DEFAULT_FORMAT = "kleene2-5m-b16-t128";
const DEFAULT_STRINGS: StringsOptions = {
  limit: STRINGS_PAGE,
  minLength: 0,
  maxLength: null,
  charset: "",
};

/* The inspector's width, in pixels, on screens wide enough to show it beside
   the editor; the editor keeps at least EDITOR_MIN. */
const SIDE_DEFAULT = 520;
const SIDE_MIN = 340;
const EDITOR_MIN = 360;

/* The notebook demo, a workspace that fills the window below the bar: the
   editor on the left, the selected line's inspector on the right, the line
   between them dragged to resize it. Stacked on a phone. The address bar
   carries the notebook (?nb=…), so a notebook is shared by its link; links to
   the former one-operation demo (?op=…&a=…) open as a notebook. */
export const Notebook = () => {
  const [source, setSource] = useState(INITIAL.source);
  const [selected, setSelected] = useState(INITIAL.line);
  const [rustOpen, setRustOpen] = useState(false);
  const [cheatsheet, setCheatsheet] = useState(false);
  const [other, setOther] = useState<string | null>(INITIAL.other);
  const [format, setFormat] = useState(DEFAULT_FORMAT);
  const [inputs, setInputs] = useState(INITIAL.inputs);
  const [strings, setStrings] = useState<StringsOptions>(DEFAULT_STRINGS);
  const [ops, setOps] = useState<Operation[]>([]);
  // The line the visitor's cursor is on, if they moved it.
  const [cursorLine, setCursorLine] = useState<number | null>(null);
  const [opened, setOpened] = useState(false);
  const [side, setSide] = useState(SIDE_DEFAULT);
  const workspace = useRef<HTMLDivElement>(null);
  const { lines, evaluated, running, error: statusError } = useStatus(source);
  const answered = useAnswers();

  // Read the address bar once (a static export only has it in the browser).
  useEffect(() => {
    preloadEngine();
    operations().then(setOps, () => {});
    const params = new URLSearchParams(window.location.search);
    const load = async () => {
      const nb = params.get("nb");
      if (nb) {
        try {
          const text = await decodeSource(nb);
          setSource(text);
          setSelected(params.get("line") ?? "");
          setOther(params.get("other"));
          setInputs(text === INITIAL.source ? INITIAL.inputs : "");
        } catch {
          // A damaged link: the default notebook.
        }
      } else {
        const legacy = fromLegacy(params);
        if (legacy) {
          setSource(legacy.source);
          setSelected(legacy.line);
          setOther(legacy.other ?? null);
          setInputs("");
          if (legacy.format) setFormat(legacy.format);
        }
      }
      const f = params.get("format");
      if (f) setFormat(f);
      setOpened(true);
    };
    load();
  }, []);

  // …and write it back, so the address bar always shares what is on screen.
  useEffect(() => {
    if (!opened) return;
    let cancelled = false;
    const timer = setTimeout(async () => {
      const params = new URLSearchParams();
      params.set("nb", await encodeSource(source));
      if (selected) params.set("line", selected);
      if (other) params.set("other", other);
      params.set("format", format);
      if (!cancelled)
        window.history.replaceState(null, "", `${window.location.pathname}?${params.toString()}`);
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [opened, source, selected, other, format]);

  // The cursor's line is the selected one, once the engine has named it: a
  // line being typed is selected when its status arrives.
  useEffect(() => {
    const at = lines.find((l) => l.line === cursorLine && l.name);
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (at?.name) setSelected(at.name);
  }, [lines, cursorLine]);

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
      posthog.capture("notebook_error", { kind, section: "status" });
    }
  }, [lines]);

  /* Each line's mark. A line is not run yet when its text changed since the
     last run, or when it reads such a line; it is running while a run that
     covers it is under way, or while one of its analyses is. Blank lines and
     comments get none. */
  const marks = useMemo(() => {
    const map = new Map<number, Mark>();
    const now = source.split("\n");
    const then = evaluated?.split("\n");
    const stale = new Set<number>();
    now.forEach((text, i) => {
      if (then?.[i] !== text) stale.add(i + 1);
    });
    const lineOf = new Map(lines.map((l) => [l.name, l.line]));
    for (const l of lines)
      if (l.deps.some((d) => stale.has(lineOf.get(d) ?? -1))) stale.add(l.line);
    now.forEach((text, i) => {
      const n = i + 1;
      if (/^\s*(#.*)?$/.test(text)) return;
      const status = lines.find((l) => l.line === n);
      if (stale.has(n) || !status)
        map.set(n, running ? { state: "running", title: "Running" } : { state: "pending", title: "Not run yet" });
      else if (status.error) map.set(n, { state: "error", title: status.error.message });
      else if (status.key && isLineBusy(status.key)) map.set(n, { state: "running", title: "Computing" });
      else map.set(n, { state: "done", title: "Run" });
    });
    return map;
    // `answered` changes whenever an analysis starts or lands (`isLineBusy`).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [source, evaluated, lines, running, answered]);

  /* Drags or steps the line between the editor and the inspector. */
  const resizeTo = (width: number) => {
    const area = workspace.current?.getBoundingClientRect();
    if (!area) return;
    setSide(Math.round(Math.min(Math.max(width, SIDE_MIN), area.width - EDITOR_MIN)));
  };

  const others = named.filter((l) => l.name !== line?.name && l.key && !l.error);
  const view: NotebookView | null = line?.name
    ? {
        target: line.name,
        inputs: inputs.split("\n"),
        strings,
        other: (others.find((l) => l.name === other) ?? others[0])?.name ?? undefined,
        format,
      }
    : null;
  const code = view ? generateNotebookSnippet(lines, view) : "";

  const rust = view && (
    <div className="flex flex-col gap-3 p-5">
      <p className="text-[0.8125rem] text-muted-foreground">
        The notebook as a program, printing what the inspector shows for{" "}
        <span className="font-mono">{view.target}</span>. Every answer here comes from this crate,
        compiled to WebAssembly:{" "}
        <Link
          to={docsAt(REGEXSOLVER_VERSION)}
          title="The regexsolver version this demo runs"
          className="font-mono text-foreground hover:text-set-a transition-colors"
        >
          regexsolver {REGEXSOLVER_VERSION}
        </Link>
        .
      </p>
      <CustomCodeTabs
        tabs={notebookTabs(code, REGEXSOLVER_VERSION, usesModel(view))}
        onTabChange={(file) => {
          if (analyticsEnabled) posthog.capture("notebook_rust_file", { file });
        }}
      />
    </div>
  );

  return (
    <div className="flex flex-col min-w-0 border-y border-rule lg:h-[calc(100dvh-4rem)]">
      <h1 className="sr-only">Regex notebook</h1>

      <div
        ref={workspace}
        style={{ "--side": `${side}px` } as React.CSSProperties}
        className="flex-1 min-h-0 grid lg:grid-cols-[minmax(0,1fr)_auto_var(--side)]"
      >
        <section aria-label="Notebook" className="relative flex flex-col min-w-0 min-h-0">
          <button
            type="button"
            onClick={() => {
              setCheatsheet(true);
              if (analyticsEnabled) posthog.capture("notebook_cheatsheet_opened");
            }}
            className={`${capLabel} absolute z-10 bottom-3 right-4 flex items-center gap-1.5 px-2 py-1 rounded-(--radius) bg-background cursor-pointer hover:text-foreground transition-colors`}
          >
            <CircleHelp aria-hidden className="w-3.5 h-3.5" />
            CHEATSHEET
          </button>
          <Cheatsheet open={cheatsheet} onClose={() => setCheatsheet(false)} operations={ops} />
          <div className="flex-1 min-h-0">
            <Editor
              value={source}
              onChange={setSource}
              onLine={setCursorLine}
              lines={lines}
              marks={marks}
              selected={line?.line ?? null}
              operations={ops}
            />
          </div>
          {statusError && (
            <p className="shrink-0 px-5 py-2.5 border-t border-rule font-mono text-[0.8125rem] text-set-b">
              {statusError}
            </p>
          )}
        </section>

        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize the inspector"
          aria-valuenow={side}
          aria-valuemin={SIDE_MIN}
          tabIndex={0}
          onPointerDown={(e) => {
            e.currentTarget.setPointerCapture(e.pointerId);
            e.preventDefault();
          }}
          onPointerMove={(e) => {
            if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
            const area = workspace.current!.getBoundingClientRect();
            resizeTo(area.right - e.clientX);
          }}
          onDoubleClick={() => setSide(SIDE_DEFAULT)}
          onKeyDown={(e) => {
            if (e.key === "ArrowLeft") resizeTo(side + 32);
            else if (e.key === "ArrowRight") resizeTo(side - 32);
            else return;
            e.preventDefault();
          }}
          title="Drag to resize; double-click to reset"
          className="hidden lg:block relative w-px bg-rule cursor-col-resize touch-none transition-colors hover:bg-set-a focus-visible:bg-set-a focus-visible:outline-none before:absolute before:inset-y-0 before:-left-1.5 before:-right-1.5 before:content-['']"
        />

        {line && (
          <Inspector
            className="border-t border-rule lg:border-t-0"
            source={source}
            lines={lines}
            line={line}
            rustOpen={rustOpen}
            onRustOpen={(o) => {
              setRustOpen(o);
              if (analyticsEnabled && o) posthog.capture("notebook_rust_opened");
            }}
            rust={rust}
            other={other}
            onOther={setOther}
            format={format}
            onFormat={setFormat}
            inputs={inputs}
            onInputs={setInputs}
            strings={strings}
            onStrings={setStrings}
            onAddLine={(text) => {
              setCursorLine(null);
              setSource((s) => `${s.replace(/\n*$/, "")}\n${text}`);
              setSelected(text.split(" ")[0]);
            }}
          />
        )}
      </div>
    </div>
  );
};
