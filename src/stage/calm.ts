import { getSettings } from "../lib/settings";

/** Less motion was asked for, in AbixCine or in Windows. */
export const calm = () => getSettings().reduceMotion || (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false);
