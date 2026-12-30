/**
 * Which countries a job's location names, for a `countries` filter. Boards write places
 * many ways ("Austin, TX", "Remote - US", "Toronto, ON, CAN", "Home Based - Americas"), so
 * this reads country names, US states and Canadian provinces (by name, or by code after a
 * comma), and the larger cities. It answers only what it can read: a place it does not
 * recognise is unknown, never a guess.
 */
export type Country = "US" | "CA";

const US_STATES: Record<string, string> = {
  AL: "alabama", AK: "alaska", AZ: "arizona", AR: "arkansas", CA: "california", CO: "colorado", CT: "connecticut", DE: "delaware",
  DC: "district of columbia", FL: "florida", GA: "georgia", HI: "hawaii", ID: "idaho", IL: "illinois", IN: "indiana", IA: "iowa",
  KS: "kansas", KY: "kentucky", LA: "louisiana", ME: "maine", MD: "maryland", MA: "massachusetts", MI: "michigan", MN: "minnesota",
  MS: "mississippi", MO: "missouri", MT: "montana", NE: "nebraska", NV: "nevada", NH: "new hampshire", NJ: "new jersey", NM: "new mexico",
  NY: "new york", NC: "north carolina", ND: "north dakota", OH: "ohio", OK: "oklahoma", OR: "oregon", PA: "pennsylvania", RI: "rhode island",
  SC: "south carolina", SD: "south dakota", TN: "tennessee", TX: "texas", UT: "utah", VT: "vermont", VA: "virginia", WA: "washington",
  WV: "west virginia", WI: "wisconsin", WY: "wyoming", PR: "puerto rico",
};
const CA_PROVINCES: Record<string, string> = {
  AB: "alberta", BC: "british columbia", MB: "manitoba", NB: "new brunswick", NL: "newfoundland", NS: "nova scotia", ON: "ontario",
  PE: "prince edward island", QC: "quebec", SK: "saskatchewan", YT: "yukon", NT: "northwest territories", NU: "nunavut",
};
const US_CITIES = ["san francisco", "new york city", "nyc", "seattle", "boston", "austin", "chicago", "denver", "los angeles", "palo alto",
  "mountain view", "menlo park", "san jose", "san mateo", "sunnyvale", "redwood city", "oakland", "berkeley", "san diego", "portland",
  "atlanta", "miami", "dallas", "houston", "phoenix", "salt lake city", "minneapolis", "pittsburgh", "philadelphia", "baltimore",
  "arlington", "reston", "mclean", "herndon", "chantilly", "costa mesa", "irvine", "boulder", "raleigh", "charlotte", "nashville",
  "detroit", "columbus", "st. louis", "kansas city", "iowa city", "des moines", "cedar rapids", "madison", "ann arbor", "bay area", "silicon valley"];
const CA_CITIES = ["toronto", "vancouver", "montreal", "montréal", "ottawa", "calgary", "edmonton", "waterloo", "kitchener", "quebec city",
  "winnipeg", "halifax", "victoria", "mississauga"];

const word = (text: string, phrase: string) => new RegExp(`(?<![\\p{L}])${phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}])`, "iu").test(text);

/** Countries the location names, or an empty set when it names none that this reads. */
export function countriesIn(location: string): Set<Country> {
  const found = new Set<Country>();
  const text = location.normalize("NFC");
  // Country names and the common short forms, case-sensitive where a short form is a word.
  if (/\bunited states\b|\bu\.s\.a?\.?(?![a-z])|\bamerica\b(?!s)/i.test(text) || /(?<![A-Za-z])(US|USA)(?![A-Za-z])/.test(text)) found.add("US");
  if (/\bcanada\b/i.test(text) || /(?<![A-Za-z])(CAN)(?![A-Za-z])/.test(text)) found.add("CA");
  // "Americas" and "North America" take in both.
  if (/\b(the )?americas\b|\bnorth america\b/i.test(text)) { found.add("US"); found.add("CA"); }
  // A code after a comma or dash: "Austin, TX", "Toronto, ON". Uppercase only, so "or" is not Oregon.
  let caCode = false;
  for (const match of text.matchAll(/[,\-–(]\s*([A-Z]{2})(?![A-Za-z])/g)) {
    const code = match[1]!;
    // "CA" is both California and Canada's country code ("Toronto, ON, CA"): decided below.
    if (code === "CA") caCode = true;
    else if (code in US_STATES) found.add("US");
    else if (code in CA_PROVINCES) found.add("CA");
  }
  // "New York", "Washington" and "Georgia" are also a city, a city and a country: a state name
  // counts, and Georgia only alongside other US signs is not worth the risk, so it is left out.
  for (const name of Object.values(US_STATES)) if (name !== "georgia" && word(text, name)) found.add("US");
  // A province name alone is no proof for "CA": Ontario is also a city in California.
  const canadianBeforeNames = found.has("CA");
  for (const name of Object.values(CA_PROVINCES)) if (word(text, name)) found.add("CA");
  for (const city of US_CITIES) if (word(text, city)) found.add("US");
  let canadian = canadianBeforeNames;
  for (const city of CA_CITIES) if (word(text, city)) { found.add("CA"); canadian = true; }
  // Canada when everything else named is plainly Canadian; otherwise California, by far the usual case.
  if (caCode && !(canadian && !found.has("US"))) found.add("US");
  return found;
}
