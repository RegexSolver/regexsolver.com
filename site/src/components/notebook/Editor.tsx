"use client";

import { useEffect, useRef } from "react";
import {
  autocompletion,
  closeBrackets,
  closeBracketsKeymap,
  type Completion,
  type CompletionContext,
  completionKeymap,
} from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import {
  highlightSelectionMatches,
  openSearchPanel,
  search,
  searchKeymap,
} from "@codemirror/search";
import {
  HighlightStyle,
  StreamLanguage,
  bracketMatching,
  syntaxHighlighting,
} from "@codemirror/language";
import {
  EditorState,
  type Extension,
  StateEffect,
  StateField,
  Transaction,
} from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  hoverTooltip,
  keymap,
  lineNumbers,
  placeholder,
  WidgetType,
} from "@codemirror/view";
import { tags } from "@lezer/highlight";
import type { Operation } from "../../lib/engine";
import { docs } from "../../lib/docs";
import type { LineStatus } from "../../lib/notebook";

/* Where a line stands, shown at its end: run, running, not run yet (edited
   since, or reading a line that was), or failed; an `assert` line holds
   (`passed`) or does not (`failed`). `title` is what hovering the mark says,
   `note` what is written beside it (why a check fails). */
export type Mark = {
  state: "done" | "running" | "pending" | "error" | "passed" | "failed";
  title: string;
  note?: string;
};

/* ---- Highlighting: the site's Prism colours (index.css), with a pattern's
   parts told apart: classes, escapes, quantifiers, alternation, and groups
   coloured by depth, so a closing parenthesis shows which one it closes. ---- */

type TokenState = { pattern: boolean; depth: number };

/* The tags a group's parentheses take, by depth, in turn. */
const DEPTH_TAGS = ["paren", "squareBracket", "brace"] as const;

/* A pattern sits between slashes (`\/` is a slash), a string between double
   quotes, `#` starts a comment, `assert` starts a check: the same reading as
   the engine's lexer (wasm/src/notebook.rs). Every line starts afresh. */
const language = StreamLanguage.define<TokenState>({
  name: "regexsolver-notebook",
  startState: () => ({ pattern: false, depth: 0 }),
  token(stream, state) {
    if (stream.sol()) {
      state.pattern = false;
      state.depth = 0;
    }
    if (state.pattern) {
      if (stream.eat("/")) {
        state.pattern = false;
        return "meta";
      }
      if (stream.match(/^\\(u\{[0-9a-fA-F]*\}?|[pP]\{[^}/]*\}?|x[0-9a-fA-F]{0,2}|.)/)) return "escape";
      if (stream.match(/^\[\^?\]?(\\.|[^\]/])*\]?/)) return "regexp";
      if (stream.match(/^([*+?]|\{\d+(,\d*)?\})\??/)) return "operator";
      if (stream.match(/^\((\?:)?/)) return DEPTH_TAGS[state.depth++ % DEPTH_TAGS.length];
      if (stream.eat(")")) {
        if (state.depth === 0) return "invalid";
        return DEPTH_TAGS[--state.depth % DEPTH_TAGS.length];
      }
      if (stream.eat("|")) return "logicOperator";
      if (stream.eat(".")) return "atom";
      if (stream.match(/^[\^$]/)) return "controlKeyword";
      if (!stream.match(/^[^\\[\]{}*+?()|.^$/]+/)) stream.next();
      return "string";
    }
    if (stream.eatSpace()) return null;
    if (stream.eat("#")) {
      stream.skipToEnd();
      return "comment";
    }
    if (stream.eat("/")) {
      state.pattern = true;
      state.depth = 0;
      return "meta";
    }
    if (stream.match(/^"(\\.|[^"\\])*"?/)) return "docString";
    if (stream.sol() || /^\s*$/.test(stream.string.slice(0, stream.start))) {
      if (stream.match(/^assert(?![\w])(?!\s*=)/)) return "keyword";
    }
    if (stream.eat("!")) return "keyword";
    if (stream.match(/^[A-Za-z_]\w*/)) {
      return stream.string[stream.start - 1] === "." ? "propertyName" : "variableName";
    }
    if (stream.match(/^\d+/)) return "number";
    stream.next();
    return "punctuation";
  },
  copyState: (state) => ({ ...state }),
});

