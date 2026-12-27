import { useEffect, useRef, useState } from "react";

/** `value`, kept for `ms` after it goes away, so what it draws can fade out instead of vanishing. */
export function useLinger<T>(value: T | null, ms: number): T | null {
  const last = useRef(value);
  const [, over] = useState(0);
  if (value != null) last.current = value;
  useEffect(() => {
    if (value != null || last.current == null) return;
    const t = setTimeout(() => {
      last.current = null;
      over((n) => n + 1);
    }, ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return value ?? last.current;
}
