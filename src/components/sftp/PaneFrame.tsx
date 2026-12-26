import React, { useState, type ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';
import type { PaneAccent } from './FileRow';

const DROP_COLORS: Readonly<Record<PaneAccent, { frame: string; cover: string; text: string }>> = {
  blue: {
    frame: 'border-blue-500 ring-2 ring-blue-500/50 bg-blue-950/10',
    cover: 'bg-blue-500/10',
    text: 'border-blue-500/50 text-blue-300',
  },
  emerald: {
    frame: 'border-emerald-500 ring-2 ring-emerald-500/50 bg-emerald-950/10',
    cover: 'bg-emerald-500/10',
    text: 'border-emerald-500/50 text-emerald-300',
  },
};

interface PaneFrameProps {
  label: string;
  accent: PaneAccent;
  dropIcon: LucideIcon;
  dropText: string;
  /** Whether the pane can use what is dragged over it. */
  accepts: (types: readonly string[]) => boolean;
  onDrop: (event: React.DragEvent) => void;
  children: ReactNode;
}

/** One of the two halves, as a target for files. */
export const PaneFrame: React.FC<PaneFrameProps> = ({ label, accent, dropIcon: DropIcon, dropText, accepts, onDrop, children }) => {
  const [isDraggedOver, setIsDraggedOver] = useState(false);
  const colors = DROP_COLORS[accent];
  return (
    <section
      aria-label={label}
      onDragOver={(event) => {
        event.preventDefault();
        event.stopPropagation();
        const isAccepted = accepts(event.dataTransfer.types);
        event.dataTransfer.dropEffect = isAccepted ? 'copy' : 'none';
        setIsDraggedOver(isAccepted);
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setIsDraggedOver(false);
      }}
      onDrop={(event) => {
        event.preventDefault();
        event.stopPropagation();
        setIsDraggedOver(false);
        if (accepts(event.dataTransfer.types)) onDrop(event);
      }}
      className={`relative min-w-0 min-h-0 bg-zinc-900/80 border rounded-xl flex flex-col overflow-hidden transition-colors ${
        isDraggedOver ? colors.frame : 'border-zinc-800'
      }`}
    >
      {isDraggedOver && (
        <div className={`pointer-events-none absolute inset-0 backdrop-blur-[1px] flex items-center justify-center z-20 p-4 ${colors.cover}`}>
          <div className={`max-w-full px-4 py-2 rounded-xl bg-zinc-900/95 border text-xs font-medium shadow-lg flex items-center gap-2 ${colors.text}`}>
            <DropIcon aria-hidden className="w-4 h-4 shrink-0" />
            <span className="min-w-0 break-words line-clamp-3">{dropText}</span>
          </div>
        </div>
      )}
      {children}
    </section>
  );
};
