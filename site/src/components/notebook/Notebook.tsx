"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import dynamic from "next/dynamic";
import { BookOpen, CircleHelp, Link2 } from "lucide-react";
import posthog, { analyticsEnabled, track } from "../../lib/posthog";
import { type Operation, errorKind, operations, preloadEngine } from "../../lib/engine";
import { type Example, INITIAL, exampleOf } from "../../lib/examples";
import {
  type Comparison,
  type LineStatus,
  type Saved,
  type Tab,
  analysisKey,
  decodeSource,
  encodeSource,
  fromLegacy,
  isLineBusy,
  loadOldNotebooks,
  loadWorkspace,
  newTabId,
  peek,
  saveWorkspace,
  useAnswers,
  useStatus,
} from "../../lib/notebook";
import {
  type NotebookView,
  generateNotebookSnippet,
  programTabs,
} from "../../lib/generateCode";
import { REGEXSOLVER_VERSION } from "../../lib/engineVersion";
import { findModel } from "../../lib/models";
import { type Suggestion, applyRename, suggest } from "../../lib/suggestions";
import { docsAt } from "../../lib/docs";
import { CustomCodeTabs } from "../CustomCodeTabs";
import { Link } from "../ui/Link";
import { capLabel } from "../ui/form";
import { Cheatsheet } from "./Cheatsheet";
import type { Mark } from "./Editor";
import { About } from "./About";
import { Examples } from "./Examples";
import { CodeText } from "./PatternText";
import { TabBar } from "./TabBar";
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

/* An empty notebook, as + opens it. */
const BLANK: Saved = { source: "", line: "", other: null, format: DEFAULT_FORMAT, inputs: "" };

/* `title`, or `title 2`, `title 3`… when a tab has it already. */
function uniqueTitle(title: string, tabs: Tab[]) {
  const taken = new Set(tabs.map((t) => t.title));
  let candidate = title;
  for (let i = 2; taken.has(candidate); i++) candidate = `${title} ${i}`;
  return candidate;
}

/* What a notebook is called on its tab when nothing else names it. */
const titleOf = (source: string, fallback: string) => exampleOf(source)?.tab ?? fallback;

