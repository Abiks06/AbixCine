import { burst } from "../lib/burst";
import { setRating, useRating, type Rating } from "../lib/ratings";
import { toast } from "../lib/toast";
import type { Media } from "../lib/types";
import { Icon } from "./Icon";

/** "Loved it" and "Not for me": the viewer's own word on a title, which steers every recommendation. */
export function RateButtons({ media, aliases = [], size, named }: { media: Media; aliases?: (string | undefined)[]; size?: "sm"; /** With their names beside them. */ named?: boolean }) {
  const rating = useRating(media.key, ...aliases);
  const rate = (next: Rating, el: HTMLElement) => {
    if (rating === next) return setRating(media, null, aliases);
    setRating(media, next, aliases);
    if (next === "love") burst(el);
    toast(next === "love" ? "Loved it. You'll see more like this" : "Not for you. You'll see less like this", {
      icon: next === "love" ? "heartOn" : "thumbDown",
      action: { label: "Undo", run: () => setRating(media, rating ?? null, aliases) },
    });
  };
  const button = (value: Rating, label: string, icon: string) => (
    <button
      type="button"
      className={`btn glass ${named ? "" : "icon"} ${size ?? ""} rate-${value} ${rating === value ? "on" : ""}`}
      aria-pressed={rating === value}
      aria-label={label}
      title={rating === value ? `${label} (click to take back)` : label}
      onClick={(e) => rate(value, e.currentTarget)}
    >
      <Icon name={icon} size={size ? 15 : 16} />
      {named && <span>{label}</span>}
    </button>
  );
  return (
    <span className="rate-pair">
      {button("love", "Loved it", rating === "love" ? "heartOn" : "heart")}
      {button("no", "Not for me", "thumbDown")}
    </span>
  );
}
