/**
 * Single source of truth for Bunny Magic Containers published USD rates and
 * regional outbound transfer tiers, shared between the server pricing engine,
 * SQL analytics, and the dashboard UI.
 */

export const bunnyRegionalEgress = {
  source: "https://bunny.net/docs/magic-containers/pricing",
  checked: "2026-12-14",
  microdollarsPerGb: {
    "Europe and North America": 10_000,
    "Asia and Oceania": 30_000,
    "South America": 45_000,
    "Middle East and Africa": 60_000,
  },
} as const;

export type EgressZone = keyof typeof bunnyRegionalEgress.microdollarsPerGb;

/** Conservative fallback for unrecognized Bunny region codes (highest published tier: $0.06/GB). */
export const bunnyDefaultUnknownRegionEgressGb = 60_000;

export const bunnyRegionZoneMap: Readonly<Record<string, EgressZone>> = {
  // Europe and North America
  DE: "Europe and North America", NL: "Europe and North America", UK: "Europe and North America", GB: "Europe and North America",
  FR: "Europe and North America", ES: "Europe and North America", IT: "Europe and North America", SE: "Europe and North America",
  PL: "Europe and North America", CZ: "Europe and North America", RO: "Europe and North America", BG: "Europe and North America",
  AT: "Europe and North America", CH: "Europe and North America", BE: "Europe and North America", NO: "Europe and North America",
  DK: "Europe and North America", FI: "Europe and North America", IE: "Europe and North America", PT: "Europe and North America",
  NY: "Europe and North America", LA: "Europe and North America", MI: "Europe and North America", WA: "Europe and North America",
  TX: "Europe and North America", IL: "Europe and North America", GA: "Europe and North America", VA: "Europe and North America",
  CA: "Europe and North America", US: "Europe and North America", NJ: "Europe and North America", FL: "Europe and North America",
  EU: "Europe and North America", NA: "Europe and North America",
  // Asia and Oceania
  SG: "Asia and Oceania", JP: "Asia and Oceania", HK: "Asia and Oceania", KR: "Asia and Oceania",
  IN: "Asia and Oceania", AU: "Asia and Oceania", NZ: "Asia and Oceania", SY: "Asia and Oceania",
  TW: "Asia and Oceania", ID: "Asia and Oceania", MY: "Asia and Oceania", TH: "Asia and Oceania",
  AP: "Asia and Oceania", OC: "Asia and Oceania",
  // South America
  BR: "South America", SP: "South America", AR: "South America", CL: "South America",
  PE: "South America", UY: "South America", SA: "South America", LATAM: "South America",
  // Middle East and Africa
  ZA: "Middle East and Africa", AE: "Middle East and Africa", BH: "Middle East and Africa",
  QA: "Middle East and Africa", EG: "Middle East and Africa", KE: "Middle East and Africa",
  NG: "Middle East and Africa", TR: "Middle East and Africa", MEA: "Middle East and Africa",
};

/** Map a Bunny region code to its published Bunny regional egress tier, or null if unknown. */
export function bunnyRegionalEgressForCode(region: string): { zone: EgressZone; microdollarsPerGb: number } | null {
  const zone = bunnyRegionZoneMap[region.trim().toUpperCase()];
  if (!zone) return null;
  return { zone, microdollarsPerGb: bunnyRegionalEgress.microdollarsPerGb[zone] };
}

/**
 * Default egress price in integer microdollars/GB for a Bunny region code.
 * Unrecognized region codes conservatively use the highest published regional
 * tier ($0.06/GB) so cost estimates and budgets do not understate spend.
 */
export function bunnyDefaultEgressForRegion(region: string): number {
  return bunnyRegionalEgressForCode(region)?.microdollarsPerGb ?? bunnyDefaultUnknownRegionEgressGb;
}

/**
 * Build a SQL expression evaluating `bunnyDefaultEgressForRegion(column)` so
 * SQLite analytics pricing matches `estimateUsage` and budget enforcement.
 */
export function bunnyDefaultEgressSql(regionColumn: string): string {
  const byRate = new Map<number, string[]>();
  for (const [code, zone] of Object.entries(bunnyRegionZoneMap)) {
    const rate = bunnyRegionalEgress.microdollarsPerGb[zone];
    if (rate === bunnyDefaultUnknownRegionEgressGb) continue;
    let codes = byRate.get(rate);
    if (!codes) {
      codes = [];
      byRate.set(rate, codes);
    }
    codes.push(`'${code}'`);
  }
  const branches = [...byRate.entries()]
    .map(([rate, codes]) => `WHEN upper(trim(${regionColumn})) IN (${codes.join(", ")}) THEN ${rate}`)
    .join(" ");
  return `(CASE ${branches} ELSE ${bunnyDefaultUnknownRegionEgressGb} END)`;
}

export interface BuiltinRateCard {
  readonly id: "bunny-default";
  readonly name: "Bunny default";
  readonly kind: "default";
  readonly effectiveFrom: 0;
  readonly cpuCoreHour: number;
  readonly ramBlockHour: number;
  /** Published EU/NA egress tier ($0.01/GB); built-in pricing applies `regionalEgress` per pod region. */
  readonly egressGb: number;
  readonly regionalEgress: typeof bunnyRegionalEgress.microdollarsPerGb;
  readonly unknownRegionEgressGb: number;
  readonly source: string;
  /** Date these published Bunny USD rates were verified against Bunny's pricing page. */
  readonly updatedAt: string;
}

/**
 * Built-in Bunny Magic Containers published USD rates, active from install
 * whenever no custom rate card covers a usage bucket.
 *
 * Verified against Bunny's pricing page on 2026-12-14:
 * - CPU: $0.02 / core-hour (20,000 microdollars)
 * - Memory: $0.005 / GB-hour ÷ 16 blocks = $0.0003125, rounded up to $0.000313 / 64 MB block-hour (313 microdollars)
 * - Egress: regional tiers ($0.01 EU/NA, $0.03 Asia/Oceania, $0.045 South America, $0.06 Middle East/Africa & unknown)
 */
export const bunnyDefaultRateCard: BuiltinRateCard = {
  id: "bunny-default",
  name: "Bunny default",
  kind: "default",
  effectiveFrom: 0,
  cpuCoreHour: 20_000,
  ramBlockHour: 313,
  egressGb: bunnyRegionalEgress.microdollarsPerGb["Europe and North America"],
  regionalEgress: bunnyRegionalEgress.microdollarsPerGb,
  unknownRegionEgressGb: bunnyDefaultUnknownRegionEgressGb,
  source: bunnyRegionalEgress.source,
  updatedAt: bunnyRegionalEgress.checked,
};

/** Published Bunny Magic Containers persistent volume rate and throughput reference. */
export const bunnyPersistentVolumeRate = {
  usdPerGbMonth: 0.1,
  microdollarsPerGbMonth: 100_000,
  throughputMBps: 10,
  maxVolumesPerApp: 2,
  maxVolumeSizeGb: 100,
  source: bunnyRegionalEgress.source,
  checked: bunnyRegionalEgress.checked,
} as const;
