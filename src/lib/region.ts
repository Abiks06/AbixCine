/**
 * The user's country, for "Popular in Nigeria", the streaming services sold there, age ratings and
 * release dates. The locale's region subtag wins ("en-GB" → GB). A bare "en" or the stock "en-US"
 * many machines ship with says little, so when the time zone clearly points elsewhere
 * ("Africa/Lagos"), the time zone wins.
 */

/** Time zone → ISO 3166-1 country, for the zones where that's unambiguous and common. */
const ZONE_COUNTRY: Record<string, string> = {
  "Africa/Lagos": "NG", "Africa/Accra": "GH", "Africa/Nairobi": "KE", "Africa/Johannesburg": "ZA", "Africa/Cairo": "EG",
  "Africa/Casablanca": "MA", "Africa/Algiers": "DZ", "Africa/Tunis": "TN", "Africa/Abidjan": "CI", "Africa/Dakar": "SN",
  "Africa/Kampala": "UG", "Africa/Dar_es_Salaam": "TZ", "Africa/Addis_Ababa": "ET", "Africa/Kigali": "RW", "Africa/Harare": "ZW",
  "Africa/Lusaka": "ZM", "Africa/Douala": "CM", "Africa/Kinshasa": "CD", "Africa/Luanda": "AO", "Africa/Maputo": "MZ",
  "Europe/London": "GB", "Europe/Dublin": "IE", "Europe/Paris": "FR", "Europe/Berlin": "DE", "Europe/Madrid": "ES",
  "Europe/Rome": "IT", "Europe/Amsterdam": "NL", "Europe/Brussels": "BE", "Europe/Zurich": "CH", "Europe/Vienna": "AT",
  "Europe/Stockholm": "SE", "Europe/Oslo": "NO", "Europe/Copenhagen": "DK", "Europe/Helsinki": "FI", "Europe/Warsaw": "PL",
  "Europe/Prague": "CZ", "Europe/Lisbon": "PT", "Europe/Athens": "GR", "Europe/Istanbul": "TR", "Europe/Kyiv": "UA",
  "Europe/Kiev": "UA", "Europe/Bucharest": "RO", "Europe/Budapest": "HU", "Europe/Moscow": "RU",
  "Asia/Kolkata": "IN", "Asia/Calcutta": "IN", "Asia/Tokyo": "JP", "Asia/Seoul": "KR", "Asia/Shanghai": "CN",
  "Asia/Hong_Kong": "HK", "Asia/Taipei": "TW", "Asia/Singapore": "SG", "Asia/Manila": "PH", "Asia/Jakarta": "ID",
  "Asia/Bangkok": "TH", "Asia/Ho_Chi_Minh": "VN", "Asia/Kuala_Lumpur": "MY", "Asia/Karachi": "PK", "Asia/Dhaka": "BD",
  "Asia/Dubai": "AE", "Asia/Riyadh": "SA", "Asia/Jerusalem": "IL", "Asia/Tehran": "IR",
  "Australia/Sydney": "AU", "Australia/Melbourne": "AU", "Australia/Brisbane": "AU", "Australia/Perth": "AU",
  "Pacific/Auckland": "NZ", "America/Toronto": "CA", "America/Vancouver": "CA", "America/Mexico_City": "MX",
  "America/Sao_Paulo": "BR", "America/Argentina/Buenos_Aires": "AR", "America/Bogota": "CO", "America/Lima": "PE",
  "America/Santiago": "CL", "America/Caracas": "VE", "America/Jamaica": "JM",
};

/** Pure: pick the country from a locale list and a time zone. */
export function regionFrom(locales: readonly string[], timeZone?: string): string {
  const fromLocale = locales
    .map((l) => l.split("-").slice(1).find((t) => /^[a-z]{2}$/i.test(t))?.toUpperCase())
    .find(Boolean);
  const fromZone = timeZone ? ZONE_COUNTRY[timeZone] : undefined;
  // "en-US" on a machine set to Lagos time is a default, not a choice.
  if (fromLocale && !(fromLocale === "US" && fromZone)) return fromLocale;
  return fromZone ?? fromLocale ?? "US";
}

let memo: string | undefined;
export function userRegion(): string {
  if (memo) return memo;
  const locales = typeof navigator !== "undefined" ? [...(navigator.languages ?? []), navigator.language].filter(Boolean) : [];
  let zone: string | undefined;
  try {
    zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  } catch {
    /* no Intl time zone */
  }
  memo = regionFrom(locales, zone);
  return memo;
}

/** "NG" → "Nigeria", in the user's language. */
export function regionName(code: string): string {
  try {
    return new Intl.DisplayNames(undefined, { type: "region" }).of(code) ?? code;
  } catch {
    return code;
  }
}
