import type { ComponentProps } from "react";
import { Scrubber } from "../Playhead";
import { useTrickplay } from "./useTrickplay";

type Preview = Omit<Parameters<typeof useTrickplay>[0], "hoverStore">;

/**
 * The seek bar with its previews. A component of its own so that moving along the bar re-renders
 * the bar: as a hook of Player, each new preview re-rendered the whole player.
 */
export function ScrubBar({ preview, ...bar }: Omit<ComponentProps<typeof Scrubber>, "thumb"> & { preview: Preview }) {
  const thumb = useTrickplay({ ...preview, hoverStore: bar.hoverStore });
  return <Scrubber {...bar} thumb={thumb} />;
}
