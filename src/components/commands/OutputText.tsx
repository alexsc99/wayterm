import React, { memo, useMemo, useRef } from 'react';
import { useVirtualRows } from '../../hooks/useVirtualRows';
import { outputRows } from '../../utils/hostCommandRun';

/** Up to this length the browser shows a text in one piece without a noticeable delay. */
const MAX_WHOLE_LENGTH = 20_000;

const FRAME = 'max-h-72 overflow-auto bg-zinc-950 border rounded-lg p-2.5 text-[11px] leading-4 font-mono select-text';

interface OutputTextProps {
  text: string;
  isError: boolean;
}

/** Only the visible rows of a long text. */
const LongText: React.FC<OutputTextProps & { className: string }> = ({ text, className }) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const rows = useMemo(() => outputRows(text), [text]);
  const { onScroll, start, end, padTop, padBottom } = useVirtualRows(containerRef, rows.length, { estimatedRowHeight: 16 });
  return (
    <div ref={containerRef} onScroll={onScroll} tabIndex={0} className={`${className} whitespace-pre`}>
      {padTop > 0 && <div style={{ height: padTop }} />}
      {rows.slice(start, end).map((row, index) => <div key={start + index} data-vrow className="h-4">{row}</div>)}
      {padBottom > 0 && <div style={{ height: padBottom }} />}
    </div>
  );
};

/** What a server has written, always as plain text. */
export const OutputText = memo<OutputTextProps>(({ text, isError }) => {
  const className = `${FRAME} ${isError ? 'border-red-500/30 text-red-300' : 'border-zinc-800 text-zinc-200'}`;
  return (
    <div>
      <p className={`mb-1 text-[11px] font-medium ${isError ? 'text-red-400' : 'text-zinc-400'}`}>{isError ? 'Fehlerausgabe' : 'Ausgabe'}</p>
      {text.length > MAX_WHOLE_LENGTH
        ? <LongText text={text} isError={isError} className={className} />
        : <pre className={`${className} whitespace-pre-wrap break-words`}>{text}</pre>}
    </div>
  );
});
OutputText.displayName = 'OutputText';
