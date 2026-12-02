/**
 * Static location alias table (SPEC §8.4): cities (Bengaluru variants included), countries (ISO2) and regions.
 * Regions are the ones the location policy speaks in: India, Europe, UK, Middle East, SEA, North America, LATAM,
 * APAC, Africa, Oceania.
 */
export type Region =
  | "India"
  | "Europe"
  | "UK"
  | "Middle East"
  | "SEA"
  | "North America"
  | "LATAM"
  | "APAC"
  | "Africa"
  | "Oceania";

export const BENGALURU_ALIASES = [
  "bengaluru",
  "bangalore",
  "blr",
  "bengaluru urban",
  "whitefield",
  "electronic city",
  "electronics city",
  "outer ring road",
  "orr",
  "koramangala",
  "hsr layout",
  "indiranagar",
  "marathahalli",
  "bellandur",
  "manyata tech park",
  "manyata",
  "hebbal",
  "jp nagar",
  "sarjapur",
  "yelahanka",
  "mg road",
  "embassy golf links",
  "domlur",
  "devanahalli",
];

const INDIA_CITIES: Record<string, string> = {
  mumbai: "Mumbai",
  bombay: "Mumbai",
  "navi mumbai": "Mumbai",
  thane: "Mumbai",
  pune: "Pune",
  hyderabad: "Hyderabad",
  secunderabad: "Hyderabad",
  chennai: "Chennai",
  madras: "Chennai",
  delhi: "Delhi",
  "new delhi": "Delhi",
  ncr: "Delhi",
  "delhi ncr": "Delhi",
  gurgaon: "Gurugram",
  gurugram: "Gurugram",
  noida: "Noida",
  kolkata: "Kolkata",
  calcutta: "Kolkata",
  ahmedabad: "Ahmedabad",
  jaipur: "Jaipur",
  kochi: "Kochi",
  cochin: "Kochi",
  trivandrum: "Thiruvananthapuram",
  thiruvananthapuram: "Thiruvananthapuram",
  coimbatore: "Coimbatore",
  mysore: "Mysuru",
  mysuru: "Mysuru",
  mangalore: "Mangaluru",
  chandigarh: "Chandigarh",
  indore: "Indore",
  bhubaneswar: "Bhubaneswar",
};

/** Country name/code → ISO2. */
export const COUNTRIES: Record<string, string> = {
  india: "IN",
  in: "IN",
  ind: "IN",
  bharat: "IN",
  "united states": "US",
  usa: "US",
  us: "US",
  "u.s.": "US",
  "u.s.a.": "US",
  america: "US",
  "united states of america": "US",
  canada: "CA",
  ca: "CA",
  mexico: "MX",
  "united kingdom": "GB",
  uk: "GB",
  "u.k.": "GB",
  england: "GB",
  scotland: "GB",
  wales: "GB",
  "great britain": "GB",
  gb: "GB",
  britain: "GB",
  ireland: "IE",
  germany: "DE",
  deutschland: "DE",
  de: "DE",
  france: "FR",
  fr: "FR",
  spain: "ES",
  portugal: "PT",
  italy: "IT",
  netherlands: "NL",
  "the netherlands": "NL",
  holland: "NL",
  belgium: "BE",
  luxembourg: "LU",
  switzerland: "CH",
  austria: "AT",
  sweden: "SE",
  norway: "NO",
  denmark: "DK",
  finland: "FI",
  iceland: "IS",
  poland: "PL",
  "czech republic": "CZ",
  czechia: "CZ",
  slovakia: "SK",
  hungary: "HU",
  romania: "RO",
  bulgaria: "BG",
  greece: "GR",
  croatia: "HR",
  serbia: "RS",
  slovenia: "SI",
  estonia: "EE",
  latvia: "LV",
  lithuania: "LT",
  ukraine: "UA",
  cyprus: "CY",
  malta: "MT",
  turkey: "TR",
  türkiye: "TR",
  "united arab emirates": "AE",
  uae: "AE",
  dubai: "AE",
  "abu dhabi": "AE",
  "saudi arabia": "SA",
  ksa: "SA",
  qatar: "QA",
  bahrain: "BH",
  kuwait: "KW",
  oman: "OM",
  israel: "IL",
  egypt: "EG",
  jordan: "JO",
  singapore: "SG",
  malaysia: "MY",
  indonesia: "ID",
  thailand: "TH",
  vietnam: "VN",
  "viet nam": "VN",
  philippines: "PH",
  "hong kong": "HK",
  japan: "JP",
  "south korea": "KR",
  korea: "KR",
  china: "CN",
  taiwan: "TW",
  "sri lanka": "LK",
  bangladesh: "BD",
  pakistan: "PK",
  nepal: "NP",
  australia: "AU",
  "new zealand": "NZ",
  brazil: "BR",
  argentina: "AR",
  chile: "CL",
  colombia: "CO",
  peru: "PE",
  uruguay: "UY",
  "south africa": "ZA",
  nigeria: "NG",
  kenya: "KE",
  morocco: "MA",
};

