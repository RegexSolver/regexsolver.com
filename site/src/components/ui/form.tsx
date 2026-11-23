import { ChevronDown } from "lucide-react";

/* The demo forms' shared look: the small-caps label, the input box and the
   select's chevron. */
export const capLabel =
  "font-mono text-[0.6875rem] font-medium tracking-[0.14em] text-muted-foreground";
export const inputBase =
  "h-11 rounded-[var(--radius)] border border-rule bg-background px-3 py-2 text-sm font-mono transition-colors focus:border-set-a";

/* appearance-none strips the native dropdown arrow, so every <select> carries
   its own — without it the control is indistinguishable from a text input. */
export const selectChevron = (
  <ChevronDown
    aria-hidden
    className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground"
  />
);
