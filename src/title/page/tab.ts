import { type FocusEvent, useState } from "react";

/** Tab stops at one card in each row: the one that had the focus last. Spread the third on what holds the cards. */
export function useTab(start: number, onTab?: (i: number) => void) {
  const [tab, setTab] = useState(start);
  const onFocus = (e: FocusEvent<HTMLElement>) => {
    const i = Number((e.target as HTMLElement).closest<HTMLElement>("[data-i]")?.dataset.i ?? NaN);
    if (Number.isNaN(i) || i === tab) return;
    setTab(i);
    onTab?.(i);
  };
  return [tab, setTab, { className: "nt-cards", onFocus }] as const;
}
