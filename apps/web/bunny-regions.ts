import type { BunnyRegionChoice } from "../../packages/providers/bunny.ts";

export type BunnyRegionGroup =
  | "North America"
  | "Europe"
  | "Asia-Pacific"
  | "South America"
  | "Middle East & Africa"
  | "Other";

export interface BunnyRegionOption {
  value: string;
  code: string;
  /** Human-readable city, country and code, e.g. "Los Angeles, US (LA)". */
  shortLabel: string;
  /** Option label including capacity availability note when needed. */
  label: string;
  hasCapacity: boolean;
  group: BunnyRegionGroup;
}

export interface GroupedBunnyRegions {
  group: BunnyRegionGroup;
  options: BunnyRegionOption[];
}

interface RegionMetadata {
  city: string;
  country: string;
  group: Exclude<BunnyRegionGroup, "Other">;
}

const groupOrder: readonly BunnyRegionGroup[] = [
  "North America",
  "Europe",
  "Asia-Pacific",
  "South America",
  "Middle East & Africa",
  "Other",
];

const regionCatalog: Readonly<Record<string, RegionMetadata>> = {
  // North America
  LA: { city: "Los Angeles", country: "US", group: "North America" },
  NY: { city: "New York", country: "US", group: "North America" },
  MI: { city: "Miami", country: "US", group: "North America" },
  MIA: { city: "Miami", country: "US", group: "North America" },
  FL: { city: "Miami", country: "US", group: "North America" },
  WA: { city: "Seattle", country: "US", group: "North America" },
  SEA: { city: "Seattle", country: "US", group: "North America" },
  TX: { city: "Dallas", country: "US", group: "North America" },
  DAL: { city: "Dallas", country: "US", group: "North America" },
  IL: { city: "Chicago", country: "US", group: "North America" },
  CHI: { city: "Chicago", country: "US", group: "North America" },
  GA: { city: "Atlanta", country: "US", group: "North America" },
  ATL: { city: "Atlanta", country: "US", group: "North America" },
  VA: { city: "Ashburn", country: "US", group: "North America" },
  ASH: { city: "Ashburn", country: "US", group: "North America" },
  NJ: { city: "Newark", country: "US", group: "North America" },
  SJ: { city: "San Jose", country: "US", group: "North America" },
  SJC: { city: "San Jose", country: "US", group: "North America" },
  BOS: { city: "Boston", country: "US", group: "North America" },
  DEN: { city: "Denver", country: "US", group: "North America" },
  CA: { city: "Toronto", country: "CA", group: "North America" },
  TOR: { city: "Toronto", country: "CA", group: "North America" },
  YTO: { city: "Toronto", country: "CA", group: "North America" },
  MX: { city: "Mexico City", country: "MX", group: "North America" },
  MEX: { city: "Mexico City", country: "MX", group: "North America" },

  // Europe
  DE: { city: "Frankfurt", country: "DE", group: "Europe" },
  FRA: { city: "Frankfurt", country: "DE", group: "Europe" },
  NL: { city: "Amsterdam", country: "NL", group: "Europe" },
  AMS: { city: "Amsterdam", country: "NL", group: "Europe" },
  UK: { city: "London", country: "UK", group: "Europe" },
  GB: { city: "London", country: "UK", group: "Europe" },
  LON: { city: "London", country: "UK", group: "Europe" },
  FR: { city: "Paris", country: "FR", group: "Europe" },
  PAR: { city: "Paris", country: "FR", group: "Europe" },
  ES: { city: "Madrid", country: "ES", group: "Europe" },
  MAD: { city: "Madrid", country: "ES", group: "Europe" },
  IT: { city: "Milan", country: "IT", group: "Europe" },
  MIL: { city: "Milan", country: "IT", group: "Europe" },
  SE: { city: "Stockholm", country: "SE", group: "Europe" },
  STO: { city: "Stockholm", country: "SE", group: "Europe" },
  PL: { city: "Warsaw", country: "PL", group: "Europe" },
  WAW: { city: "Warsaw", country: "PL", group: "Europe" },
  CZ: { city: "Prague", country: "CZ", group: "Europe" },
  PRG: { city: "Prague", country: "CZ", group: "Europe" },
  RO: { city: "Bucharest", country: "RO", group: "Europe" },
  BUH: { city: "Bucharest", country: "RO", group: "Europe" },
  BG: { city: "Sofia", country: "BG", group: "Europe" },
  SOF: { city: "Sofia", country: "BG", group: "Europe" },
  AT: { city: "Vienna", country: "AT", group: "Europe" },
  VIE: { city: "Vienna", country: "AT", group: "Europe" },
  CH: { city: "Zurich", country: "CH", group: "Europe" },
  ZRH: { city: "Zurich", country: "CH", group: "Europe" },
  BE: { city: "Brussels", country: "BE", group: "Europe" },
  NO: { city: "Oslo", country: "NO", group: "Europe" },
  OSL: { city: "Oslo", country: "NO", group: "Europe" },
  DK: { city: "Copenhagen", country: "DK", group: "Europe" },
  CPH: { city: "Copenhagen", country: "DK", group: "Europe" },
  FI: { city: "Helsinki", country: "FI", group: "Europe" },
  HEL: { city: "Helsinki", country: "FI", group: "Europe" },
  IE: { city: "Dublin", country: "IE", group: "Europe" },
  DUB: { city: "Dublin", country: "IE", group: "Europe" },
  PT: { city: "Lisbon", country: "PT", group: "Europe" },
  LIS: { city: "Lisbon", country: "PT", group: "Europe" },
  HR: { city: "Zagreb", country: "HR", group: "Europe" },
  ZAG: { city: "Zagreb", country: "HR", group: "Europe" },
  GR: { city: "Athens", country: "GR", group: "Europe" },
  ATH: { city: "Athens", country: "GR", group: "Europe" },

  // Asia-Pacific
  SG: { city: "Singapore", country: "SG", group: "Asia-Pacific" },
  SIN: { city: "Singapore", country: "SG", group: "Asia-Pacific" },
  JP: { city: "Tokyo", country: "JP", group: "Asia-Pacific" },
  TYO: { city: "Tokyo", country: "JP", group: "Asia-Pacific" },
  HK: { city: "Hong Kong", country: "HK", group: "Asia-Pacific" },
  HKG: { city: "Hong Kong", country: "HK", group: "Asia-Pacific" },
  KR: { city: "Seoul", country: "KR", group: "Asia-Pacific" },
  SEL: { city: "Seoul", country: "KR", group: "Asia-Pacific" },
  IN: { city: "Mumbai", country: "IN", group: "Asia-Pacific" },
  BOM: { city: "Mumbai", country: "IN", group: "Asia-Pacific" },
  AU: { city: "Sydney", country: "AU", group: "Asia-Pacific" },
  SYD: { city: "Sydney", country: "AU", group: "Asia-Pacific" },
  SY: { city: "Sydney", country: "AU", group: "Asia-Pacific" },
  MEL: { city: "Melbourne", country: "AU", group: "Asia-Pacific" },
  NZ: { city: "Auckland", country: "NZ", group: "Asia-Pacific" },
  AKL: { city: "Auckland", country: "NZ", group: "Asia-Pacific" },
  TW: { city: "Taipei", country: "TW", group: "Asia-Pacific" },
  ID: { city: "Jakarta", country: "ID", group: "Asia-Pacific" },
  JKT: { city: "Jakarta", country: "ID", group: "Asia-Pacific" },
  MY: { city: "Kuala Lumpur", country: "MY", group: "Asia-Pacific" },
  KUL: { city: "Kuala Lumpur", country: "MY", group: "Asia-Pacific" },
  TH: { city: "Bangkok", country: "TH", group: "Asia-Pacific" },
  BKK: { city: "Bangkok", country: "TH", group: "Asia-Pacific" },
  PH: { city: "Manila", country: "PH", group: "Asia-Pacific" },
  MNL: { city: "Manila", country: "PH", group: "Asia-Pacific" },

  // South America
  BR: { city: "São Paulo", country: "BR", group: "South America" },
  SP: { city: "São Paulo", country: "BR", group: "South America" },
  SAO: { city: "São Paulo", country: "BR", group: "South America" },
  AR: { city: "Buenos Aires", country: "AR", group: "South America" },
  BUE: { city: "Buenos Aires", country: "AR", group: "South America" },
  CL: { city: "Santiago", country: "CL", group: "South America" },
  SCL: { city: "Santiago", country: "CL", group: "South America" },
  CO: { city: "Bogotá", country: "CO", group: "South America" },
  BOG: { city: "Bogotá", country: "CO", group: "South America" },
  PE: { city: "Lima", country: "PE", group: "South America" },
  LIM: { city: "Lima", country: "PE", group: "South America" },

  // Middle East & Africa
  JH: { city: "Johannesburg", country: "ZA", group: "Middle East & Africa" },
  ZA: { city: "Johannesburg", country: "ZA", group: "Middle East & Africa" },
  JNB: { city: "Johannesburg", country: "ZA", group: "Middle East & Africa" },
  NG: { city: "Lagos", country: "NG", group: "Middle East & Africa" },
  LOS: { city: "Lagos", country: "NG", group: "Middle East & Africa" },
  AE: { city: "Dubai", country: "AE", group: "Middle East & Africa" },
  DXB: { city: "Dubai", country: "AE", group: "Middle East & Africa" },
  TR: { city: "Istanbul", country: "TR", group: "Middle East & Africa" },
  IST: { city: "Istanbul", country: "TR", group: "Middle East & Africa" },
  TLV: { city: "Tel Aviv", country: "IL", group: "Middle East & Africa" },
  BH: { city: "Manama", country: "BH", group: "Middle East & Africa" },
  QA: { city: "Doha", country: "QA", group: "Middle East & Africa" },
  EG: { city: "Cairo", country: "EG", group: "Middle East & Africa" },
  KE: { city: "Nairobi", country: "KE", group: "Middle East & Africa" },
};

