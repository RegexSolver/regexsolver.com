/* A pattern in the editor's colours (Editor.tsx's `language` and `highlight`):
   classes, escapes, quantifiers, alternation, and groups coloured by depth.
   Written out here so the inspector does not load CodeMirror for it. */

const DEPTH = ["text-overlap", "text-set-b", "text-(--prism-function)"];

const TOKENS: [RegExp, string | null][] = [
  [/^\\(u\{[0-9a-fA-F]*\}?|[pP]\{[^}]*\}?|x[0-9a-fA-F]{0,2}|.)/, "text-(--prism-function) font-bold"],
  [/^\[\^?\]?(\\.|[^\]])*\]?/, "text-set-a bg-(--set-a-05) rounded-[2px]"],
  [/^([*+?]|\{\d+(,\d*)?\})\??/, "text-set-b"],
  [/^\|/, "text-set-b font-bold"],
  [/^\./, "text-(--prism-function) font-bold"],
  [/^[^\\[\]{}*+?()|.]+/, "text-set-a"],
];

export const PatternText = ({ pattern }: { pattern: string }) => {
  const parts: React.ReactNode[] = [];
  let depth = 0;
  let rest = pattern;
  while (rest) {
    let text = rest[0];
    let tone: string | null = "text-set-a";
    const group = rest.match(/^\((\?:)?/);
    if (group) {
      text = group[0];
      tone = `${DEPTH[depth++ % DEPTH.length]} font-bold`;
    } else if (rest[0] === ")") {
      tone = depth === 0 ? "text-set-b" : `${DEPTH[--depth % DEPTH.length]} font-bold`;
    } else {
      for (const [re, t] of TOKENS) {
        const m = rest.match(re);
        if (m) {
          text = m[0];
          tone = t;
          break;
        }
      }
    }
    parts.push(
      <span key={parts.length} className={tone ?? undefined}>
        {text}
      </span>,
    );
    rest = rest.slice(text.length);
  }
  return <>{parts}</>;
};

/* A notebook line in the editor's colours: the name it defines, `assert` and
   `!`, operations and checks after a dot, patterns (as PatternText), strings
   and the rest, read as the editor's `language` reads them. */
export const CodeText = ({ code }: { code: string }) => {
  const parts: React.ReactNode[] = [];
  const push = (text: string, tone?: string) =>
    parts.push(
      <span key={parts.length} className={tone}>
        {text}
      </span>,
    );
  let rest = code;
  let start = true;
  while (rest) {
    const space = rest.match(/^\s+/);
    const pattern = rest.match(/^\/((\\.|[^\\/])*)\/?/);
    const text = rest.match(/^"(\\.|[^"\\])*"?/);
    const word = rest.match(/^[A-Za-z_]\w*/);
    if (space) {
      push(space[0]);
      rest = rest.slice(space[0].length);
      continue;
    }
    if (pattern) {
      push("/", "text-muted-foreground");
      parts.push(<PatternText key={parts.length} pattern={pattern[1]} />);
      if (pattern[0].endsWith("/") && pattern[0].length > 1) push("/", "text-muted-foreground");
      rest = rest.slice(pattern[0].length);
    } else if (text) {
      push(text[0], "text-(--prism-property)");
      rest = rest.slice(text[0].length);
    } else if (word) {
      const after = rest.slice(word[0].length);
      const tone =
        start && word[0] === "assert"
          ? "text-(--prism-keyword) font-bold"
          : start && /^\s*=/.test(after)
            ? "text-foreground font-bold"
            : parts.length && code[code.length - rest.length - 1] === "."
              ? "text-(--prism-function)"
              : "text-foreground";
      push(word[0], tone);
      rest = after;
    } else {
      push(rest[0], rest[0] === "!" ? "text-(--prism-keyword) font-bold" : "text-foreground");
      rest = rest.slice(1);
    }
    start = false;
  }
  return <>{parts}</>;
};
