"use client";

import { useEffect, useRef, useState } from "react";
import { Plus, X } from "lucide-react";
import type { Tab } from "../../lib/notebook";

/* The open notebooks, as an editor's tabs: a click shows one, a double click
   renames it, × or a middle click closes it, + opens an empty one. The tabs
   scroll sideways when they outgrow the bar, keeping the one on screen in
   view; `actions` stay at its right end. */
export const TabBar = ({
  tabs,
  active,
  onSelect,
  onClose,
  onNew,
  onRename,
  actions,
}: {
  tabs: Tab[];
  active: string;
  onSelect: (id: string) => void;
  onClose: (id: string) => void;
  onNew: () => void;
  onRename: (id: string, title: string) => void;
  actions?: React.ReactNode;
}) => {
  const [renaming, setRenaming] = useState<string | null>(null);
  const bar = useRef<HTMLDivElement>(null);
  useEffect(() => {
    bar.current
      ?.querySelector<HTMLElement>(`[data-tab="${active}"]`)
      ?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [active, tabs.length]);

  return (
    <div className="shrink-0 flex items-stretch border-b border-rule bg-muted">
      <div ref={bar} role="tablist" aria-label="Open notebooks" className="flex items-stretch min-w-0 overflow-x-auto [scrollbar-width:thin]">
        {tabs.map((tab) => {
          const on = tab.id === active;
          return (
            <div
              key={tab.id}
              data-tab={tab.id}
              onAuxClick={(e) => {
                if (e.button === 1) onClose(tab.id);
              }}
              className={`group relative shrink-0 flex items-center gap-1 pl-3 pr-1.5 h-9 border-r border-rule font-mono text-xs transition-colors ${on ? "bg-background text-foreground" : "text-muted-foreground hover:text-foreground"}`}
            >
              {on && <span aria-hidden className="absolute inset-x-0 top-0 h-0.5 bg-set-a" />}
              {renaming === tab.id ? (
                <input
                  autoFocus
                  defaultValue={tab.title}
                  aria-label="Notebook name"
                  onFocus={(e) => e.currentTarget.select()}
                  onBlur={(e) => {
                    onRename(tab.id, e.currentTarget.value);
                    setRenaming(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      onRename(tab.id, e.currentTarget.value);
                      setRenaming(null);
                    }
                    if (e.key === "Escape") setRenaming(null);
                  }}
                  className="w-32 h-6 px-1 rounded-(--radius) border border-set-a bg-background text-foreground focus:outline-none"
                />
              ) : (
                <button
                  type="button"
                  role="tab"
                  aria-selected={on}
                  onClick={() => onSelect(tab.id)}
                  onDoubleClick={() => setRenaming(tab.id)}
                  title={`${tab.title} (double-click to rename)`}
                  className="max-w-48 truncate cursor-pointer"
                >
                  {tab.title}
                </button>
              )}
              <button
                type="button"
                onClick={() => onClose(tab.id)}
                aria-label={`Close ${tab.title}`}
                title="Close"
                className={`p-0.5 rounded-(--radius) cursor-pointer hover:bg-(--set-a-05) hover:text-foreground transition-opacity ${on ? "opacity-100" : "opacity-0 group-hover:opacity-100 focus-visible:opacity-100"}`}
              >
                <X aria-hidden className="w-3.5 h-3.5" />
              </button>
            </div>
          );
        })}
      </div>
      <button
        type="button"
        onClick={onNew}
        aria-label="New notebook"
        title="New notebook"
        className="shrink-0 px-2.5 text-muted-foreground hover:text-foreground cursor-pointer transition-colors"
      >
        <Plus aria-hidden className="w-4 h-4" />
      </button>
      {actions && (
        <nav aria-label="Notebook actions" className="shrink-0 ml-auto flex items-center gap-4 pl-3 pr-5 border-l border-rule">
          {actions}
        </nav>
      )}
    </div>
  );
};