/** Format one Bunny region choice with city, country, code and geographic group. */
export function formatBunnyRegion(
  region: BunnyRegionChoice,
): BunnyRegionOption {
  const code = region.id.trim();
  const meta = regionCatalog[code.toUpperCase()];
  const apiName = region.name.trim();
  const shortLabel = meta
    ? `${meta.city}, ${meta.country} (${code})`
    : apiName && apiName.toUpperCase() !== code.toUpperCase()
      ? `${apiName} (${code})`
      : code;
  return {
    value: region.id,
    code,
    shortLabel,
    label: `${shortLabel}${region.hasCapacity ? "" : " — capacity unavailable"}`,
    hasCapacity: region.hasCapacity,
    group: meta?.group ?? "Other",
  };
}

/** Group Bunny region choices by geography with readable city/country labels, omitting empty groups. */
export function groupBunnyRegions(
  regions: readonly BunnyRegionChoice[] | null | undefined,
): GroupedBunnyRegions[] {
  if (!regions?.length) return [];
  const byGroup = new Map<BunnyRegionGroup, BunnyRegionOption[]>();
  for (const region of regions) {
    const formatted = formatBunnyRegion(region);
    const list = byGroup.get(formatted.group) ?? [];
    list.push(formatted);
    byGroup.set(formatted.group, list);
  }
  const result: GroupedBunnyRegions[] = [];
  for (const group of groupOrder) {
    const options = byGroup.get(group);
    if (!options?.length) continue;
    options.sort((a, b) => a.shortLabel.localeCompare(b.shortLabel));
    result.push({ group, options });
  }
  return result;
}

