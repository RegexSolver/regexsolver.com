"use client";

import type { Operation } from "../../lib/engine";
import { docs } from "../../lib/docs";
import { Dialog } from "../ui/Dialog";
import { capLabel } from "../ui/form";
import { Link } from "../ui/Link";

type Row = [code: string, meaning: React.ReactNode];

const NOTEBOOK: Row[] = [
  ["name = /pattern/", "a line: a pattern, named"],
  ["name = other.union(b)", "an operation on lines above"],
  ["email.difference(gmail)", "a line without a name: it is _3 on line 3"],
  ["assert a.subset(b)", "a check: a tick, or a cross and the string that breaks it"],
  ["assert !a.is_empty()", "! checks the opposite"],
  ["/a\\/b/", "\\/ is a slash inside a pattern"],
  ["# note", "a comment, to the end of the line"],
  ["term.", "lists the operations"],
  ["Ctrl+Space", "suggests what can come next"],
];

/* What repeat's arguments mean, beside the engine's own descriptions. */
const REPEAT: Row[] = [
  ["a.repeat(2)", "exactly twice"],
  ["a.repeat(2, 5)", "two to five times"],
  ["a.repeat(2, _)", "two times or more"],
];

const PATTERNS: Row[] = [
  ["abc", "the whole string abc: every pattern is anchored"],
  [".", "any character, line feed included"],
  ["[a-z]  [^0-9]", "a character in, or not in, a class"],
  ["\\d  \\w  \\s", "a digit, word or space character (Unicode)"],
  ["\\p{Greek}", "a character of a Unicode property"],
  ["a*  a+  a?", "zero or more, one or more, optional"],
  ["a{3}  a{2,5}  a{2,}", "three times, two to five, two or more"],
  ["a|b", "a or b"],
  ["(ab)+  (?:ab)+", "a group"],
];

const REFUSED: Row[] = [
  ["\\1", "backreferences"],
  ["(?=…)  (?<!…)", "lookaround"],
  ["(?i)", "inline flags"],
  ["\\b", "word boundaries"],
  ["^  $", "anchors, except at the very start and end"],
];

const Table = ({ title, rows, tone }: { title: string; rows: Row[]; tone: string }) => (
  <section className="flex flex-col gap-2 min-w-0">
    <h3 className={capLabel}>{title}</h3>
    <dl className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-[0.8125rem]">
      {rows.map(([code, meaning]) => (
        <div key={code} className="contents">
          <dt className={`font-mono whitespace-pre ${tone}`}>{code}</dt>
          <dd className="text-muted-foreground">{meaning}</dd>
        </div>
      ))}
    </dl>
  </section>
);

/* The engine's methods of one kind, each linked to its docs.rs page. */
const Methods = ({ list }: { list: Operation[] }) =>
  list.map((op) => (
    <div key={op.name} className="contents">
      <dt className="font-mono whitespace-pre">
        <Link to={docs(op.docs)} className="text-(--prism-function) hover:underline underline-offset-4">
          {op.name}
        </Link>
        <span className="text-muted-foreground">{op.args}</span>
      </dt>
      <dd className="text-muted-foreground">{op.doc}</dd>
    </div>
  ));

/* The notebook's language and the patterns it reads, on one page. The
   operations and checks come from the engine (`operations()`), so a new one
   shows up here with its description. */
export const Cheatsheet = ({
  open,
  onClose,
  operations,
}: {
  open: boolean;
  onClose: () => void;
  operations: Operation[];
}) => (
  <Dialog open={open} onClose={onClose} title="CHEATSHEET">
    <div className="grid gap-x-10 gap-y-8 p-5 md:grid-cols-2">
      <div className="flex flex-col gap-8 min-w-0">
        <Table title="THE NOTEBOOK" rows={NOTEBOOK} tone="text-foreground" />
        <section className="flex flex-col gap-2 min-w-0">
          <h3 className={capLabel}>OPERATIONS</h3>
          <dl className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-[0.8125rem]">
            <Methods list={operations.filter((op) => op.kind === "operation")} />
            {REPEAT.map(([code, meaning]) => (
              <div key={code} className="contents">
                <dt className="font-mono whitespace-pre pl-4 text-foreground">{code}</dt>
                <dd className="text-muted-foreground">{meaning}</dd>
              </div>
            ))}
          </dl>
        </section>
        <section className="flex flex-col gap-2 min-w-0">
          <h3 className={capLabel}>CHECKS, AFTER ASSERT</h3>
          <dl className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-[0.8125rem]">
            <Methods list={operations.filter((op) => op.kind === "check")} />
          </dl>
        </section>
      </div>
      <div className="flex flex-col gap-8 min-w-0">
        <Table title="PATTERNS" rows={PATTERNS} tone="text-set-a" />
        <Table title="REFUSED: NOT A REGULAR LANGUAGE" rows={REFUSED} tone="text-set-b" />
        <p className="text-[0.8125rem] text-muted-foreground">
          The patterns are{" "}
          <Link to="https://docs.rs/regex/latest/regex/#syntax" className="text-set-a hover:underline underline-offset-4">
            Rust regex syntax ↗
          </Link>
          ; the{" "}
          <Link to={docs("#semantics")} className="text-set-a hover:underline underline-offset-4">
            crate&rsquo;s semantics ↗
          </Link>{" "}
          cover every case.
        </p>
      </div>
    </div>
  </Dialog>
);
