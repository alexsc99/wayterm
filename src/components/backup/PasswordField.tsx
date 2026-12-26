import React, { useId, useState } from 'react';
import { Eye, EyeOff } from 'lucide-react';

interface PasswordFieldProps {
  label: string;
  value: string;
  onChange: (value: string) => void;
  /** Id of the text that explains the field. */
  describedBy?: string;
  isInvalid?: boolean;
  inputRef?: React.Ref<HTMLInputElement>;
}

export const PasswordField: React.FC<PasswordFieldProps> = ({ label, value, onChange, describedBy, isInvalid, inputRef }) => {
  const id = useId();
  const [isVisible, setIsVisible] = useState(false);
  return (
    <div className="min-w-0">
      <label htmlFor={id} className="block text-xs font-medium text-zinc-400 mb-1">
        {label}
      </label>
      <div className="relative">
        <input
          ref={inputRef}
          id={id}
          type={isVisible ? 'text' : 'password'}
          value={value}
          autoComplete="off"
          spellCheck={false}
          aria-describedby={describedBy}
          aria-invalid={isInvalid}
          onChange={(e) => onChange(e.target.value)}
          className="w-full bg-zinc-950 border border-zinc-700 rounded-lg pl-3 pr-10 py-2 text-xs text-zinc-100 focus:outline-none focus:border-blue-500"
        />
        <button
          type="button"
          aria-label={`${label} ${isVisible ? 'verbergen' : 'anzeigen'}`}
          onClick={() => setIsVisible((prev) => !prev)}
          className="absolute right-2.5 top-1/2 -translate-y-1/2 text-zinc-400 hover:text-zinc-200"
        >
          {isVisible ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
        </button>
      </div>
    </div>
  );
};
