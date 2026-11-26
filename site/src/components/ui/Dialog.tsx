"use client";

import { useEffect, useId, useRef } from "react";
import { X } from "lucide-react";
import { capLabel } from "./form";

/* A modal dialog on the native <dialog>: Escape, the backdrop and the close
   button close it, and focus stays inside while it is open. `actions` sit on
   the title row, before the close button. */
export const Dialog = ({
  open,
  onClose,
  title,
  actions,
  children,
}: {
  open: boolean;
  onClose: () => void;
  title: React.ReactNode;
  actions?: React.ReactNode;
  children: React.ReactNode;
}) => {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);
  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      onClose={onClose}
      // A click on the dialog itself, not its content, is on the backdrop.
      onClick={(e) => {
        if (e.target === ref.current) onClose();
      }}
      // Near the top, not centred: a dialog that grows (a graph laying out,
      // code) keeps its title where it was.
      className="mx-auto mt-[8vh] mb-auto w-[min(72rem,calc(100vw-2rem))] max-h-[calc(92vh-2rem)] p-0 rounded-(--radius) border border-rule bg-background text-foreground shadow-xl backdrop:bg-ink/40"
    >
      {open && (
        <div className="flex flex-col max-h-[calc(92vh-2rem)]">
          <div className="shrink-0 flex items-center gap-4 px-5 py-3 border-b border-rule">
            <h2 id={titleId} className={`${capLabel} flex-1 min-w-0`}>
              {title}
            </h2>
            {actions}
            <button
              type="button"
              onClick={onClose}
              aria-label="Close"
              className="p-1 -mr-1 text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
            >
              <X aria-hidden className="w-4 h-4" />
            </button>
          </div>
          <div className="min-h-0 overflow-auto">{children}</div>
        </div>
      )}
    </dialog>
  );
};