const highlight = HighlightStyle.define([
  { tag: tags.comment, color: "var(--prism-comment)", fontStyle: "italic" },
  { tag: tags.meta, color: "var(--mute)" },
  { tag: tags.string, color: "var(--set-a)" },
  { tag: tags.regexp, color: "var(--set-a)", backgroundColor: "var(--set-a-05)", borderRadius: "2px" },
  { tag: tags.escape, color: "var(--prism-function)", fontWeight: "700" },
  { tag: tags.atom, color: "var(--prism-function)", fontWeight: "700" },
  { tag: tags.operator, color: "var(--set-b)" },
  { tag: tags.logicOperator, color: "var(--set-b)", fontWeight: "700" },
  { tag: tags.controlKeyword, color: "var(--set-b)" },
  { tag: tags.paren, color: "var(--overlap)", fontWeight: "700" },
  { tag: tags.squareBracket, color: "var(--set-b)", fontWeight: "700" },
  { tag: tags.brace, color: "var(--prism-function)", fontWeight: "700" },
  { tag: tags.invalid, color: "var(--set-b)", textDecoration: "underline wavy var(--set-b)" },
  { tag: tags.propertyName, color: "var(--prism-function)" },
  { tag: tags.number, color: "var(--prism-property)" },
  { tag: tags.variableName, color: "var(--ink)" },
  { tag: tags.keyword, color: "var(--prism-keyword)", fontWeight: "700" },
  { tag: tags.docString, color: "var(--prism-property)" },
  { tag: tags.punctuation, color: "var(--ink)" },
]);

/* ---- Line status: marks, error underlines, and the colour of each line's
   name (ink A for a pattern, the overlap for a computed term). ---- */

type Decorated = { lines: LineStatus[]; marks: Map<number, Mark>; selected: number | null };

const setDecorated = StateEffect.define<Decorated>();

/* The marks' icons, drawn in currentColor: a tick, a turning arc, an empty
   ring, a cross. */
const TICK = '<path d="M3.5 8.5l3 3 6-7"/>';
const CROSS = '<path d="M4.5 4.5l7 7M11.5 4.5l-7 7"/>';
const ICONS: Record<Mark["state"], string> = {
  done: TICK,
  running: '<path d="M8 2.5a5.5 5.5 0 1 1-5.5 5.5"/>',
  pending: '<circle cx="8" cy="8" r="4.5"/>',
  error: CROSS,
  passed: TICK,
  failed: CROSS,
};

class MarkWidget extends WidgetType {
  constructor(readonly mark: Mark) {
    super();
  }
  eq(other: MarkWidget) {
    return (
      other.mark.state === this.mark.state &&
      other.mark.title === this.mark.title &&
      other.mark.note === this.mark.note
    );
  }
  toDOM() {
    const span = document.createElement("span");
    span.className = `cm-nb-mark cm-nb-mark-${this.mark.state}`;
    span.title = this.mark.title;
    span.setAttribute("role", "img");
    span.setAttribute("aria-label", this.mark.title);
    span.innerHTML = `<svg viewBox="0 0 16 16" aria-hidden="true">${ICONS[this.mark.state]}</svg>`;
    if (this.mark.note) {
      const note = document.createElement("span");
      note.className = "cm-nb-note";
      note.textContent = this.mark.note;
      span.prepend(note);
    }
    return span;
  }
  ignoreEvent() {
    return false;
  }
  /* The mark floats at the line's right edge, out of the text's flow, so a
     position beside it (where the cursor is at the end of the line, where a
     suggestion list or a tooltip opens) is where the text ends, not where
     the mark is drawn. */
  coordsAt(dom: HTMLElement) {
    // The end of what comes before the mark on its line (a collapsed range
    // beside a float has no box to measure).
    const line = dom.parentElement;
    if (!line) return null;
    const range = document.createRange();
    range.selectNodeContents(line);
    range.setEndBefore(dom);
    const rects = range.getClientRects();
    const last = rects[rects.length - 1];
    return last ? { left: last.right, right: last.right, top: last.top, bottom: last.bottom } : null;
  }
}

