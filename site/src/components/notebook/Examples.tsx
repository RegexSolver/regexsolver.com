"use client";

import { type Example, EXAMPLES } from "../../lib/examples";
import type { Saved } from "../../lib/notebook";
import { Dialog } from "../ui/Dialog";
import { capLabel } from "../ui/form";

/* One row of the list: a title that opens it, a line on what it shows. */
const Row = ({
  title,
  blurb,
  current,
  onOpen,
}: {
  title: string;
  blurb: string;
  current: boolean;
  onOpen: () => void;
}) => (
  <li>
    <button
      type="button"
      onClick={onOpen}
      aria-current={current || undefined}
      className="group w-full text-left flex flex-col gap-0.5 px-5 py-3 cursor-pointer hover:bg-(--set-a-05) transition-colors"
    >
      <span className="font-mono text-[0.8125rem] font-bold text-foreground group-hover:text-set-a transition-colors">
        {title}
        {current && <span className={`${capLabel} ml-3`}>OPEN</span>}
      </span>
      <span className="text-[0.8125rem] text-muted-foreground">{blurb}</span>
    </button>
  </li>
);

/* The examples (lib/examples.ts), each a question answered at a glance, and
   the visitor's own notebook when an example took its place. */
export const Examples = ({
  open,
  onClose,
  current,
  mine,
  onExample,
  onMine,
}: {
  open: boolean;
  onClose: () => void;
  /* The notebook on screen. */
  current: string;
  /* The visitor's notebook, set aside. */
  mine: Saved | null;
  onExample: (example: Example) => void;
  onMine: () => void;
}) => (
  <Dialog open={open} onClose={onClose} title="EXAMPLES">
    <ul className="flex flex-col divide-y divide-rule py-1">
      {mine && (
        <Row
          title="Your notebook"
          blurb="The notebook you were working on, as you left it."
          current={false}
          onOpen={onMine}
        />
      )}
      {EXAMPLES.map((e) => (
        <Row
          key={e.id}
          title={e.title}
          blurb={e.blurb}
          current={e.source === current}
          onOpen={() => onExample(e)}
        />
      ))}
    </ul>
  </Dialog>
);