/** Resolve a readable label for a selected or manually entered Bunny region code. */
export function describeBunnyRegionCode(
  code: string,
  regions?: readonly BunnyRegionChoice[] | null,
): string {
  const trimmed = code.trim();
  if (!trimmed) return "";
  const listed = regions?.find((entry) => entry.id === trimmed);
  if (listed) return formatBunnyRegion(listed).shortLabel;
  const meta = regionCatalog[trimmed.toUpperCase()];
  return meta ? `${meta.city}, ${meta.country} (${trimmed})` : trimmed;
}

export const regionCodePattern = /^[A-Za-z0-9-]{1,32}$/;
export const maxAdditionalRegions = 15;

export function regionCodeKey(code: string) {
  return code.trim().toUpperCase();
}

export function poolRegions(pool: {
  region: string;
  additionalRegions?: readonly string[] | undefined;
}) {
  return [pool.region, ...(pool.additionalRegions ?? [])];
}

export function parseAdditionalRegions(primary: string, text: string) {
  const regions = text.trim() ? text.split(",").map((code) => code.trim()) : [];
  const seen = new Set([regionCodeKey(primary)]);
  if (regions.length > maxAdditionalRegions)
    return {
      regions: [],
      error: `Choose up to ${maxAdditionalRegions} additional regions.`,
    };
  for (const code of regions) {
    if (!regionCodePattern.test(code))
      return {
        regions: [],
        error:
          "Separate codes with commas. Use 1 to 32 letters, digits or hyphens per code.",
      };
    const key = regionCodeKey(code);
    if (seen.has(key))
      return {
        regions: [],
        error: `Region ${code} is already listed. Use each region once.`,
      };
    seen.add(key);
  }
  return { regions };
}