function decorate(state: EditorState, { lines, marks, selected }: Decorated): DecorationSet {
  const ranges = [];
  if (selected !== null && selected <= state.doc.lines)
    ranges.push(selectedLine.range(state.doc.line(selected).from));
  for (const status of lines) {
    if (status.line > state.doc.lines) continue;
    const line = state.doc.line(status.line);
    const name = status.name && line.text.match(/^\s*([A-Za-z_]\w*)/);
    if (name && status.name === name[1]) {
      const from = line.from + name[0].length - name[1].length;
      const input = status.deps.length === 0 && /^let \w+: Term = /.test(status.rust ?? "");
      ranges.push(
        Decoration.mark({ class: input ? "cm-nb-input" : "cm-nb-computed" }).range(
          from,
          from + name[1].length,
        ),
      );
    }
    if (status.error) {
      const from = Math.min(line.from + status.error.from, line.to);
      const to = Math.min(line.from + Math.max(status.error.to, status.error.from + 1), line.to);
      if (to > from) ranges.push(Decoration.mark({ class: "cm-nb-error" }).range(from, to));
    }
  }
  // Marks go by line number: a line just typed has one before the engine
  // has seen it.
  for (const [number, mark] of marks) {
    if (number > state.doc.lines) continue;
    const at = state.doc.line(number).to;
    ranges.push(Decoration.widget({ widget: new MarkWidget(mark), side: 1 }).range(at));
  }
  return Decoration.set(ranges, true);
}

const selectedLine = Decoration.line({ class: "cm-nb-selected" });

const decorations = StateField.define<{ data: Decorated; set: DecorationSet }>({
  create: () => ({ data: { lines: [], marks: new Map(), selected: null }, set: Decoration.none }),
  update(value, tr) {
    let data = value.data;
    for (const effect of tr.effects) if (effect.is(setDecorated)) data = effect.value;
    if (data === value.data && !tr.docChanged) return value;
    // While typing, keep the last status on the lines it still fits.
    return { data, set: data === value.data ? value.set.map(tr.changes) : decorate(tr.state, data) };
  },
  provide: (field) => EditorView.decorations.from(field, (value) => value.set),
});

/* ---- Suggestions while typing: after a term and a dot, the engine's
   operations (and its checks, on an `assert` line); `assert` at the start of
   a line; elsewhere, the names of the lines above. Never inside a pattern, a
   string or a comment. ---- */

/* What picking an operation inserts, and where the cursor lands: inside the
   parentheses, or inside the quotes of a check that takes a string. */
function insertion(op: Operation): { text: string; cursor: number } {
  if (op.args.startsWith('("')) return { text: `${op.name}("")`, cursor: op.name.length + 2 };
  return { text: `${op.name}()`, cursor: op.name.length + (op.args === "()" ? 2 : 1) };
}

/* Whether the end of `text` (a line up to the cursor) is code, or inside a
   pattern, a string or a comment. */
function context(text: string): "code" | "pattern" | "string" | "comment" {
  let inside: "pattern" | "string" | null = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inside) {
      if (c === "\\") i++;
      else if ((inside === "pattern" && c === "/") || (inside === "string" && c === '"'))
        inside = null;
    } else if (c === "#") {
      return "comment";
    } else if (c === "/") {
      inside = "pattern";
    } else if (c === '"') {
      inside = "string";
    }
  }
  return inside ?? "code";
}

/* Whether `text`, a line up to the cursor, is an `assert` line (the engine's
   `is_assertion`). */
const asserting = (text: string) => /^\s*assert(?![\w])(?!\s*=)/.test(text);

function operationOption(op: Operation): Completion {
  return {
    label: op.name,
    detail: op.args,
    type: "method",
    info: () => {
      const box = document.createElement("div");
      box.className = "cm-nb-info";
      box.append(op.doc + " · ");
      const link = document.createElement("a");
      link.href = docs(op.docs);
      link.target = "_blank";
      link.rel = "noopener";
      link.textContent = "docs.rs ↗";
      box.append(link);
      return box;
    },
    apply: (view, _completion, from, to) => {
      const { text, cursor } = insertion(op);
      view.dispatch({ changes: { from, to, insert: text }, selection: { anchor: from + cursor } });
    },
  };
}