export const COUNTRY_REGION: Record<string, Region> = {
  IN: "India",
  US: "North America",
  CA: "North America",
  MX: "LATAM",
  GB: "UK",
  IE: "Europe",
  DE: "Europe",
  FR: "Europe",
  ES: "Europe",
  PT: "Europe",
  IT: "Europe",
  NL: "Europe",
  BE: "Europe",
  LU: "Europe",
  CH: "Europe",
  AT: "Europe",
  SE: "Europe",
  NO: "Europe",
  DK: "Europe",
  FI: "Europe",
  IS: "Europe",
  PL: "Europe",
  CZ: "Europe",
  SK: "Europe",
  HU: "Europe",
  RO: "Europe",
  BG: "Europe",
  GR: "Europe",
  HR: "Europe",
  RS: "Europe",
  SI: "Europe",
  EE: "Europe",
  LV: "Europe",
  LT: "Europe",
  UA: "Europe",
  CY: "Europe",
  MT: "Europe",
  TR: "Europe",
  AE: "Middle East",
  SA: "Middle East",
  QA: "Middle East",
  BH: "Middle East",
  KW: "Middle East",
  OM: "Middle East",
  IL: "Middle East",
  EG: "Middle East",
  JO: "Middle East",
  SG: "SEA",
  MY: "SEA",
  ID: "SEA",
  TH: "SEA",
  VN: "SEA",
  PH: "SEA",
  HK: "APAC",
  JP: "APAC",
  KR: "APAC",
  CN: "APAC",
  TW: "APAC",
  LK: "APAC",
  BD: "APAC",
  PK: "APAC",
  NP: "APAC",
  AU: "Oceania",
  NZ: "Oceania",
  BR: "LATAM",
  AR: "LATAM",
  CL: "LATAM",
  CO: "LATAM",
  PE: "LATAM",
  UY: "LATAM",
  ZA: "Africa",
  NG: "Africa",
  KE: "Africa",
  MA: "Africa",
};

const MAJOR_CITIES: Record<string, [string, string]> = {
  london: ["London", "GB"],
  manchester: ["Manchester", "GB"],
  edinburgh: ["Edinburgh", "GB"],
  dublin: ["Dublin", "IE"],
  berlin: ["Berlin", "DE"],
  munich: ["Munich", "DE"],
  münchen: ["Munich", "DE"],
  hamburg: ["Hamburg", "DE"],
  frankfurt: ["Frankfurt", "DE"],
  cologne: ["Cologne", "DE"],
  stuttgart: ["Stuttgart", "DE"],
  paris: ["Paris", "FR"],
  lyon: ["Lyon", "FR"],
  madrid: ["Madrid", "ES"],
  barcelona: ["Barcelona", "ES"],
  lisbon: ["Lisbon", "PT"],
  porto: ["Porto", "PT"],
  milan: ["Milan", "IT"],
  rome: ["Rome", "IT"],
  amsterdam: ["Amsterdam", "NL"],
  rotterdam: ["Rotterdam", "NL"],
  brussels: ["Brussels", "BE"],
  zurich: ["Zurich", "CH"],
  zürich: ["Zurich", "CH"],
  geneva: ["Geneva", "CH"],
  vienna: ["Vienna", "AT"],
  stockholm: ["Stockholm", "SE"],
  oslo: ["Oslo", "NO"],
  copenhagen: ["Copenhagen", "DK"],
  helsinki: ["Helsinki", "FI"],
  warsaw: ["Warsaw", "PL"],
  krakow: ["Krakow", "PL"],
  prague: ["Prague", "CZ"],
  budapest: ["Budapest", "HU"],
  bucharest: ["Bucharest", "RO"],
  athens: ["Athens", "GR"],
  tallinn: ["Tallinn", "EE"],
  istanbul: ["Istanbul", "TR"],
  "new york": ["New York", "US"],
  "new york city": ["New York", "US"],
  nyc: ["New York", "US"],
  "san francisco": ["San Francisco", "US"],
  sf: ["San Francisco", "US"],
  seattle: ["Seattle", "US"],
  austin: ["Austin", "US"],
  boston: ["Boston", "US"],
  chicago: ["Chicago", "US"],
  "los angeles": ["Los Angeles", "US"],
  denver: ["Denver", "US"],
  miami: ["Miami", "US"],
  atlanta: ["Atlanta", "US"],
  "palo alto": ["Palo Alto", "US"],
  "mountain view": ["Mountain View", "US"],
  "san jose": ["San Jose", "US"],
  washington: ["Washington", "US"],
  toronto: ["Toronto", "CA"],
  vancouver: ["Vancouver", "CA"],
  montreal: ["Montreal", "CA"],
  dubai: ["Dubai", "AE"],
  "abu dhabi": ["Abu Dhabi", "AE"],
  riyadh: ["Riyadh", "SA"],
  doha: ["Doha", "QA"],
  "tel aviv": ["Tel Aviv", "IL"],
  singapore: ["Singapore", "SG"],
  "kuala lumpur": ["Kuala Lumpur", "MY"],
  jakarta: ["Jakarta", "ID"],
  bangkok: ["Bangkok", "TH"],
  "ho chi minh city": ["Ho Chi Minh City", "VN"],
  hanoi: ["Hanoi", "VN"],
  manila: ["Manila", "PH"],
  tokyo: ["Tokyo", "JP"],
  sydney: ["Sydney", "AU"],
  melbourne: ["Melbourne", "AU"],
  auckland: ["Auckland", "NZ"],
  "sao paulo": ["Sao Paulo", "BR"],
  "são paulo": ["Sao Paulo", "BR"],
  "buenos aires": ["Buenos Aires", "AR"],
  "mexico city": ["Mexico City", "MX"],
};

