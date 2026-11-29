/* TRY: the lines the notebook suggests next, worked out from what it holds.
   In order: a name for the selected line when it has none (`_2`), a look at
   what breaks each failing check, a check that keeps what Compare found
   between the selected line and the other, a check that keeps a Test string
   the line matches, then the operations worth a look. Lines named after
   their number (`_2`) are never built on: they are offered a name first. */

import type { Comparison, LineStatus } from "./notebook";

/* A line to add, or, with `rename`, the text a line becomes: an unnamed
   line `from` on line `line`, named, with the lines that read it. */
export type Suggestion = {
  kind: string;
  text: string;
  rename?: { line: number; from: string; to: string };
};

export type TryContext = {
  lines: LineStatus[];
  source: string;
  /* The inspected line. */
  selected?: LineStatus;
  /* Compare's other line, and how the selected line compares with it, once
     Compare has run. */
  other?: string;
  relation?: Comparison;
  /* A Test string the selected line matches, once Test has run. */
  matching?: string;
};

const UNNAMED = /^_\d+$/;
const named = (l: LineStatus | undefined): l is LineStatus & { name: string } =>
  !!l?.name && !UNNAMED.test(l.name) && !!l.key && !l.error;

/* The text of line `n`, without its comment. */
const lineText = (source: string, n: number) =>
  (source.split("\n")[n - 1] ?? "").replace(/\s*#.*$/, "").trim();

/* A name for an unnamed line, from what it computes: `a_not_b` for
   `a.difference(b)`, `pattern` for a pattern, else `lineN`. */
function nameFor(expression: string, n: number) {
  const call = expression.match(/^([A-Za-z_]\w*)\.(\w+)\(\s*([A-Za-z_]\w*)?/);
  if (call) {
    const [, receiver, method, arg] = call;
    const x = UNNAMED.test(receiver) ? `line${receiver.slice(1)}` : receiver;
    const y = arg && !UNNAMED.test(arg) ? arg : undefined;
    const joined: Record<string, string> = {
      difference: "not",
      intersection: "and",
      union: "or",
      symmetric_difference: "xor",
      concat: "then",
    };
    if (method === "complement") return `not_${x}`;
    if (method === "repeat") return `${x}_repeated`;
    if (y && joined[method]) return `${x}_${joined[method]}_${y}`;
    return `${x}_${method}`;
  }
  return expression.startsWith("/") ? "pattern" : `line${n}`;
}

/* `text` with the name `from` read as `to`, outside patterns, strings and
   comments (the engine's lexer, wasm/src/notebook.rs, reads them so). */
function renameIn(text: string, from: string, to: string) {
  let out = "";
  let inside: "pattern" | "string" | null = null;
  for (let i = 0; i < text.length; ) {
    const c = text[i];
    if (inside) {
      if (c === "\\") {
        out += text.slice(i, i + 2);
        i += 2;
        continue;
      }
      if ((inside === "pattern" && c === "/") || (inside === "string" && c === '"')) inside = null;
      out += c;
      i++;
      continue;
    }
    if (c === "#") return out + text.slice(i);
    if (c === "/" || c === '"') {
      inside = c === "/" ? "pattern" : "string";
      out += c;
      i++;
      continue;
    }
    const word = /^[A-Za-z_]\w*/.exec(text.slice(i));
    if (word) {
      out += word[0] === from ? to : word[0];
      i += word[0].length;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

/* `source` with `rename` applied: its line named, the lines below reading
   the new name. */
export function applyRename(source: string, rename: NonNullable<Suggestion["rename"]>) {
  return source
    .split("\n")
    .map((text, i) =>
      i + 1 === rename.line
        ? `${rename.to} = ${text.trimStart()}`
        : i + 1 > rename.line
          ? renameIn(text, rename.from, rename.to)
          : text,
    )
    .join("\n");
}

/* At most three suggestions, none the notebook has already. */
export function suggest({ lines, source, selected, other, relation, matching }: TryContext): Suggestion[] {
  const taken = new Set(lines.map((l) => l.name).filter(Boolean));
  const fresh = (name: string) => {
    let candidate = name;
    for (let i = 2; taken.has(candidate); i++) candidate = `${name}${i}`;
    taken.add(candidate);
    return candidate;
  };
  const byName = (name: string) => lines.find((l) => l.name === name);
  const list: Suggestion[] = [];

  // A line named after its number: name it first.
  if (selected?.name && UNNAMED.test(selected.name) && !selected.error) {
    const expression = lineText(source, selected.line);
    const to = fresh(nameFor(expression, selected.line));
    list.push({ kind: "name", text: `${to} = ${expression}`, rename: { line: selected.line, from: selected.name, to } });
  }

  // A failing check: the strings that break it, as a line of their own.
  for (const l of lines) {
    if (!l.check || l.check.passed) continue;
    const proof = l.check.message.match(/ is in ([A-Za-z_]\w*), not in ([A-Za-z_]\w*)\.$/);
    const [x, y] = proof ? [proof[1], proof[2]] : l.deps;
    if (named(byName(x)) && named(byName(y)))
      list.push({ kind: "fix", text: `${fresh(`${x}_not_${y}`)} = ${x}.difference(${y})` });
  }

  // The selected line, or the last line that runs, and Compare's other.
  const valid = lines.filter(named);
  const a = named(selected) ? selected.name : valid.at(-1)?.name;
  const b = other && other !== a && named(byName(other)) ? other : undefined;
  const sure = a === selected?.name ? relation : undefined;
  if (a && b) {
    // What Compare found, kept as a check.
    if (sure?.equivalent) list.push({ kind: "assert_equivalent", text: `assert ${a}.equivalent(${b})` });
    else if (sure?.subset) list.push({ kind: "assert_subset", text: `assert ${a}.subset(${b})` });
    else if (sure?.superset) list.push({ kind: "assert_subset", text: `assert ${b}.subset(${a})` });
    else if (sure?.disjoint) list.push({ kind: "assert_disjoint", text: `assert ${a}.intersection(${b}).is_empty()` });
    if (!sure?.equivalent && !sure?.disjoint)
      list.push({ kind: "intersection", text: `${fresh(`${a}_and_${b}`)} = ${a}.intersection(${b})` });
    if (!sure?.equivalent && !sure?.subset && !sure?.disjoint)
      list.push({ kind: "difference", text: `${fresh(`${a}_not_${b}`)} = ${a}.difference(${b})` });
  }
  if (a) {
    if (matching !== undefined && a === selected?.name)
      list.push({ kind: "assert_match", text: `assert ${a}.is_match(${JSON.stringify(matching)})` });
    list.push({ kind: "complement", text: `${fresh(`not_${a}`)} = ${a}.complement()` });
  }
  if (valid.length === 0 && !list.length)
    list.push({ kind: "starter", text: `email = /[a-z0-9.]+@[a-z]+\\.(com|org)/` });

  // Nothing the notebook has already, under any name.
  const have = source.split("\n").map((l) => l.replace(/#.*/, "").replace(/\s+/g, " ").trim());
  const expression = (text: string) => text.replace(/^\w+ = /, "");
  const seen = new Set<string>();
  return list
    .filter((s) => {
      const e = expression(s.text);
      if (seen.has(e)) return false;
      seen.add(e);
      return s.rename || !have.some((l) => l === s.text || expression(l) === e);
    })
    .slice(0, 3);
}
