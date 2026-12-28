import { useEffect, useRef, useState } from "react";
import { useAuth } from "../lib/account";
import { cancelSignOut, requestSignOut, signOutAnyway, useSignOutStep } from "../lib/signOut";
import { isTopModal, useModalFocusTrap } from "../lib/useModalFocusTrap";
import { Icon } from "./Icon";

/** Shown when signing out would throw away changes the account doesn't have yet. */
export function SignOutDialog() {
  const step = useSignOutStep();
  const { user } = useAuth();
  // Stays up, busy, while "Try again" runs; the first attempt has no dialog yet.
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (step === "unsent") setOpen(true);
    else if (step === "idle") setOpen(false);
  }, [step]);
  const busy = step === "sending";
  const box = useRef<HTMLDivElement>(null);
  useModalFocusTrap(open, box);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || !isTopModal(box.current)) return;
      e.preventDefault();
      e.stopPropagation();
      if (!busy) cancelSignOut();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open, busy]);

  if (!open) return null;
  return (
    <div
      className="dl-modal-scrim"
      role="dialog"
      aria-modal="true"
      aria-labelledby="so-title"
      aria-describedby="so-copy"
      onClick={(e) => e.target === e.currentTarget && !busy && cancelSignOut()}
    >
      <div className="dl-modal glass" ref={box} tabIndex={-1}>
        <div className="dl-modal-head">
          <span className="dl-modal-ic" aria-hidden><Icon name="logout" size={20} /></span>
          <h2 id="so-title">Some changes aren't saved to your account</h2>
        </div>
        <p className="dl-modal-copy" id="so-copy">
          {user
            ? "AbixCine couldn't reach the server. If you sign out now, your latest progress, My List or settings changes on this PC will be lost."
            : "Your sign-in expired before they could be saved. Cancel and sign in again to keep them, or sign out to remove them from this PC."}
        </p>
        <div className="dl-modal-acts">
          <button type="button" className="btn glass sm" disabled={busy} onClick={() => void signOutAnyway()}>Sign out anyway</button>
          <button type="button" className="btn glass sm" disabled={busy} onClick={cancelSignOut}>Cancel</button>
          {user && (
            <button type="button" className="btn play sm" data-autofocus disabled={busy} onClick={() => void requestSignOut()}>
              {busy ? "Saving…" : "Try again"}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
