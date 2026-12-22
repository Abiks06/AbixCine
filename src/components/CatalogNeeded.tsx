import { Link } from "react-router-dom";
import { getAuth, leaveGuest } from "../lib/account";
import { Icon } from "./Icon";

/**
 * Why films and series are missing (`!hasTmdb()`). They come through the AbixCine server, which
 * wants an account, or straight from TMDB with the viewer's own key. A guest's quickest way in is
 * to sign in; someone already signed in is on a server that doesn't offer them.
 */
export const catalogReason = () =>
  getAuth().user
    ? "Your AbixCine server doesn't provide films and series. Add your own TMDB key to see them."
    : "Sign in to see films and series, or use your own TMDB key. Anime works without an account.";

export const catalogHeading = () => (getAuth().user ? "Add a TMDB key" : "Sign in for films and series");

/** The buttons that fix it, main one first. */
export function CatalogActions() {
  const guest = !getAuth().user;
  return (
    <>
      {guest && (
        <button type="button" className="btn play sm" onClick={leaveGuest}>
          <Icon name="user" size={15} /> Sign in
        </button>
      )}
      <Link to="/settings#catalog" className={`btn ${guest ? "glass" : "play"} sm`} viewTransition>
        {guest ? "Use a TMDB key" : <><Icon name="gear" size={15} /> Open Settings</>}
      </Link>
    </>
  );
}
