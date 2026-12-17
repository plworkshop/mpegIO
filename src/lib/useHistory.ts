// Undo / redo over a value. `set(next)` previews a change (e.g. while dragging a slider);
// `commit()` records the current value as one undo step.

import { useCallback, useRef, useState } from "react";

const LIMIT = 100;

export function useHistory<T>(initial: T) {
  const [value, setState] = useState(initial);
  const current = useRef(initial);
  const committed = useRef(initial);
  const past = useRef<T[]>([]);
  const future = useRef<T[]>([]);
  // Bumped by every committed change, undo and redo ("unsaved changes" compare against it).
  const version = useRef(0);
  const [, rerender] = useState(0);

  const set = useCallback((next: T | ((prev: T) => T)) => {
    const value = typeof next === "function" ? (next as (prev: T) => T)(current.current) : next;
    current.current = value;
    setState(value);
  }, []);

  const commit = useCallback(
    (next?: T | ((prev: T) => T)) => {
      if (next !== undefined) set(next);
      if (current.current === committed.current) return;
      past.current = [...past.current.slice(-(LIMIT - 1)), committed.current];
      future.current = [];
      committed.current = current.current;
      version.current += 1;
      rerender((n) => n + 1);
    },
    [set],
  );

  const jump = useCallback((from: React.RefObject<T[]>, to: React.RefObject<T[]>) => {
    const target = from.current.pop();
    if (target === undefined) return;
    to.current.push(committed.current);
    committed.current = target;
    version.current += 1;
    current.current = target;
    setState(target);
    rerender((n) => n + 1);
  }, []);

  const undo = useCallback(() => jump(past, future), [jump]);
  const redo = useCallback(() => jump(future, past), [jump]);

  return {
    value,
    set,
    commit,
    undo,
    redo,
    canUndo: past.current.length > 0,
    canRedo: future.current.length > 0,
    version: version.current,
  };
}
