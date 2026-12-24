import { useEffect, useState } from "react";

/** True once `on` has held for `ms`. Starts over when `key` changes. */
export function useAfter(on: boolean, ms: number, key: string): boolean {
  const [fired, setFired] = useState<string | null>(null);
  useEffect(() => {
    setFired(null);
    if (!on) return;
    const t = setTimeout(() => setFired(key), ms);
    return () => clearTimeout(t);
  }, [on, ms, key]);
  return on && fired === key;
}
