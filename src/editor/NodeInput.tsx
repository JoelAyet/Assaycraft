import { forwardRef, useEffect, useRef, useState, type InputHTMLAttributes, type TextareaHTMLAttributes } from 'react';

/**
 * Controlled `<input>` wrapper for TipTap ReactNodeViews. TipTap batches React portal
 * updates via `queueMicrotask`, so reading `value` straight from node attrs resets the DOM
 * input synchronously and then overwrites it a microtask later — jumping the caret to the
 * end on mid-string edits. Keeping synchronous local state prevents that jump while still
 * staying in sync with external updates (e.g. undo/redo or sync reloads).
 */
export const NodeInput = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement>>(function NodeInput(
  { value, onChange, onBlur, onDragStart, ...rest },
  ref,
) {
  const str = value == null ? '' : String(value);
  const [local, setLocal] = useState(str);
  const pendingRef = useRef<string | null>(null);

  useEffect(() => {
    if (pendingRef.current !== null) {
      if (str === pendingRef.current) {
        pendingRef.current = null;
        return;
      }
      if (str.trim() === pendingRef.current.trim()) return;
      pendingRef.current = null;
    }
    setLocal(str);
  }, [str]);

  return (
    <input
      {...rest}
      ref={ref}
      value={local}
      onChange={(e) => {
        const next = e.target.value;
        pendingRef.current = next;
        setLocal(next);
        onChange?.(e);
      }}
      onBlur={(e) => {
        if (pendingRef.current !== null) {
          pendingRef.current = null;
          setLocal(str);
        }
        onBlur?.(e);
      }}
      onDragStart={(e) => {
        e.stopPropagation();
        onDragStart?.(e);
      }}
    />
  );
});

/** Controlled `<textarea>` counterpart to {@link NodeInput} for TipTap ReactNodeViews. */
export const NodeTextarea = forwardRef<HTMLTextAreaElement, TextareaHTMLAttributes<HTMLTextAreaElement>>(function NodeTextarea(
  { value, onChange, onBlur, onDragStart, ...rest },
  ref,
) {
  const str = value == null ? '' : String(value);
  const [local, setLocal] = useState(str);
  const pendingRef = useRef<string | null>(null);

  useEffect(() => {
    if (pendingRef.current !== null) {
      if (str === pendingRef.current) {
        pendingRef.current = null;
        return;
      }
      if (str.trim() === pendingRef.current.trim()) return;
      pendingRef.current = null;
    }
    setLocal(str);
  }, [str]);

  return (
    <textarea
      {...rest}
      ref={ref}
      value={local}
      onChange={(e) => {
        const next = e.target.value;
        pendingRef.current = next;
        setLocal(next);
        onChange?.(e);
      }}
      onBlur={(e) => {
        if (pendingRef.current !== null) {
          pendingRef.current = null;
          setLocal(str);
        }
        onBlur?.(e);
      }}
      onDragStart={(e) => {
        e.stopPropagation();
        onDragStart?.(e);
      }}
    />
  );
});
