import type { createSkipBadge, createToaster } from "../../player/feedback";
import { usePlayerStore } from "../../player/usePlayerStore";
import { Icon } from "../Icon";

export function Toast({ store }: { store: ReturnType<typeof createToaster>["store"] }) {
  const { toast } = usePlayerStore(store);
  if (!toast) return null;
  const { meter } = toast;
  return (
    <div className={`ptoast ${toast.out ? "out" : ""}`} key={toast.id} role="status" aria-live="polite">
      <i className="dot" />
      {toast.msg}
      {meter && (
        <span className="pt-meter" aria-hidden style={meter.mark != null ? { ["--mark" as string]: `${meter.mark * 100}%` } : undefined}>
          <i style={{ transform: `scaleX(${Math.max(0, Math.min(1, meter.v))})` }} />
        </span>
      )}
    </div>
  );
}

export function SkipBadge({ store }: { store: ReturnType<typeof createSkipBadge>["store"] }) {
  const { badge } = usePlayerStore(store);
  if (!badge) return null;
  const forward = badge.total > 0;
  return (
    <div className={`seek-bump ${forward ? "fwd" : "back"} ${badge.again ? "again" : ""}`} key={badge.n} aria-hidden>
      <Icon name={forward ? "fwd" : "rew"} size={22} />
      <span>{forward ? "+" : "−"}{Math.abs(badge.total)}s</span>
    </div>
  );
}
