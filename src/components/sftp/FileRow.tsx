import React, { memo } from 'react';
import { File, Folder } from 'lucide-react';
import { describeFile, formatFileSize, formatFileTime, type FileColumn, type FileItem } from '../../utils/fileList';

/** Colour of a side: blue for this Mac, green for the server. */
export type PaneAccent = 'blue' | 'emerald';

interface FileRowProps {
  id: string;
  index: number;
  file: FileItem;
  columns: readonly FileColumn[];
  /** `grid-template-columns`, the same as in the header. */
  template: string;
  accent: PaneAccent;
  isSelected: boolean;
  /** The keyboard is here. */
  isActive: boolean;
}

const cellText = (file: FileItem, column: Exclude<FileColumn, 'name'>): string => {
  if (column === 'modified') return formatFileTime(file.modifyTime);
  if (column === 'permissions') return file.permissions ?? '';
  return file.isDirectory ? '' : formatFileSize(file.size);
};

/** The list handles all events of its rows and finds the entry by `data-index`. */
export const FileRow = memo(function FileRow({ id, index, file, columns, template, accent, isSelected, isActive }: FileRowProps) {
  const selectedColor = accent === 'blue' ? 'bg-blue-600 text-white' : 'bg-emerald-600 text-white';
  const Icon = file.isDirectory ? Folder : File;
  return (
    <div
      id={id}
      role="row"
      aria-rowindex={index + 2}
      aria-selected={isSelected}
      data-vrow
      data-index={index}
      draggable
      title={describeFile(file)}
      style={{ gridTemplateColumns: template }}
      className={`grid items-center gap-2 h-7 px-2 rounded-lg text-xs cursor-pointer select-none ${
        isSelected ? selectedColor : 'text-zinc-300 hover:bg-zinc-800'
      } ${isActive ? `group-focus/files:ring-1 ring-inset ${isSelected ? 'ring-white/80' : 'ring-zinc-400'}` : ''}`}
    >
      {columns.map((column) =>
        column === 'name' ? (
          <div key={column} role="gridcell" className="flex items-center gap-2 min-w-0">
            <Icon aria-hidden className={`w-4 h-4 shrink-0 ${isSelected ? 'text-white/80' : file.isDirectory ? 'text-amber-400' : 'text-zinc-400'}`} />
            <span className="truncate">{file.name}</span>
          </div>
        ) : (
          <div
            key={column}
            role="gridcell"
            className={`text-[11px] text-right tabular-nums whitespace-nowrap ${isSelected ? 'text-white/80' : 'text-zinc-500'}`}
          >
            {cellText(file, column)}
          </div>
        )
      )}
    </div>
  );
});
