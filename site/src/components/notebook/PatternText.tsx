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