function completions(getOperations: () => Operation[], getLines: () => LineStatus[]) {
  return (ctx: CompletionContext) => {
    const line = ctx.state.doc.lineAt(ctx.pos);
    const before = line.text.slice(0, ctx.pos - line.from);
    if (context(before) !== "code") return null;
    // `term.`: a name, a closing parenthesis or a pattern's closing slash.
    const dot = before.match(/([\w)/])\.(\w*)$/);
    if (dot) {
      // On an `assert` line, the checks first.
      const checks = asserting(before);
      const options = getOperations()
        .filter((op) => checks || op.kind !== "check")
        .map((op) => ({ ...operationOption(op), boost: checks && op.kind === "check" ? 1 : 0 }));
      return { from: ctx.pos - dot[2].length, options, validFor: /^\w*$/ };
    }
    const word = ctx.matchBefore(/[A-Za-z_]\w*$/);
    if (!word && !ctx.explicit) return null;
    // A check, at the start of a line.
    if (word && /^\s*$/.test(before.slice(0, word.from - line.from)) && "assert".startsWith(word.text)) {
      return {
        from: word.from,
        options: [{ label: "assert", detail: "a check", type: "keyword", apply: "assert " }],
        validFor: /^\w*$/,
      };
    }
    // Any line above: lines read only lines above them.
    const options: Completion[] = getLines()
      .filter((l) => l.name && l.line < line.number && !l.error)
      .map((l) => ({
        label: l.name!,
        detail: `line ${String(l.line).padStart(2, "0")}`,
        type: "variable",
        boost: l.line / 1000,
      }));
    if (options.length === 0) return null;
    return { from: word ? word.from : ctx.pos, options, validFor: /^\w*$/ };
  };
}

/* An error's message, on hovering its underline. */
const errorTooltip = hoverTooltip((view, pos) => {
  const { lines } = view.state.field(decorations).data;
  const line = view.state.doc.lineAt(pos);
  const status = lines.find((l) => l.line === line.number && l.error);
  if (!status?.error) return null;
  const from = line.from + status.error.from;
  const to = line.from + Math.max(status.error.to, status.error.from + 1);
  if (pos < from || pos > to) return null;
  return {
    pos: from,
    end: Math.min(to, line.to),
    above: true,
    create: () => {
      const dom = document.createElement("div");
      dom.className = "cm-nb-error-tip";
      dom.textContent = status.error!.message;
      return { dom };
    },
  };
});

/* ---- The look: the site's tokens, so it follows the theme. ---- */

