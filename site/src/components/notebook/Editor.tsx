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

/* ---- Highlighting: the site's Prism colours (index.css), with the parts of
   a pattern told apart inside its string. ---- */

type TokenState = { string: null | { raw: number | null } };

const language = StreamLanguage.define<TokenState>({
  name: "regexsolver-notebook",
  startState: () => ({ string: null }),
  token(stream, state) {
    const str = state.string;
    if (str) {
      const close = str.raw === null ? '"' : `"${"#".repeat(str.raw)}`;
      if (stream.match(close)) {
        state.string = null;
        return "string";
      }
      if (stream.match(/^\\(u\{[0-9a-fA-F]*\}?|.)/)) return "escape";
      if (stream.match(/^\[(\\.|[^\]"])*\]?/)) return "regexp";
      if (stream.match(/^([*+?]|\{\d*(,\d*)?\}?)/)) return "operator";
      if (stream.match(/^[()|]/)) return "bracket";
      if (stream.eat(".")) return "regexp";
      if (!stream.match(/^[^\\[\]{}*+?()|."]+/)) stream.next();
      return "string";
    }
    if (stream.eatSpace()) return null;
    if (stream.match("//")) {
      stream.skipToEnd();
      return "comment";
    }
    const raw = stream.match(/^r(#*)"/) as RegExpMatchArray | null;
    if (raw) {
      state.string = { raw: raw[1].length };
      return "string";
    }
    if (stream.eat('"')) {
      state.string = { raw: null };
      return "string";
    }
    if (stream.match(/^let\b/)) return "keyword";
    if (stream.match(/^[A-Za-z_]\w*/)) {
      const word = stream.current();
      const before = stream.string[stream.start - 1];
      if (before === ".") return "propertyName";
      if (word === "Term") return "typeName";
      return "variableName";
    }
    if (stream.match(/^\d+/)) return "number";
    stream.next();
    return "punctuation";
  },
  copyState: (state) => ({ string: state.string && { ...state.string } }),
});

const highlight = HighlightStyle.define([
  { tag: tags.comment, color: "var(--prism-comment)", fontStyle: "italic" },
  { tag: tags.keyword, color: "var(--prism-keyword)" },
  { tag: tags.string, color: "var(--set-a)" },
  { tag: tags.regexp, color: "var(--set-a)" },
  { tag: tags.escape, color: "var(--set-a)", fontWeight: "700" },
  { tag: tags.operator, color: "var(--set-b)" },
  { tag: tags.bracket, color: "var(--mute)", fontWeight: "700" },
  { tag: tags.propertyName, color: "var(--prism-function)" },
  { tag: tags.typeName, color: "var(--prism-function)" },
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
    const name = status.name && line.text.match(/^\s*(?:let\s+)?([A-Za-z_]\w*)/);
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

/* ---- Autocomplete: after `name.`, the engine's operations. ---- */

/* What picking an operation inserts, and where the cursor lands. */
function insertion(op: Operation): { text: string; cursor: number } {
  if (op.args === "()") return { text: `${op.name}()`, cursor: op.name.length + 2 };
  if (op.args.startsWith("([")) return { text: `${op.name}([&])`, cursor: op.name.length + 3 };
  if (op.args.startsWith("(&")) return { text: `${op.name}(&)`, cursor: op.name.length + 2 };
  return { text: `${op.name}()`, cursor: op.name.length + 1 };
}

function completions(getOperations: () => Operation[], getNames: () => Set<string>) {
  return (context: CompletionContext) => {
    const match = context.matchBefore(/[A-Za-z_]\w*\.\w*$/);
    if (!match) return null;
    const [name] = match.text.split(".");
    if (!getNames().has(name)) return null;
    const from = match.from + name.length + 1;
    const options: Completion[] = getOperations().map((op) => ({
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
      apply: (view, _completion, applyFrom, applyTo) => {
        const { text, cursor } = insertion(op);
        view.dispatch({
          changes: { from: applyFrom, to: applyTo, insert: text },
          selection: { anchor: applyFrom + cursor },
        });
      },
    }));
    return { from, options, validFor: /^\w*$/ };
  };
}

/* ---- The look: the site's tokens, so it follows the theme. ---- */

const theme = EditorView.theme({
  "&": { fontSize: "0.875rem", backgroundColor: "transparent", color: "var(--ink)" },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": { fontFamily: "var(--font-code)", lineHeight: "1.7" },
  ".cm-content": { padding: "8px 0", caretColor: "var(--set-a)" },
  ".cm-line": { padding: "0 16px 0 4px" },
  ".cm-gutters": {
    backgroundColor: "transparent",
    border: "none",
    color: "var(--mute)",
    fontSize: "0.75rem",
  },
  ".cm-lineNumbers .cm-gutterElement": { padding: "0 4px 0 16px", minWidth: "36px" },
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
    textUnderlineOffset: "3px",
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
      history(),
      closeBrackets(),
      keymap.of([...closeBracketsKeymap, ...defaultKeymap, ...historyKeymap, ...completionKeymap]),
      language,
      syntaxHighlighting(highlight),
      decorations,
      autocompletion({
        override: [
          completions(
            () => latest.current.operations,
            () => new Set(latest.current.lines.flatMap((l) => (l.name && !l.error ? [l.name] : []))),
          ),
        ],
        icons: false,
      }),
      placeholder('name = "pattern"   or   name = other.operation(…)'),
      EditorView.contentAttributes.of({ "aria-label": "Notebook", spellcheck: "false" }),
      EditorView.updateListener.of((update) => {
        if (update.docChanged) latest.current.onChange(update.state.doc.toString());
        if (update.docChanged || update.selectionSet) {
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

  return <div ref={host} className="min-h-[7rem]" />;
}
