"use client";

import { type Example, EXAMPLES } from "../../lib/examples";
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

/* The examples (lib/examples.ts), each a question answered at a glance,
   each opening in a tab; OPEN marks those a tab holds unedited. */
export const Examples = ({
  open,
  onClose,
  opened,
  onExample,
}: {
  open: boolean;
  onClose: () => void;
  /* The ids of the examples open, unedited, in a tab. */
  opened: Set<string>;
  onExample: (example: Example) => void;
}) => (
  <Dialog open={open} onClose={onClose} title="EXAMPLES">
    <ul className="flex flex-col divide-y divide-rule py-1">
      {EXAMPLES.map((e) => (
        <Row
          key={e.id}
          title={e.title}
          blurb={e.blurb}
          current={opened.has(e.id)}
          onOpen={() => onExample(e)}
        />
      ))}
    </ul>
  </Dialog>
);