const theme = EditorView.theme({
  "&": {
    height: "100%",
    fontSize: "0.9375rem",
    backgroundColor: "transparent",
    color: "var(--ink)",
  },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": { fontFamily: "var(--font-code)", lineHeight: "1.75", overflow: "auto" },
  ".cm-content": { padding: "12px 0", caretColor: "var(--set-a)" },
  // A mark that does not fit beside its line wraps under it, inside the line.
  ".cm-line": { padding: "0 20px 0 6px", display: "flow-root !important" },
  ".cm-gutters": {
    backgroundColor: "transparent",
    border: "none",
    color: "var(--mute)",
    fontSize: "0.75rem",
  },
  ".cm-lineNumbers .cm-gutterElement": { padding: "0 6px 0 20px", minWidth: "40px" },
  // The inspected line: a tint and a bar at its start, the inspector's ink.
  ".cm-nb-selected": { backgroundColor: "var(--set-a-05)", boxShadow: "inset 2px 0 0 var(--set-a)" },
  ".cm-cursor": { borderLeftColor: "var(--set-a)", borderLeftWidth: "2px" },
  "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection": {
    backgroundColor: "color-mix(in srgb, var(--set-a) 20%, transparent) !important",
  },
  ".cm-placeholder": { color: "var(--mute)" },
  ".cm-nb-input": { color: "var(--set-a)", fontWeight: "700" },
  ".cm-nb-computed": { color: "var(--overlap)", fontWeight: "700" },
  ".cm-nb-error": {
    textDecoration: "underline wavy var(--set-b)",
    textDecorationSkipInk: "none",
    textUnderlineOffset: "4px",
    backgroundColor: "var(--set-b-05)",
  },
  ".cm-nb-error-tip": {
    padding: "6px 10px",
    color: "var(--set-b)",
    fontFamily: "var(--font-body)",
    maxWidth: "28rem",
  },
  "&.cm-focused .cm-matchingBracket": {
    backgroundColor: "color-mix(in srgb, var(--overlap) 18%, transparent)",
    outline: "1px solid color-mix(in srgb, var(--overlap) 50%, transparent)",
    borderRadius: "2px",
  },
  "&.cm-focused .cm-nonmatchingBracket": {
    backgroundColor: "var(--set-b-05)",
    textDecoration: "underline wavy var(--set-b)",
  },
  ".cm-nb-mark": {
    float: "right",
    marginLeft: "16px",
    width: "1em",
    height: "1.75em",
    display: "flex",
    alignItems: "center",
  },
  ".cm-nb-mark svg": {
    width: "1em",
    height: "1em",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: "1.75",
    strokeLinecap: "round",
    strokeLinejoin: "round",
  },
  ".cm-nb-mark-done": { color: "var(--overlap)" },
  ".cm-nb-mark-running": { color: "var(--set-a)" },
  ".cm-nb-mark-running svg": { animation: "cm-nb-spin 0.8s linear infinite" },
  ".cm-nb-mark-pending": { color: "var(--mute)" },
  ".cm-nb-mark-error": { color: "var(--set-b)" },
  ".cm-nb-mark-passed": { color: "var(--overlap)" },
  ".cm-nb-mark-failed": { color: "var(--set-b)", width: "auto", maxWidth: "100%", gap: "8px" },
  // Why a check fails, beside its cross: wraps under the line when long.
  ".cm-nb-note": {
    fontFamily: "var(--font-body)",
    fontSize: "0.8125rem",
    lineHeight: "1.4",
    textAlign: "right",
    overflowWrap: "anywhere",
  },
  ".cm-nb-mark-failed svg": { flexShrink: "0" },
  "@keyframes cm-nb-spin": { to: { transform: "rotate(360deg)" } },
  // The search panel: the site's fields, buttons and small caps.
  ".cm-panels": {
    backgroundColor: "var(--background)",
    color: "var(--ink)",
  },
  ".cm-panels.cm-panels-top": { borderBottom: "1px solid var(--rule)" },
  ".cm-search": {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: "6px 10px",
    padding: "8px 20px !important",
    fontFamily: "var(--font-code)",
    fontSize: "0.75rem",
  },
  ".cm-search br": { display: "none" },
  ".cm-search .cm-textfield": {
    height: "26px",
    margin: "0",
    padding: "0 8px",
    border: "1px solid var(--rule)",
    borderRadius: "var(--radius)",
    backgroundColor: "transparent",
    color: "var(--ink)",
    fontFamily: "var(--font-code)",
    fontSize: "0.8125rem",
    outline: "none",
  },
  ".cm-search .cm-textfield:focus": { borderColor: "var(--set-a)" },
  ".cm-search .cm-button": {
    height: "26px",
    margin: "0",
    padding: "0 8px",
    border: "1px solid var(--rule)",
    borderRadius: "var(--radius)",
    backgroundImage: "none",
    backgroundColor: "transparent",
    color: "var(--mute)",
    fontFamily: "var(--font-code)",
    fontSize: "0.6875rem",
    letterSpacing: "0.1em",
    textTransform: "uppercase",
    cursor: "pointer",
  },
  ".cm-search .cm-button:hover": { color: "var(--ink)", borderColor: "var(--mute)" },
  ".cm-search label": {
    display: "inline-flex",
    alignItems: "center",
    gap: "4px",
    color: "var(--mute)",
    cursor: "pointer",
  },
  ".cm-search input[type=checkbox]": { accentColor: "var(--set-a)", margin: "0" },
  ".cm-search button[name=close]": {
    position: "static",
    marginLeft: "auto",
    padding: "0 4px",
    fontSize: "1rem",
    lineHeight: "1",
    color: "var(--mute)",
    background: "none",
    border: "none",
    cursor: "pointer",
  },
  ".cm-searchMatch": {
    backgroundColor: "color-mix(in srgb, var(--overlap) 22%, transparent)",
    outline: "1px solid color-mix(in srgb, var(--overlap) 45%, transparent)",
    borderRadius: "2px",
  },
  ".cm-searchMatch-selected": {
    backgroundColor: "color-mix(in srgb, var(--overlap) 45%, transparent)",
  },
  ".cm-selectionMatch": { backgroundColor: "color-mix(in srgb, var(--set-a) 14%, transparent)" },
  ".cm-tooltip": {
    border: "1px solid var(--rule)",
    borderRadius: "var(--radius)",
    backgroundColor: "var(--popover)",
    color: "var(--ink)",
    fontFamily: "var(--font-code)",
    fontSize: "0.8125rem",
  },
  ".cm-tooltip-autocomplete > ul > li": { padding: "4px 10px !important" },
  ".cm-tooltip-autocomplete > ul > li[aria-selected]": {
    backgroundColor: "var(--set-a-05)",
    color: "var(--set-a)",
  },
  ".cm-completionDetail": { color: "var(--mute)", fontStyle: "normal", marginLeft: "8px" },
  ".cm-completionIcon": { display: "none" },
  ".cm-nb-info": { padding: "6px 10px", fontFamily: "var(--font-body)", color: "var(--mute)" },
  ".cm-nb-info a": { color: "var(--set-a)" },
});

