"use client";

import { useEffect, useState } from "react";

/* Generated strings render as one chip per string, revealed left to right in
   generation order — the order IS the feature being demonstrated. Quoted via
   JSON.stringify so the empty string, spaces and escapes stay visible. */
export const StringsReadout = ({ values }: { values: string[] }) => {
  const [shown, setShown] = useState(0);
  // Restarts the typewriter whenever `values` changes; the reset is the point.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setShown(0);
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      setShown(values.length);
      return;
    }
    let i = 0;
    const id = window.setInterval(() => {
      i += 1;
      setShown(i);
      if (i >= values.length) window.clearInterval(id);
    }, 70);
    return () => window.clearInterval(id);
  }, [values]);

  if (values.length === 0)
    return (
      <span className="text-muted-foreground">
        no strings: nothing matches within these bounds
      </span>
    );

  return (
    <>
      {/* The reveal is visual only: the enclosing readout is a live region,
          so this full list is announced once while the chips stay hidden
          from the accessibility tree. */}
      <span className="sr-only">
        {values.map((s) => JSON.stringify(s)).join(", ")}
      </span>
      <span aria-hidden className="flex flex-wrap gap-x-2 gap-y-1.5 min-w-0">
        {values.slice(0, shown).map((s, i) => (
          <span
            key={i}
            className="is-computed font-medium break-all rounded-[2px] border border-rule bg-background px-1.5 py-0.5"
          >
            {JSON.stringify(s)}
          </span>
        ))}
        {shown < values.length && (
          <span className="inline-block w-[0.5em] bg-overlap animate-pulse">
            &nbsp;
          </span>
        )}
      </span>
    </>
  );
};
