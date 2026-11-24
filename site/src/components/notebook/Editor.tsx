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
  HighlightStyle,
  StreamLanguage,
  bracketMatching,
  syntaxHighlighting,
} from "@codemirror/language";
import {
  EditorState,
  type Extension,
  RangeSetBuilder,
  StateEffect,
  StateField,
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

/* What the editor shows beside a line: its length, its count once Facts has
   run, or its error. */
export type Chip = { text: string; tone: "mute" | "computed" | "error" };

/* ---- Highlighting: the site's Prism colours (index.css), with a pattern's
   parts told apart: classes, escapes, quantifiers, alternation, and groups
   coloured by depth, so a closing parenthesis shows which one it closes. ---- */

type TokenState = { pattern: boolean; depth: number };

/* The tags a group's parentheses take, by depth, in turn. */
const DEPTH_TAGS = ["paren", "squareBracket", "brace"] as const;

/* A pattern sits between slashes (`\/` is a slash), `//` starts a comment:
   the same reading as the engine's lexer (wasm/src/notebook.rs). Every line
   starts afresh. */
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
    if (stream.match("//")) {
      stream.skipToEnd();
      return "comment";
    }
    if (stream.eat("/")) {
      state.pattern = true;
      state.depth = 0;
      return "meta";
    }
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
  { tag: tags.punctuation, color: "var(--ink)" },
]);

/* ---- Line status: chips, error underlines, and the colour of each line's
   name (ink A for a pattern, the overlap for a computed term). ---- */

type Decorated = { lines: LineStatus[]; chips: Map<number, Chip>; selected: number | null };

const setDecorated = StateEffect.define<Decorated>();

class ChipWidget extends WidgetType {
  constructor(readonly chip: Chip) {
    super();
  }
  eq(other: ChipWidget) {
    return other.chip.text === this.chip.text && other.chip.tone === this.chip.tone;
  }
  toDOM() {
    const span = document.createElement("span");
    span.className = `cm-nb-chip cm-nb-chip-${this.chip.tone}`;
    span.textContent = this.chip.text;
    span.title = this.chip.text;
    return span;
  }
  ignoreEvent() {
    return false;
  }
}

function decorate(state: EditorState, { lines, chips, selected }: Decorated): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>();
  for (const status of lines) {
    if (status.line > state.doc.lines) continue;
    const line = state.doc.line(status.line);
    if (status.line === selected) builder.add(line.from, line.from, selectedLine);
    const ranges: { from: number; to: number; deco: Decoration }[] = [];
    const name = status.name && line.text.match(/^\s*([A-Za-z_]\w*)/);
    if (name && status.name === name[1]) {
      const from = line.from + name[0].length - name[1].length;
      const input = status.deps.length === 0 && /^let \w+: Term = /.test(status.rust ?? "");
      ranges.push({
        from,
        to: from + name[1].length,
        deco: Decoration.mark({ class: input ? "cm-nb-input" : "cm-nb-computed" }),
      });
    }
    if (status.error) {
      const from = Math.min(line.from + status.error.from, line.to);
      const to = Math.min(line.from + Math.max(status.error.to, status.error.from + 1), line.to);
      if (to > from) ranges.push({ from, to, deco: Decoration.mark({ class: "cm-nb-error" }) });
    }
    ranges.sort((a, b) => a.from - b.from);
    for (const r of ranges) builder.add(r.from, r.to, r.deco);
    const chip = chips.get(status.line);
    if (chip)
      builder.add(line.to, line.to, Decoration.widget({ widget: new ChipWidget(chip), side: 1 }));
  }
  return builder.finish();
}

const selectedLine = Decoration.line({ class: "cm-nb-selected" });