type EditorProps = {
  value: string;
  onChange: (value: string) => void;
  /* The visitor typed, deleted, pasted or undid: not a notebook loaded from
     elsewhere. */
  onEdit?: () => void;
  /* The 1-based line the cursor is on. */
  onLine: (line: number) => void;
  lines: LineStatus[];
  marks: Map<number, Mark>;
  /* The selected line (1-based), highlighted. */
  selected: number | null;
  operations: Operation[];
};

/* The notebook's text: one term per line. */
export default function Editor({
  value,
  onChange,
  onEdit,
  onLine,
  lines,
  marks,
  selected,
  operations,
}: EditorProps) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  // The extensions, to start afresh on a notebook loaded from elsewhere.
  const extensionList = useRef<Extension[]>([]);
  // The editor is built once; these refs give its callbacks the latest props.
  const latest = useRef({ onChange, onEdit, onLine, operations, lines });
  useEffect(() => {
    latest.current = { onChange, onEdit, onLine, operations, lines };
  });

  useEffect(() => {
    const extensions: Extension[] = [
      lineNumbers({ formatNumber: (n) => String(n).padStart(2, "0") }),
      EditorView.lineWrapping,
      history(),
      closeBrackets(),
      keymap.of([
        ...closeBracketsKeymap,
        ...defaultKeymap,
        ...historyKeymap,
        ...completionKeymap,
        ...searchKeymap,
      ]),
      // Find (and replace) over the notebook, as in a code editor: Ctrl+F or
      // Cmd+F, the panel over the lines; F3 and Enter step through matches.
      search({ top: true }),
      highlightSelectionMatches(),
      language,
      syntaxHighlighting(highlight),
      bracketMatching(),
      decorations,
      errorTooltip,
      autocompletion({
        override: [
          completions(
            () => latest.current.operations,
            () => latest.current.lines,
          ),
        ],
        icons: false,
      }),
      placeholder("name = /pattern/   name = other.operation(…)   assert a.subset(b)"),
      EditorView.contentAttributes.of({ "aria-label": "Notebook", spellcheck: "false" }),
      EditorView.updateListener.of((update) => {
        const own = update.transactions.some((tr) => tr.annotation(Transaction.userEvent));
        if (update.docChanged) {
          latest.current.onChange(update.state.doc.toString());
          if (own) latest.current.onEdit?.();
        }
        // Only the visitor's own moves: a notebook loaded from elsewhere
        // keeps the line it opens on. The click that focuses the editor
        // moves the cursor before the focus lands, so focusing counts too.
        if ((own || update.focusChanged) && update.view.hasFocus) {
          const head = update.state.selection.main.head;
          latest.current.onLine(update.state.doc.lineAt(head).number);
        }
      }),
      theme,
    ];
    extensionList.current = extensions;
    const created = new EditorView({
      parent: host.current!,
      state: EditorState.create({ doc: value, extensions }),
    });
    view.current = created;
    return () => {
      created.destroy();
      view.current = null;
    };
    // Built once: later values arrive through the effects below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Ctrl+F (Cmd+F) anywhere on the page opens the notebook's search, as in
  // a code editor, unless the editor took it already or a dialog is open
  // (whose text the browser's own find then searches).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const current = view.current;
      if (!current || e.defaultPrevented || e.key.toLowerCase() !== "f") return;
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
      if (document.querySelector("dialog[open]")) return;
      e.preventDefault();
      current.focus();
      openSearchPanel(current);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // A notebook loaded from elsewhere (another tab, an example, a link) or a
  // line added by a button. Another notebook starts afresh, its own undo
  // history with it, so undo never brings back another tab's text; a line
  // added to the same notebook is a change that undo takes back.
  useEffect(() => {
    const current = view.current;
    if (!current) return;
    const doc = current.state.doc.toString();
    if (doc === value) return;
    if (doc && value.startsWith(doc.replace(/\n*$/, ""))) {
      current.dispatch({ changes: { from: 0, to: current.state.doc.length, insert: value } });
      return;
    }
    // Its marks arrive with its first run.
    current.setState(EditorState.create({ doc: value, extensions: extensionList.current }));
  }, [value]);

  useEffect(() => {
    view.current?.dispatch({ effects: setDecorated.of({ lines, marks, selected }) });
  }, [lines, marks, selected]);

  return <div ref={host} className="h-full min-h-[16rem]" />;
}
