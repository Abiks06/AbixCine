const KEY = "abx.provider.v1";

/** The streaming service they looked at last. */
export const savedProvider = () => {
  try {
    return Number(localStorage.getItem(KEY)) || undefined;
  } catch {
    return undefined;
  }
};

export function saveProvider(id: number) {
  try {
    localStorage.setItem(KEY, String(id));
  } catch {
    /* private mode */
  }
}