const decorations = StateField.define<{ data: Decorated; set: DecorationSet }>({
  create: () => ({ data: { lines: [], chips: new Map(), selected: null }, set: Decoration.none }),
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
   operations; elsewhere, the names of the lines above. Never inside a pattern
   or a comment. ---- */

/* What picking an operation inserts, and where the cursor lands. */
function insertion(op: Operation): { text: string; cursor: number } {
  return { text: `${op.name}()`, cursor: op.name.length + (op.args === "()" ? 2 : 1) };
}

/* Whether the end of `text` (a line up to the cursor) is code, inside a
   pattern, or inside a comment. */
function context(text: string): "code" | "pattern" | "comment" {
  let pattern = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (pattern) {
      if (c === "\\") i++;
      else if (c === "/") pattern = false;
    } else if (c === "/" && text[i + 1] === "/") {
      return "comment";
    } else if (c === "/") {
      pattern = true;
    }
  }
  return pattern ? "pattern" : "code";
}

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
      return {
        from: ctx.pos - dot[2].length,
        options: getOperations().map(operationOption),
        validFor: /^\w*$/,
      };
    }
    const word = ctx.matchBefore(/[A-Za-z_]\w*$/);
    if (!word && !ctx.explicit) return null;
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
  // A chip that does not fit beside its line wraps under it, inside the line.
  ".cm-line": { padding: "0 20px 0 6px", display: "flow-root !important" },
  ".cm-gutters": {
    backgroundColor: "transparent",
    border: "none",
    color: "var(--mute)",
    fontSize: "0.75rem",
  },
  ".cm-lineNumbers .cm-gutterElement": { padding: "0 6px 0 20px", minWidth: "40px" },
  ".cm-nb-selected": { backgroundColor: "var(--set-a-05)" },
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
  ".cm-nb-chip": {
    float: "right",
    marginLeft: "16px",
    fontSize: "0.75rem",
    maxWidth: "45%",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  ".cm-nb-chip-mute": { color: "var(--mute)" },
  ".cm-nb-chip-computed": { color: "var(--overlap)" },
  ".cm-nb-chip-error": { color: "var(--set-b)" },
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
  /* The 1-based line the cursor is on. */
  onLine: (line: number) => void;
  lines: LineStatus[];
  chips: Map<number, Chip>;
  /* The selected line (1-based), highlighted. */
  selected: number | null;
  operations: Operation[];
};

/* The notebook's text: one term per line. */
export default function Editor({
  value,
  onChange,
  onLine,
  lines,
  chips,
  selected,
  operations,
}: EditorProps) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  // The editor is built once; these refs give its callbacks the latest props.
  const latest = useRef({ onChange, onLine, operations, lines });
  useEffect(() => {
    latest.current = { onChange, onLine, operations, lines };
  });

  useEffect(() => {
    const extensions: Extension[] = [
      lineNumbers({ formatNumber: (n) => String(n).padStart(2, "0") }),
      EditorView.lineWrapping,
      history(),
      closeBrackets(),
      keymap.of([...closeBracketsKeymap, ...defaultKeymap, ...historyKeymap, ...completionKeymap]),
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
      placeholder("name = /pattern/   name = other.operation(…)   or just an expression"),
      EditorView.contentAttributes.of({ "aria-label": "Notebook", spellcheck: "false" }),
      EditorView.updateListener.of((update) => {
        if (update.docChanged) latest.current.onChange(update.state.doc.toString());
        // Only the visitor's own moves: a notebook loaded from elsewhere
        // keeps the line it opens on.
        if ((update.docChanged || update.selectionSet) && update.view.hasFocus) {
          const head = update.state.selection.main.head;
          latest.current.onLine(update.state.doc.lineAt(head).number);
        }
      }),
      theme,
    ];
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

  // A notebook loaded from elsewhere (an example, the address bar).
  useEffect(() => {
    const current = view.current;
    if (!current || current.state.doc.toString() === value) return;
    current.dispatch({ changes: { from: 0, to: current.state.doc.length, insert: value } });
  }, [value]);

  useEffect(() => {
    view.current?.dispatch({ effects: setDecorated.of({ lines, chips, selected }) });
  }, [lines, chips, selected]);

  return <div ref={host} className="h-full min-h-[16rem]" />;
}
