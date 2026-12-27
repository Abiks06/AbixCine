import { useId } from "react";
import { FOLDS, foldPath } from "./curtain";

const SIDE = Array.from({ length: FOLDS }, (_, i) => <path key={i} className={`fold-${i + 1}`} d={foldPath(i)} />);

/**
 * AbixCine's mark: two curtains drawn aside. The A is not drawn, it is the light between them. The
 * top bar's wears the colour of the title someone is on; everywhere else it is red, like the icon.
 * Its cloth takes --curtain (base.css).
 */
export function LogoMark({ size }: { size: number }) {
  const light = useId();
  return (
    <svg className="curtain" width={size} height={size} viewBox="0 0 100 100" aria-hidden>
      <defs>
        <radialGradient id={light} cx="50%" cy="74%" r="66%">
          <stop offset="0" stopColor="#fffdf7" />
          <stop offset="0.5" stopColor="#ffecca" />
          <stop offset="1" stopColor="#ffbf78" />
        </radialGradient>
      </defs>
      <rect width="100" height="100" fill={`url(#${light})`} />
      {SIDE}
      <g transform="matrix(-1 0 0 1 100 0)">{SIDE}</g>
    </svg>
  );
}

export function Wordmark() {
  return <span className="wordmark">AbixCine</span>;
}
