import { useState, type ReactNode } from "react";

/** For what can't be undone: the first press asks, in the button's own place, and says what goes. */
export function TwoStep({ children, className = "btn glass sm", label, title, ask, onYes }: {
  children: ReactNode;
  className?: string;
  /** For a button that is only a picture. */
  label?: string;
  title?: string;
  /** What the second button says: the act itself, "Delete 4.2 GB". */
  ask: string;
  onYes: () => void;
}) {
  const [asking, setAsking] = useState(false);
  if (!asking) {
    return <button type="button" className={className} aria-label={label} title={title ?? label} onClick={() => setAsking(true)}>{children}</button>;
  }
  return (
    <span
      className="two-step"
      role="group"
      aria-label={label ?? title}
      onKeyDown={(e) => {
        if (e.key !== "Escape") return;
        e.preventDefault();
        e.stopPropagation();
        setAsking(false);
      }}
    >
      <button type="button" className="btn danger sm" onClick={() => { setAsking(false); onYes(); }}>{ask}</button>
      {/* The safe answer has the focus. */}
      <button type="button" className="btn glass sm" autoFocus onClick={() => setAsking(false)}>Keep</button>
    </span>
  );
}