const US_STATES = new Set([
  "al",
  "ak",
  "az",
  "ar",
  "ca",
  "co",
  "ct",
  "de",
  "fl",
  "ga",
  "hi",
  "id",
  "il",
  "in",
  "ia",
  "ks",
  "ky",
  "la",
  "me",
  "md",
  "ma",
  "mi",
  "mn",
  "ms",
  "mo",
  "mt",
  "ne",
  "nv",
  "nh",
  "nj",
  "nm",
  "ny",
  "nc",
  "nd",
  "oh",
  "ok",
  "or",
  "pa",
  "ri",
  "sc",
  "sd",
  "tn",
  "tx",
  "ut",
  "vt",
  "va",
  "wa",
  "wv",
  "wi",
  "wy",
  "dc",
]);

export interface ParsedLocation {
  raw: string;
  city: string | null;
  country: string | null;
  region: Region | null;
  /** The location string itself says remote. */
  remote: boolean;
}

function clean(s: string) {
  return s
    .toLowerCase()
    .normalize("NFKC")
    .replace(/\(.*?\)/g, (m) => ` ${m.slice(1, -1)} `)
    .replace(/[^\p{L}\p{N}.\s,/-]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function isBengaluru(s: string): boolean {
  const c = ` ${clean(s).replace(/[,/-]/g, " ")} `;
  return BENGALURU_ALIASES.some((a) => c.includes(` ${a} `));
}

/** Parses one raw location string ("Bangalore, India", "Remote (EMEA)", "New York, NY", "Berlin / Remote"). */
export function parseLocation(raw: string): ParsedLocation {
  const c = clean(raw);
  const remote = /\b(remote|anywhere|worldwide|work from home|wfh|distributed|telecommute)\b/.test(c);
  if (isBengaluru(raw)) return { raw, city: "Bengaluru", country: "IN", region: "India", remote };
  const parts = c
    .split(/[,/|·-]+/)
    .map((p) => p.trim())
    .filter(Boolean);
  let city: string | null = null;
  let country: string | null = null;
  for (const p of parts) {
    if (!city && INDIA_CITIES[p]) {
      city = INDIA_CITIES[p]!;
      country = "IN";
    }
    if (!city && MAJOR_CITIES[p]) {
      city = MAJOR_CITIES[p]![0];
      country ??= MAJOR_CITIES[p]![1];
    }
    if (!country && COUNTRIES[p]) country = COUNTRIES[p]!;
    if (!country && /^[a-z]{2}$/.test(p) && US_STATES.has(p) && parts.length > 1) country = "US";
  }
  if (!country) {
    // Search for any known country or city name inside the string.
    for (const [name, code] of Object.entries(COUNTRIES)) {
      if (name.length > 2 && new RegExp(`\\b${name.replace(/\./g, "\\.")}\\b`).test(c)) {
        country = code;
        break;
      }
    }
  }
  if (!city) {
    for (const [name, [cityName, code]] of Object.entries(MAJOR_CITIES)) {
      if (name.length > 3 && new RegExp(`\\b${name}\\b`).test(c)) {
        city = cityName;
        country ??= code;
        break;
      }
    }
    for (const [name, cityName] of Object.entries(INDIA_CITIES)) {
      if (!city && name.length > 3 && new RegExp(`\\b${name}\\b`).test(c)) {
        city = cityName;
        country ??= "IN";
      }
    }
  }
  if (!city && (!country || country === "IN") && /\bkarnataka\b/.test(c)) {
    return { raw, city: "Bengaluru", country: "IN", region: "India", remote };
  }
  return { raw, city, country, region: country ? (COUNTRY_REGION[country] ?? null) : null, remote };
}
