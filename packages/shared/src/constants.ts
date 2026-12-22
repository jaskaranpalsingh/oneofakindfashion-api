export const BRAND = {
  name: "ONE OF A KIND FASHION",
  shortName: "OOKF",
  tagline: "Tradition, Styled to Perfection",
  defaultCurrency: "CAD",
  defaultLocale: "en-CA",
  country: "CA",
} as const;

export const DEFAULT_STORE = {
  name: BRAND.name,
  addressLine1: "1283 Millbourne Rd E Northwest",
  city: "Edmonton",
  province: "AB",
  postalCode: "T6K 0W5",
  country: "Canada",
  phone: "587-937-4570",
  email: "Oneofakindfashion11@gmail.com",
  /** Boutique pin — coordinates load embeds faster than address geocoding. */
  latitude: 53.46785,
  longitude: -113.44815,
} as const;

/**
 * Build a Google Maps embed src without an API key.
 *
 * Important: do NOT use `q=lat,lng(Label)` — that triggers Google Places
 * “GetPlace” with an invalid Place ID (“Place info couldn't load”).
 * Use a plain address query (or bare lat,lng) instead.
 */
export function buildMapsEmbedUrl(
  query: string,
  _coords?: { latitude: number; longitude: number } | null
) {
  const q = encodeURIComponent(
    query.trim() ||
      "1283 Millbourne Rd E Northwest, Edmonton, AB T6K 0W5, Canada"
  );
  // iwloc= suppresses the broken place-details card; pin still shows.
  return `https://maps.google.com/maps?q=${q}&z=16&hl=en&ie=UTF8&iwloc=&output=embed`;
}

/** Build Google Maps directions URL for a destination address. */
export function buildMapsDirectionsUrl(destination: string) {
  const dest = encodeURIComponent(destination.trim());
  return `https://www.google.com/maps/dir/?api=1&destination=${dest}`;
}

export const CANADIAN_PROVINCES = [
  { code: "AB", name: "Alberta" },
  { code: "BC", name: "British Columbia" },
  { code: "MB", name: "Manitoba" },
  { code: "NB", name: "New Brunswick" },
  { code: "NL", name: "Newfoundland and Labrador" },
  { code: "NS", name: "Nova Scotia" },
  { code: "NT", name: "Northwest Territories" },
  { code: "NU", name: "Nunavut" },
  { code: "ON", name: "Ontario" },
  { code: "PE", name: "Prince Edward Island" },
  { code: "QC", name: "Quebec" },
  { code: "SK", name: "Saskatchewan" },
  { code: "YT", name: "Yukon" },
] as const;

export const CLOTHING_SIZES = ["XS", "S", "M", "L", "XL", "XXL", "CUSTOM"] as const;

export const SHIPPING_CLASS_LABELS: Record<string, string> = {
  standard_clothing: "Standard Clothing",
  heavy_bridal: "Heavy Bridal Wear",
  jewellery: "Jewellery",
  oversized: "Oversized Packages",
};

/** Default Canada shipping zone templates (admin can edit). */
export const DEFAULT_CANADA_SHIPPING_ZONES = [
  {
    key: "alberta",
    name: "Zone 1 — Alberta",
    provinces: ["AB"],
    sortOrder: 1,
  },
  {
    key: "west_prairies",
    name: "Zone 2 — BC, Saskatchewan & Manitoba",
    provinces: ["BC", "SK", "MB"],
    sortOrder: 2,
  },
  {
    key: "central",
    name: "Zone 3 — Ontario & Quebec",
    provinces: ["ON", "QC"],
    sortOrder: 3,
  },
  {
    key: "atlantic",
    name: "Zone 4 — Atlantic Canada",
    provinces: ["NB", "NL", "NS", "PE"],
    sortOrder: 4,
  },
  {
    key: "territories",
    name: "Zone 5 — Territories",
    provinces: ["YT", "NT", "NU"],
    sortOrder: 5,
  },
] as const;

export const API_VERSION = "v1";
export const DEFAULT_PAGE_SIZE = 24;
export const MAX_PAGE_SIZE = 100;
