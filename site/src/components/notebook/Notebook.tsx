"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import dynamic from "next/dynamic";
import { BookOpen, CircleHelp, Link2 } from "lucide-react";
import posthog, { analyticsEnabled, track } from "../../lib/posthog";
import { type Operation, errorKind, operations, preloadEngine } from "../../lib/engine";
import { type Example, INITIAL, exampleOf } from "../../lib/examples";
import {
  type LineStatus,
  type Saved,
  decodeSource,
  encodeSource,
  fromLegacy,
  isLineBusy,
  keepMine,
  loadMine,
  loadSaved,
  save,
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
import { Examples } from "./Examples";
import {
  CANCEL_AFTER_S,
  Inspector,
  STRINGS_PAGE,
  StopButton,
  type StringsOptions,
  selectionOf,
  useElapsed,
} from "./Inspector";

/* CodeMirror is only needed here, and only in the browser. */
const Editor = dynamic(() => import("./Editor"), {
  ssr: false,
  loading: () => <div className="h-full min-h-[16rem]" />,
});

const DEFAULT_FORMAT = "state_elimination";
const DEFAULT_STRINGS: StringsOptions = {
  limit: STRINGS_PAGE,
  minLength: 0,
  maxLength: null,
  charset: "",
  order: "random",
  seed: 1,
};

/* The inspector's width, in pixels, on screens wide enough to show it beside
   the editor; the editor keeps at least EDITOR_MIN. */
const SIDE_DEFAULT = 520;
const SIDE_MIN = 340;
const EDITOR_MIN = 360;

/* A shared link longer than this gets a word of warning: Discord cuts
   messages at 2,000 characters, and some other apps cut long links. The
   link itself has no limit a browser would hit: the notebook rides after the
   #, never sent to a server. */
const LONG_LINK = 2000;

/* How many lines a notebook reaches for `notebook_grew`, each reported once. */
const GROWTH = [5, 10, 20];

/* A header action: a small-caps word with its icon. */
const action = `${capLabel} flex items-center gap-1.5 cursor-pointer hover:text-foreground transition-colors`;

type Suggestion = { kind: string; text: string };

/* What TRY offers: lines to add, built from the notebook's own lines (the
   selected one and Compare's other), leaving out what it already has. */
function suggestions(named: LineStatus[], source: string, a?: string, b?: string): Suggestion[] {
  const taken = new Set(named.map((l) => l.name));
  const fresh = (name: string) => {
    let candidate = name;
    for (let i = 2; taken.has(candidate); i++) candidate = `${name}${i}`;
    return candidate;
  };
  const list: Suggestion[] = [];
  if (a && b)
    list.push(
      { kind: "assert_subset", text: `assert ${a}.subset(${b})` },
      { kind: "intersection", text: `${fresh(`${a}_and_${b}`)} = ${a}.intersection(${b})` },
      { kind: "difference", text: `${fresh(`${a}_not_${b}`)} = ${a}.difference(${b})` },
      { kind: "assert_equivalent", text: `assert ${a}.equivalent(${b})` },
    );
  if (a)
    list.push(
      { kind: "complement", text: `${fresh(`not_${a}`)} = ${a}.complement()` },
      { kind: "assert_finite", text: `assert ${a}.is_finite()` },
      { kind: "repeat", text: `${fresh(`${a}_twice`)} = ${a}.repeat(2)` },
    );
  list.push({ kind: "pattern", text: `${fresh("word")} = /[a-z]+/` });
  const have = source.split("\n").map((l) => l.replace(/#.*/, "").trim());
  // An expression the notebook has already, under any name, is no news.
  const expression = (text: string) => text.replace(/^\w+ = /, "");
  return list
    .filter((s) => !have.some((l) => l === s.text || expression(l) === expression(s.text)))
    .slice(0, 3);
}

/* The notebook demo, a workspace that fills the window below the bar: the
   editor on the left, under the notebook's title and actions (EXAMPLES,
   SHARE, CHEATSHEET) and over TRY's suggestions; the selected line's
   inspector on the right, the line between them dragged to resize it.
   Stacked on a phone. The address bar carries the notebook (?nb=…), so a
   notebook is shared by its link; links to the former one-operation demo
   (?op=…&a=…) open as a notebook. Without one, the notebook the browser kept
   opens, or the first example. */
export const Notebook = () => {
  const [source, setSource] = useState(INITIAL.source);
  const [selected, setSelected] = useState(INITIAL.line);
  const [rustOpen, setRustOpen] = useState(false);
  const [cheatsheet, setCheatsheet] = useState(false);
  const [examples, setExamples] = useState(false);
  const [other, setOther] = useState<string | null>(INITIAL.other ?? null);
  const [format, setFormat] = useState(INITIAL.format ?? DEFAULT_FORMAT);
  const [inputs, setInputs] = useState(INITIAL.inputs ?? "");
  const [strings, setStrings] = useState<StringsOptions>(DEFAULT_STRINGS);
  const [ops, setOps] = useState<Operation[]>([]);
  // The line the visitor's cursor is on, if they moved it.
  const [cursorLine, setCursorLine] = useState<number | null>(null);
  const [opened, setOpened] = useState(false);
  const [side, setSide] = useState(SIDE_DEFAULT);
  // What SHARE says for a moment after a click: copied, or that the clipboard
  // refused and the address bar holds the link.
  const [shared, setShared] = useState<"copied" | "refused" | null>(null);
  // Said for a moment after SHARE copies a link some apps would cut.
  const [shareNote, setShareNote] = useState<string | null>(null);
  // The visitor's own notebook, set aside while they look at an example.
  const [mine, setMine] = useState<Saved | null>(null);
  // On a phone, after the visitor picks a line: the inspector is below, so
  // a button offers to go there until it is in view.
  const [jumpOffer, setJumpOffer] = useState(false);
  const workspace = useRef<HTMLDivElement>(null);
  const { lines, evaluated, running, error: statusError } = useStatus(source);
  const answered = useAnswers();
  const runningFor = useElapsed(running);

  const apply = (n: Saved) => {
    setSource(n.source);
    setSelected(n.line);
    setOther(n.other);
    setFormat(n.format);
    setInputs(n.inputs);
    setCursorLine(null);
    setStrings(DEFAULT_STRINGS);
  };
  const current = (): Saved => ({ source, line: selected, other, format, inputs });
  const fromExample = (e: Example): Saved => ({
    source: e.source,
    line: e.line,
    other: e.other ?? null,
    format: e.format ?? DEFAULT_FORMAT,
    inputs: e.inputs ?? "",
  });

  // Read the address bar (a static export only has it in the browser): the
  // notebook after the # (`#nb=…`), which browsers never send to a server,
  // or, in links made before it moved there, in the query (`?nb=…`, and the
  // former demo's `?op=…`). A link opened over the visitor's own notebook
  // sets it aside first ("Your notebook" in EXAMPLES). A link pasted into
  // this tab changes only the #: it opens too.
  const openedAt = useRef(0);
  useEffect(() => {
    openedAt.current = Date.now();
    preloadEngine();
    operations().then(setOps, () => {});
    const load = async (first: boolean) => {
      const hash = new URLSearchParams(window.location.hash.slice(1));
      const inHash = hash.has("nb") || hash.has("op");
      const params = inHash ? hash : new URLSearchParams(first ? window.location.search : "");
      const saved = loadSaved();
      let mine = loadMine();
      const setAside = (text: string) => {
        if (saved?.source.trim() && saved.source !== text && !exampleOf(saved.source)) {
          keepMine(saved);
          mine = saved;
        }
      };
      let from = "default";
      const nb = params.get("nb");
      const legacy = fromLegacy(params);
      if (nb) {
        try {
          const text = await decodeSource(nb);
          setAside(text);
          setSource(text);
          setSelected(params.get("line") ?? "");
          setOther(params.get("other"));
          setInputs(exampleOf(text)?.inputs ?? "");
          setCursorLine(null);
          from = inHash ? "link" : "query_link";
        } catch {
          // A damaged link: the default notebook.
        }
      } else if (legacy) {
        setAside(legacy.source);
        setSource(legacy.source);
        setSelected(legacy.line);
        setOther(legacy.other ?? null);
        setInputs("");
        setCursorLine(null);
        if (legacy.format) setFormat(legacy.format);
        from = "legacy";
      } else if (!first) {
        // The # changed to something that is not a notebook.
        return;
      } else if (saved) {
        apply(saved);
        from = "saved";
      }
      setMine(mine);
      const f = params.get("format");
      if (f) setFormat(f);
      setOpened(true);
      track("notebook_opened", { from });
    };
    load(true);
    const onHash = () => load(false);
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  /* The address bar's fragment for what is on screen. */
  const fragment = async () => {
    const params = new URLSearchParams();
    params.set("nb", await encodeSource(source));
    if (selected) params.set("line", selected);
    if (other) params.set("other", other);
    params.set("format", format);
    return params.toString();
  };

  // …and write it back, so the address bar always shares what is on screen,
  // and the browser keeps it for the next visit.
  useEffect(() => {
    if (!opened) return;
    let cancelled = false;
    const timer = setTimeout(async () => {
      const f = await fragment();
      if (cancelled) return;
      // The query of an older link goes: the notebook lives after the #.
      window.history.replaceState(null, "", `${window.location.pathname}#${f}`);
      save(current());
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
    // `fragment` and `current` read these.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [opened, source, selected, other, format, inputs]);

  // The cursor's line is the selected one, once the engine has run it: a
  // line being typed is selected when its status arrives. An `assert` line
  // is selected by its number (`@4`).
  useEffect(() => {
    const at = lines.find((l) => l.line === cursorLine);
    if (!at) return;
    const id = selectionOf(at);
    if (id === selected) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setSelected(id);
    setJumpOffer(true);
    // Only the cursor and the lines move the selection here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lines, cursorLine]);

  const named = lines.filter((l) => l.name);
  const line: LineStatus | undefined =
    lines.find((l) => selectionOf(l) === selected) ?? named[0];

  // The offer to go to the inspector stands until its header is in view, on
  // a screen too narrow to show it beside the editor.
  useEffect(() => {
    if (!jumpOffer) return;
    const check = () => {
      const top = document.getElementById("inspector")?.getBoundingClientRect().top ?? 0;
      if (!window.matchMedia("(max-width: 1023px)").matches || top < window.innerHeight - 200)
        setJumpOffer(false);
    };
    check();
    window.addEventListener("scroll", check, { passive: true });
    return () => window.removeEventListener("scroll", check);
  }, [jumpOffer, selected]);

  // The cursor on a comment leaves the inspector where it was: say so.
  const cursorText = cursorLine ? source.split("\n")[cursorLine - 1] : undefined;
  const cursorNote =
    line && cursorLine && cursorLine !== line.line && /^\s*#/.test(cursorText ?? "")
      ? `Line ${cursorLine} is a comment: still inspecting line ${line.line}.`
      : undefined;

  // Reports errors once per line and kind, never their text (patterns), and
  // checks once per line and answer.
  const reported = useRef(new Set<string>());
  useEffect(() => {
    if (!analyticsEnabled) return;
    for (const l of lines) {
      const id = l.error
        ? `${l.line}:${errorKind(l.error.message)}`
        : l.check
          ? `${l.line}:check:${l.check.passed}`
          : null;
      if (!id || reported.current.has(id)) continue;
      reported.current.add(id);
      if (l.error) posthog.capture("notebook_error", { kind: errorKind(l.error.message), section: "status" });
      else posthog.capture("notebook_assertion", { passed: l.check!.passed });
    }
  }, [lines]);

  // How far the visitor takes a notebook: their first edit, then the sizes
  // it grows to.
  const edited = useRef(false);
  const grew = useRef(new Set<number>());
  const onEdit = () => {
    if (edited.current) return;
    edited.current = true;
    track("notebook_edited", {
      seconds: Math.round((Date.now() - openedAt.current) / 1000),
      example: exampleOf(evaluated ?? source)?.id ?? null,
    });
  };
  useEffect(() => {
    if (!edited.current) return;
    const count = lines.filter((l) => !l.error && (l.name || l.check)).length;
    for (const size of GROWTH)
      if (count >= size && !grew.current.has(size)) {
        grew.current.add(size);
        track("notebook_grew", { lines: size });
      }
  }, [lines]);

  /* Each line's mark. A line is not run yet when its text changed since the
     last run, or when it reads such a line; it is running while a run that
     covers it is under way, or while one of its analyses is. An `assert`
     line holds or fails, and says why when it fails. Blank lines and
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
      else if (status.check)
        map.set(
          n,
          status.check.passed
            ? { state: "passed", title: `Holds: ${status.check.message}` }
            : { state: "failed", title: `Fails: ${status.check.message}`, note: status.check.message },
        );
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

  /* Adds `text` as the last line, and selects it if it defines a term. */
  const addLine = (text: string) => {
    setCursorLine(null);
    setSource((s) => (s.trim() ? `${s.replace(/\n*$/, "")}\n${text}` : text));
    if (!text.startsWith("assert ")) setSelected(text.split(" ")[0]);
  };

  /* Opens `next`, first setting the visitor's own notebook aside: one that
     is not an unedited example. */
  const open = (next: Saved) => {
    if (!exampleOf(source) && source.trim()) {
      keepMine(current());
      setMine(current());
    }
    apply(next);
    setExamples(false);
  };

  const share = async () => {
    const url = `${window.location.origin}${window.location.pathname}#${await fragment()}`;
    window.history.replaceState(null, "", url);
    try {
      await navigator.clipboard.writeText(url);
      setShared("copied");
    } catch {
      setShared("refused");
    }
    setShareNote(
      url.length > LONG_LINK
        ? `This link is ${url.length.toLocaleString("en-US")} characters long: some apps cut links past ${LONG_LINK.toLocaleString("en-US")} (Discord, for one).`
        : null,
    );
    setTimeout(() => setShared(null), 2500);
    setTimeout(() => setShareNote(null), 8000);
    track("notebook_shared", { example: exampleOf(source)?.id ?? null, long: url.length > LONG_LINK });
  };

  const valid = named.filter((l) => l.key && !l.error);
  // What TRY and VIEW CODE are about: the line, or the first line an
  // `assert` line reads, and the line it is compared with: Compare's, or the
  // second line the `assert` line reads.
  const subject = line?.name ?? line?.deps[0];
  const others = valid.filter((l) => l.name !== subject);
  const preferred = line && !line.name ? line.deps[1] : other;
  const otherName = (others.find((l) => l.name === preferred) ?? others[0])?.name ?? undefined;
  const tries = suggestions(
    valid,
    source,
    line && !line.error ? subject : valid.at(-1)?.name ?? undefined,
    otherName,
  );

  const view: NotebookView | null = subject
    ? {
        target: subject,
        inputs: inputs.split("\n"),
        strings,
        other: otherName,
        format,
      }
    : null;
  const code = view ? generateNotebookSnippet(lines, view) : "";

  const rust = view && (
    <div className="flex flex-col gap-3 p-5">
      <p className="text-[0.8125rem] text-muted-foreground">
        The notebook as a program: each <span className="font-mono">assert</span> as an{" "}
        <span className="font-mono">assert!</span>, then what the inspector shows for{" "}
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
        onTabChange={(file) => track("notebook_rust_file", { file })}
        onCopy={(file) => track("notebook_code_copied", { file })}
      />
    </div>
  );

  return (
    // ph-no-capture: PostHog's autocapture skips the notebook, whose buttons
    // and links carry what the visitor typed (strings, lines); its own
    // `track` events say how it is used.
    <div className="ph-no-capture flex flex-col min-w-0 border-y border-rule lg:h-[calc(100dvh-4rem)]">
      <div
        ref={workspace}
        style={{ "--side": `${side}px` } as React.CSSProperties}
        className="flex-1 min-h-0 grid lg:grid-cols-[minmax(0,1fr)_auto_var(--side)]"
      >
        <section aria-label="Notebook" className="flex flex-col min-w-0 min-h-0">
          <header className="shrink-0 flex flex-wrap items-center justify-between gap-x-6 gap-y-2 px-5 py-3 border-b border-rule">
            <div className="min-w-0">
              <h1 className="font-mono text-[0.8125rem] font-bold">Regex notebook</h1>
              <p className="text-xs text-muted-foreground">
                Combine regexes line by line, count and compare what they match, and{" "}
                <span className="font-mono">assert</span> what must hold. It all runs in your browser.
              </p>
            </div>
            <nav aria-label="Notebook actions" className="flex items-center gap-4">
              <button
                type="button"
                onClick={() => {
                  setExamples(true);
                  track("notebook_examples_opened");
                }}
                className={action}
              >
                <BookOpen aria-hidden className="w-3.5 h-3.5" />
                EXAMPLES
              </button>
              <button type="button" onClick={share} className={action}>
                <Link2 aria-hidden className="w-3.5 h-3.5" />
                {shared === "copied" ? "LINK COPIED" : shared === "refused" ? "COPY THE ADDRESS BAR" : "SHARE"}
              </button>
              <button
                type="button"
                onClick={() => {
                  setCheatsheet(true);
                  track("notebook_cheatsheet_opened");
                }}
                className={action}
              >
                <CircleHelp aria-hidden className="w-3.5 h-3.5" />
                CHEATSHEET
              </button>
            </nav>
            {shareNote && (
              <p role="status" className="basis-full text-xs text-muted-foreground">
                {shareNote}
              </p>
            )}
          </header>
          <Cheatsheet open={cheatsheet} onClose={() => setCheatsheet(false)} operations={ops} />
          <Examples
            open={examples}
            onClose={() => setExamples(false)}
            current={source}
            mine={mine && mine.source !== source ? mine : null}
            onExample={(e) => {
              open(fromExample(e));
              track("notebook_example_opened", { example: e.id });
            }}
            onMine={() => {
              const restored = mine!;
              open(restored);
              track("notebook_example_opened", { example: "mine" });
            }}
          />
          <div className="flex-1 min-h-0">
            <Editor
              value={source}
              onChange={setSource}
              onEdit={onEdit}
              onLine={setCursorLine}
              lines={lines}
              marks={marks}
              selected={line?.line ?? null}
              operations={ops}
            />
          </div>
          {running && runningFor >= CANCEL_AFTER_S ? (
            <p className="shrink-0 flex items-center gap-3 px-5 py-2.5 border-t border-rule font-mono text-[0.8125rem] text-muted-foreground">
              running <span className="tabular-nums">{runningFor} s</span>
              <StopButton section="status" />
            </p>
          ) : (
            statusError && (
              <p className="shrink-0 px-5 py-2.5 border-t border-rule font-mono text-[0.8125rem] text-set-b">
                {statusError === "Stopped." ? "Stopped: edit a line to run the notebook again." : statusError}
              </p>
            )
          )}
          {tries.length > 0 && (
            <div className="shrink-0 flex flex-wrap items-baseline gap-x-4 gap-y-1 px-5 py-2.5 border-t border-rule font-mono text-[0.8125rem]">
              <span className={capLabel}>TRY</span>
              {tries.map((s) => (
                <button
                  key={s.text}
                  type="button"
                  onClick={() => {
                    addLine(s.text);
                    track("notebook_try_clicked", { suggestion: s.kind });
                  }}
                  title="Add this line"
                  className="text-left text-muted-foreground hover:text-foreground cursor-pointer transition-colors"
                >
                  <span className="text-set-a">+</span> {s.text}
                </button>
              ))}
            </div>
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

        {jumpOffer && line && (
          <button
            type="button"
            onClick={() => {
              document.getElementById("inspector")?.scrollIntoView({ behavior: "smooth" });
              setJumpOffer(false);
            }}
            className="lg:hidden fixed z-20 bottom-4 inset-x-0 mx-auto w-fit max-w-[calc(100vw-2rem)] truncate px-3 py-1.5 rounded-full border border-rule bg-background shadow-lg font-mono text-xs text-foreground cursor-pointer"
          >
            ↓ Inspecting <span className="font-bold">{line.name ?? `line ${line.line}`}</span>
          </button>
        )}
        {line && (
          <Inspector
            className="border-t border-rule lg:border-t-0"
            source={source}
            lines={lines}
            line={line}
            rustOpen={rustOpen}
            onRustOpen={(o) => {
              setRustOpen(o);
              if (o) track("notebook_rust_opened");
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
            onAddLine={addLine}
            onSelect={(l) => {
              setCursorLine(null);
              setSelected(selectionOf(l));
            }}
            cursorNote={cursorNote}
            onTest={(value) => {
              setInputs((i) => {
                const list = i.split("\n");
                if (list.includes(value)) return i;
                return i.trim() ? `${i.replace(/\n*$/, "")}\n${value}` : value;
              });
              track("notebook_string_tested");
            }}
          />
        )}
      </div>
    </div>
  );
};
