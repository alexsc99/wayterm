import React, { useCallback, useLayoutEffect, useRef, useState } from 'react';

/** CSS place of the menu: below the trigger or, if there is more room, above it. */
export interface MenuPosition {
  left: number;
  top?: number;
  bottom?: number;
  width: number;
  maxHeight: number;
}

const focusTrigger = (trigger: HTMLElement): void => trigger.focus();

/**
 * Popup menu anchored to a trigger element: viewport-clamped position, outside-click/Escape close, initial focus.
 * `giveFocusBack` decides where the focus goes when the user leaves the menu.
 */
export function useAnchoredMenu(rootContainerRef: React.RefObject<HTMLDivElement>, giveFocusBack = focusTrigger) {
  const [menuAnchor, setMenuAnchor] = useState<HTMLElement | null>(null);
  const giveFocusBackRef = useRef(giveFocusBack);
  giveFocusBackRef.current = giveFocusBack;
  const menuRef = useRef<HTMLDivElement>(null);
  const [menuPosition, setMenuPosition] = useState<MenuPosition>({ left: 8, top: 8, width: 300, maxHeight: 300 });

  /** Closes the menu without a choice, or before a dialog that will give the focus back to where it was. */
  const leaveMenu = useCallback(() => {
    if (!menuAnchor) return;
    setMenuAnchor(null);
    giveFocusBackRef.current(menuAnchor);
  }, [menuAnchor]);

  useLayoutEffect(() => {
    if (!menuAnchor) return;
    const positionMenu = () => {
      const rect = menuAnchor.getBoundingClientRect();
      const margin = 8;
      const width = Math.max(0, Math.min(320, window.innerWidth - margin * 2));
      const below = Math.max(0, window.innerHeight - rect.bottom - margin - 4);
      const above = Math.max(0, rect.top - margin - 4);
      const opensBelow = below >= Math.min(260, above);
      setMenuPosition({
        left: Math.max(margin, Math.min(rect.left, window.innerWidth - width - margin)),
        // Fixed at the trigger, whatever a search in the menu does to its height.
        ...(opensBelow ? { top: rect.bottom + 4 } : { bottom: window.innerHeight - rect.top + 4 }),
        width,
        maxHeight: Math.min(420, opensBelow ? below : above),
      });
    };
    positionMenu();
    const frame = requestAnimationFrame(() => menuRef.current?.querySelector<HTMLElement>('input, button:enabled')?.focus());
    const closeOutside = (event: PointerEvent) => {
      if (!menuRef.current?.contains(event.target as Node) && !menuAnchor.contains(event.target as Node)) setMenuAnchor(null);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      leaveMenu();
    };
    document.addEventListener('pointerdown', closeOutside);
    document.addEventListener('keydown', closeOnEscape, true);
    window.addEventListener('resize', positionMenu);
    window.addEventListener('scroll', positionMenu, true);
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(positionMenu) : null;
    if (rootContainerRef.current) observer?.observe(rootContainerRef.current);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener('pointerdown', closeOutside);
      document.removeEventListener('keydown', closeOnEscape, true);
      window.removeEventListener('resize', positionMenu);
      window.removeEventListener('scroll', positionMenu, true);
      observer?.disconnect();
    };
  }, [menuAnchor, leaveMenu, rootContainerRef]);

  return { menuAnchor, setMenuAnchor, leaveMenu, menuRef, menuPosition };
}