/* RegexSolver Notebook, a workspace that fills the window below the bar:
   the editor on the left, under the open notebooks' tabs and the actions
   beside them (EXAMPLES, SHARE, CHEATSHEET), over TRY's suggestions;
   the selected line's inspector on the right, the line between them dragged
   to resize it. Stacked on a phone. The address bar carries the notebook on
   screen (#nb=…), so a notebook is shared by its link; links to the former
   one-operation demo (?op=…&a=…) open as a notebook. The tabs are kept for
   the next visit; the first visit opens the first example. */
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
  // Strings and Compare show characters outside printable ASCII as \u{…}.
  const [hex, setHex] = useState(false);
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
  // The open notebooks and the one on screen, whose live state is the one
  // above (`source`, `selected`…): its entry in `tabs` lags until `snapshot`.
  const [tabs, setTabs] = useState<Tab[]>([]);
  const [active, setActive] = useState("");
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

  /* The tabs, the one on screen up to date. */
  const snapshot = () => tabs.map((t) => (t.id === active ? { ...t, ...current() } : t));

  /* Shows tab `id` of `list` (the tabs as they are about to be). */
  const show = (id: string, list: Tab[]) => {
    const tab = list.find((t) => t.id === id);
    if (!tab) return;
    setTabs(list);
    setActive(id);
    apply(tab);
  };

  /* Opens `n` in a new tab titled `title`, or, with `reuse`, shows the tab
     that already has its text. */
  const openTab = (n: Saved, title: string, { example, reuse = false }: { example?: string; reuse?: boolean } = {}) => {
    const list = snapshot();
    const same = reuse ? list.find((t) => t.source === n.source) : undefined;
    if (same) return show(same.id, list);
    const tab: Tab = { ...n, id: newTabId(), title: uniqueTitle(title, list), example };
    show(tab.id, [...list, tab]);
    track("notebook_tab_opened", { kind: example ? "example" : reuse ? "link" : "new", tabs: list.length + 1 });
  };

  const closeTab = (id: string) => {
    const list = snapshot();
    const at = list.findIndex((t) => t.id === id);
    let rest = list.filter((t) => t.id !== id);
    if (rest.length === 0) rest = [{ ...BLANK, id: newTabId(), title: "Untitled" }];
    if (id === active) show(rest[Math.min(at, rest.length - 1)].id, rest);
    else setTabs(rest);
    track("notebook_tab_closed", { tabs: rest.length });
  };

  /* Shows example `e`: the tab that holds it unedited, or a new one. */
  const openExample = (e: Example) => {
    const list = snapshot();
    const open = list.find((t) => t.example === e.id && t.source === e.source);
    if (open) show(open.id, list);
    else openTab(fromExample(e), e.tab, { example: e.id });
    setExamples(false);
    track("notebook_example_opened", { example: e.id });
  };

  const renameTab = (id: string, title: string) => {
    const name = title.trim();
    const tab = tabs.find((t) => t.id === id);
    if (!name || !tab || name === tab.title) return;
    setTabs(snapshot().map((t) => (t.id === id ? { ...t, title: name } : t)));
    track("notebook_tab_renamed");
  };

  // A link pasted into this tab opens from an event the mount's effect set
  // up: it calls the latest `openTab`.
  const latest = useRef(openTab);
  useEffect(() => {
    latest.current = openTab;
  });

  // Read the address bar (a static export only has it in the browser): the
  // notebook after the # (`#nb=…`), which browsers never send to a server,
  // or, in links made before it moved there, in the query (`?nb=…`, and the
  // former demo's `?op=…`). A link opens in a tab of its own, or shows the
  // tab that has its text. A link pasted into this tab changes only the #:
  // it opens too.
  const openedAt = useRef(0);
  useEffect(() => {
    openedAt.current = Date.now();
    preloadEngine();
    operations().then(setOps, () => {});
    /* The notebook a link carries, if any. */
    const linked = async (params: URLSearchParams, inHash: boolean) => {
      // A format the select offers, or none (a link may carry anything).
      const valid = (f: string | null | undefined) =>
        f && (f === "automaton" || f === "state_elimination" || findModel(f)) ? f : null;
      const format = valid(params.get("format"));
      const nb = params.get("nb");
      if (nb) {
        try {
          const text = await decodeSource(nb);
          const n: Saved = {
            source: text,
            line: params.get("line") ?? "",
            other: params.get("other"),
            format: format ?? DEFAULT_FORMAT,
            inputs: exampleOf(text)?.inputs ?? "",
          };
          return { n, title: titleOf(text, "Shared"), from: inHash ? "link" : "query_link" };
        } catch {
          // A damaged link: no notebook.
          return null;
        }
      }
      const legacy = fromLegacy(params);
      if (!legacy) return null;
      const n: Saved = {
        source: legacy.source,
        line: legacy.line,
        other: legacy.other ?? null,
        format: format ?? valid(legacy.format) ?? DEFAULT_FORMAT,
        inputs: "",
      };
      // Named after its operation, as the home page's demo calls it:
      // "Intersection", "Symmetric difference".
      const op = (params.get("op") ?? "").replace(/_/g, " ");
      const title = op ? op[0].toUpperCase() + op.slice(1) : "Shared";
      return { n, title, from: "legacy" };
    };
    const hashParams = () => new URLSearchParams(window.location.hash.slice(1));
    const load = async () => {
      const hash = hashParams();
      const inHash = hash.has("nb") || hash.has("op");
      const found = await linked(inHash ? hash : new URLSearchParams(window.location.search), inHash);
      const stored = loadWorkspace();
      let list: Tab[];
      let shown: string;
      if (stored) {
        list = stored.tabs;
        shown = stored.active;
      } else {
        // The notebooks kept before tabs, or the first example: unless a
        // link brought the visitor, whose notebook is then the only tab.
        list = [];
        for (const n of loadOldNotebooks())
          if (!list.some((t) => t.source === n.source))
            list.push({ ...n, id: newTabId(), title: uniqueTitle(titleOf(n.source, "My notebook"), list) });
        if (list.length === 0 && !found)
          list = [{ ...fromExample(INITIAL), id: newTabId(), title: INITIAL.tab, example: INITIAL.id }];
        shown = list.at(-1)?.id ?? "";
      }
      if (found) {
        const same = list.find((t) => t.source === found.n.source);
        if (same) {
          list = list.map((t) => (t.id === same.id ? { ...t, ...found.n } : t));
          shown = same.id;
        } else {
          const tab: Tab = { ...found.n, id: newTabId(), title: uniqueTitle(found.title, list) };
          list = [...list, tab];
          shown = tab.id;
        }
      }
      show(shown, list);
      setOpened(true);
      track("notebook_opened", { from: found?.from ?? (stored ? "saved" : "default"), tabs: list.length });
    };
    load();
    const onHash = async () => {
      const found = await linked(hashParams(), true);
      if (found) latest.current(found.n, found.title, { reuse: true });
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
    // Once, on arrival: `show` only sets state.
    // eslint-disable-next-line react-hooks/exhaustive-deps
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
  // and the browser keeps the tabs for the next visit.
  useEffect(() => {
    if (!opened) return;
    let cancelled = false;
    const timer = setTimeout(async () => {
      const f = await fragment();
      if (cancelled) return;
      // The query of an older link goes: the notebook lives after the #.
      window.history.replaceState(null, "", `${window.location.pathname}#${f}`);
      saveWorkspace({ tabs: snapshot(), active });
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
    // `fragment` and `current` read these.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [opened, source, selected, other, format, inputs, tabs, active]);

  // Another window of the notebook saved its tabs: take them, keeping the
  // notebook on screen here as it is, so neither window undoes the other.
  const sync = useRef({ snapshot, active });
  useEffect(() => {
    sync.current = { snapshot, active };
  });
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key !== "notebook-tabs") return;
      const theirs = loadWorkspace();
      if (!theirs) return;
      const { snapshot: ours, active: shown } = sync.current;
      const mine = ours().find((t) => t.id === shown);
      const merged = theirs.tabs.some((t) => t.id === shown)
        ? theirs.tabs.map((t) => (t.id === shown && mine ? mine : t))
        : mine
          ? [...theirs.tabs, mine]
          : theirs.tabs;
      // The same tabs: nothing to do, and no save to answer the other with.
      if (JSON.stringify(merged) !== JSON.stringify(ours())) setTabs(merged);
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  // The browser tab names the notebook on screen, as an editor does its file.
  // Next writes the page's own title back after hydrating, so the head is
  // watched and the notebook's title put back when it changes, but only on
  // the notebook's address: leaving it (the logo, a link), Next writes the
  // next page's title before this effect's cleanup runs, and putting the
  // notebook's back would keep it on the next page.
  const activeTitle = tabs.find((t) => t.id === active)?.title;
  useEffect(() => {
    if (!activeTitle) return;
    const wanted = `Notebook - ${activeTitle} | RegexSolver`;
    const onNotebook = () => /\/demo\/?$/.test(window.location.pathname);
    const apply = () => {
      if (onNotebook() && document.title !== wanted) document.title = wanted;
    };
    apply();
    const observer = new MutationObserver(apply);
    observer.observe(document.head, { subtree: true, childList: true, characterData: true });
    return () => observer.disconnect();
  }, [activeTitle]);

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
  // TRY works from the line, or, when it has an error, the last line that
  // runs; the other line is never that same one.
  const tryFrom = line && !line.error ? subject : valid.at(-1)?.name ?? undefined;
  const others = valid.filter((l) => l.name !== subject && l.name !== tryFrom);
  const preferred = line && !line.name ? line.deps[1] : other;
  const otherName = (others.find((l) => l.name === preferred) ?? others[0])?.name ?? undefined;
  // TRY reads what Compare and Test found for the line, once they have run.
  const otherLine = named.find((l) => l.name === otherName);
  const relation =
    line?.key && otherLine?.key
      ? peek<Comparison>(analysisKey("compare", line.key, otherLine.key))?.data
      : undefined;
  const testList = inputs.split("\n");
  const results = line?.key
    ? peek<{ results: boolean[] }>(analysisKey("match", line.key, inputs))?.data?.results
    : undefined;
  const matching = results ? testList.find((s, i) => s.length > 0 && results[i]) : undefined;
  const tries = suggest({ lines, source, selected: line, other: otherName, relation, matching });
  const tryLine = (s: Suggestion) => {
    if (s.rename) {
      setCursorLine(null);
      setSource((text) => applyRename(text, s.rename!));
      setSelected(s.rename.to);
    } else addLine(s.text);
    track("notebook_try_clicked", { suggestion: s.kind });
  };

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
        <span className="font-mono">assert!</span> (commented out when it fails), then what the inspector shows for{" "}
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
        tabs={programTabs(code, REGEXSOLVER_VERSION)}
        onTabChange={(file) => track("notebook_rust_file", { file })}
        onCopy={(file) => track("notebook_code_copied", { file })}
      />
    </div>
  );

  return (
    <>
    {/* ph-no-capture: PostHog's autocapture skips the notebook, whose buttons
        and links carry what the visitor typed (strings, lines); its own
        `track` events say how it is used. */}
    <div className="ph-no-capture flex flex-col min-w-0 border-y border-rule lg:h-[calc(100dvh-4rem)]">
      <div
        ref={workspace}
        style={{ "--side": `${side}px` } as React.CSSProperties}
        className="flex-1 min-h-0 grid lg:grid-cols-[minmax(0,1fr)_auto_var(--side)]"
      >
        <section aria-label="Notebook" className="flex flex-col min-w-0 min-h-0">
          <h1 className="sr-only">RegexSolver Notebook</h1>
          <Cheatsheet open={cheatsheet} onClose={() => setCheatsheet(false)} operations={ops} />
          <Examples
            open={examples}
            onClose={() => setExamples(false)}
            opened={new Set(snapshot().filter((t) => t.example && exampleOf(t.source)?.id === t.example).map((t) => t.example!))}
            onExample={openExample}
          />
          <TabBar
            tabs={tabs}
            active={active}
            onSelect={(id) => id !== active && show(id, snapshot())}
            onClose={closeTab}
            onNew={() => openTab(BLANK, "Untitled")}
            onRename={renameTab}
            actions={
              <>
                <button
                  type="button"
                  onClick={() => {
                    setExamples(true);
                    track("notebook_examples_opened");
                  }}
                  className={action}
                >
                  <BookOpen aria-hidden className="w-3.5 h-3.5" />
                  <span className="sr-only sm:not-sr-only">EXAMPLES</span>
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
                  <span className="sr-only sm:not-sr-only">CHEATSHEET</span>
                </button>
              </>
            }
          />
          {shareNote && (
            <p role="status" className="shrink-0 px-5 py-2 border-b border-rule text-xs text-muted-foreground">
              {shareNote}
            </p>
          )}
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
          {opened && tries.length > 0 && (
            <div className="shrink-0 flex flex-wrap items-baseline gap-x-4 gap-y-1 px-5 py-2.5 border-t border-rule font-mono text-[0.8125rem]">
              <span className={capLabel}>TRY</span>
              {tries.map((s) => (
                <button
                  key={s.text}
                  type="button"
                  onClick={() => tryLine(s)}
                  title={s.rename ? `Name line ${s.rename.line}` : "Add this line"}
                  className="group text-left cursor-pointer rounded-(--radius) px-1.5 -mx-1.5 hover:bg-(--set-a-05) transition-colors"
                >
                  <span className="text-set-a">{s.rename ? "✎" : "+"}</span>{" "}
                  <span className="opacity-80 group-hover:opacity-100 transition-opacity">
                    <CodeText code={s.text} />
                  </span>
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
        {!opened ? (
          // Before the notebook opens (the static page, its first frame), no
          // "nothing to inspect" for a notebook about to arrive.
          <section aria-label="Inspector" />
        ) : line ? (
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
            hex={hex}
            onHex={(on) => {
              setHex(on);
              track("notebook_hex_toggled", { on });
            }}
            onTest={(value) => {
              setInputs((i) => {
                const list = i.split("\n");
                if (list.includes(value)) return i;
                return i.trim() ? `${i.replace(/\n*$/, "")}\n${value}` : value;
              });
              track("notebook_string_tested");
            }}
          />
        ) : (
          <section
            aria-label="Inspector"
            className="flex flex-col gap-2 px-5 py-6 border-t border-rule lg:border-t-0 text-[0.8125rem] text-muted-foreground"
          >
            <p className="font-medium text-foreground">Nothing to inspect yet.</p>
            <p>
              Write a line on the left, such as{" "}
              <span className="font-mono text-set-a">email = /[a-z]+@[a-z]+\.com/</span>. What it matches
              shows here.
            </p>
            <p>
              Or open an{" "}
              <button
                type="button"
                onClick={() => setExamples(true)}
                className="text-foreground underline underline-offset-4 hover:text-set-a cursor-pointer transition-colors"
              >
                example
              </button>
              .
            </p>
          </section>
        )}
      </div>
    </div>
    <About />
    </>
  );
};
