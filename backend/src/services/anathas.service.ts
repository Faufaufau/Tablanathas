import { config } from "../config.js";

export class AnathasApiError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number = 502,
  ) {
    super(message);
    this.name = "AnathasApiError";
  }
}

export type AnathasApiResponse = {
  payload: unknown;
  /** Texte exact reçu du serveur ; utile pour conserver les grands nombres sans perte. */
  rawBody: string;
};

/**
 * Client serveur-à-serveur pour Anathas.
 * La clé est lue uniquement depuis le .env du backend et n'est jamais retournée au frontend.
 */
async function requestAnathasResponse(path: string): Promise<AnathasApiResponse> {
  if (!config.anathasApiKey) {
    throw new AnathasApiError(
      "L’API Anathas n’est pas configurée. Ajoute ANATHAS_API_KEY au fichier .env du backend puis redémarre-le.",
      503,
    );
  }

  const url = `${config.anathasApiBaseUrl}${path}`;
  let response: Response;
  try {
    response = await fetch(url, {
      method: "GET",
      headers: {
        Accept: "application/json",
        "X-API-Key": config.anathasApiKey,
      },
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    if (error instanceof Error && error.name === "TimeoutError") {
      console.warn("[Anathas API] Délai d'attente dépassé pour une requête de données.");
      throw new AnathasApiError("L’API Anathas n’a pas répondu dans le délai imparti.", 504);
    }
    const diagnostic = error instanceof Error
      ? `${error.name}: ${error.message.slice(0, 240)}`
      : "Erreur réseau inconnue";
    // Aucun en-tête ni secret n'est journalisé ; ce diagnostic aide à distinguer
    // une limite d'exécution Cloudflare d'une panne réseau réelle.
    console.error(`[Anathas API] Échec réseau : ${diagnostic}`);
    throw new AnathasApiError("Impossible de joindre l’API Anathas depuis le backend.", 502);
  }

  if (!response.ok) {
    // Ne pas renvoyer le corps d'erreur de l'API : il pourrait contenir des détails internes.
    if (response.status === 401 || response.status === 403) {
      throw new AnathasApiError(
        `Anathas a refusé la requête (HTTP ${response.status}). Vérifie ANATHAS_API_KEY.`,
        502,
      );
    }
    if (response.status === 429) {
      throw new AnathasApiError("Anathas limite temporairement les requêtes (HTTP 429). Réessaie plus tard.", 503);
    }
    throw new AnathasApiError(`L’API Anathas a répondu avec le statut HTTP ${response.status}.`, 502);
  }

  const rawBody = await response.text();
  try {
    return { payload: JSON.parse(rawBody) as unknown, rawBody };
  } catch {
    throw new AnathasApiError("L’API Anathas n’a pas renvoyé un document JSON valide.", 502);
  }
}

export async function getCurrentCountriesResponse(): Promise<AnathasApiResponse> {
  return requestAnathasResponse("/games/current/countries");
}

export async function getCountryDetailsResponse(countryId: string): Promise<AnathasApiResponse> {
  // Les identifiants sont validés dans la route avant cet appel.
  return requestAnathasResponse(`/games/current/countries/${encodeURIComponent(countryId)}`);
}

export async function getCurrentCountries(): Promise<unknown> {
  return (await getCurrentCountriesResponse()).payload;
}

export async function getCountryDetails(countryId: string): Promise<unknown> {
  return (await getCountryDetailsResponse(countryId)).payload;
}

/** Extrait les enregistrements de pays. Le format confirmé est { data: [...] }. */
export function extractCountryRecords(payload: unknown): Record<string, unknown>[] {
  const preferredKeys = ["countries", "players", "nations", "data", "results", "items", "ranking", "rankings", "records", "entries", "list", "classement", "pays"];

  function visit(value: unknown, depth: number): Record<string, unknown>[] | null {
    if (depth > 5 || value === null || value === undefined) return null;
    if (Array.isArray(value)) {
      const records = value.filter((item): item is Record<string, unknown> =>
        typeof item === "object" && item !== null && !Array.isArray(item),
      );
      return records.length > 0 ? records : null;
    }
    if (typeof value !== "object") return null;

    const obj = value as Record<string, unknown>;
    for (const key of preferredKeys) {
      if (key in obj) {
        const found = visit(obj[key], depth + 1);
        if (found) return found;
      }
    }
    for (const child of Object.values(obj)) {
      if (Array.isArray(child)) {
        const found = visit(child, depth + 1);
        if (found) return found;
      }
    }

    // Certains endpoints renvoient un objet indexé par ID plutôt qu'un tableau.
    const entries = Object.entries(obj);
    if (entries.length > 0 && entries.every(([key, child]) =>
      /^\d+$/.test(key) && typeof child === "object" && child !== null && !Array.isArray(child),
    )) {
      return entries.map(([key, child]) => {
        const record = child as Record<string, unknown>;
        return extractCountryId(record) ? record : { id: key, ...record };
      });
    }
    return null;
  }

  return visit(payload, 0) ?? [];
}

export function unwrapApiData(payload: unknown): unknown {
  if (isRecord(payload) && Object.prototype.hasOwnProperty.call(payload, "data")) {
    return payload.data;
  }
  return payload;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function extractCountryId(record: Record<string, unknown>): string | null {
  const keys = ["id", "country_id", "countryId", "player_id", "playerId", "nation_id", "nationId", "external_player_id", "ID"];
  for (const key of keys) {
    const value = record[key];
    if ((typeof value === "string" && /^\d+$/.test(value) && BigInt(value) > 0n)
      || (typeof value === "number" && Number.isSafeInteger(value) && value > 0)) {
      return String(value);
    }
  }
  for (const key of ["country", "player", "nation", "pays"]) {
    const nested = record[key];
    if (nested && typeof nested === "object" && !Array.isArray(nested)) {
      const id = extractCountryId(nested as Record<string, unknown>);
      if (id) return id;
    }
  }
  return null;
}

function scalarString(value: unknown): string | null {
  if (typeof value === "string" && value.trim() !== "") return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return null;
}

function numericString(value: unknown): string | null {
  const result = scalarString(value);
  if (result === null || !/^-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(result)) return null;
  return result;
}

function territoryNumericString(value: unknown): string | null {
  const result = scalarString(value);
  if (result === null) return null;
  let normalized = result
    .replace(/km(?:²|2)/gi, '')
    .replace(/[\s\u00a0\u202f'’`]/g, '')
    .replace(/[^0-9.,+-]/g, '');
  if (!normalized || !/^[+-]?(?:\d+|\d[\d.,]*\d|[.,]\d+)$/.test(normalized)) return null;

  const comma = normalized.lastIndexOf(',');
  const dot = normalized.lastIndexOf('.');
  if (comma >= 0 && dot >= 0) {
    if (comma > dot) normalized = normalized.replace(/\./g, '').replace(',', '.');
    else normalized = normalized.replace(/,/g, '');
  } else if (comma >= 0) {
    if (/^\d{1,3}(?:,\d{3})+$/.test(normalized)) normalized = normalized.replace(/,/g, '');
    else normalized = normalized.replace(',', '.');
  } else if (dot >= 0 && /^\d{1,3}(?:\.\d{3})+$/.test(normalized)) {
    normalized = normalized.replace(/\./g, '');
  }

  const parsed = Number(normalized);
  return Number.isFinite(parsed) && parsed >= 0 ? String(parsed) : null;
}

/**
 * Helpers lexicaux pour extraire une valeur JSON sans passer les grands nombres par Number.
 * La recherche est limitée aux propriétés directes d'un objet afin de ne pas confondre
 * le score du pays avec wonder.score.
 */
function objectEnd(text: string, openIndex: number): number | null {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = openIndex; i < text.length; i += 1) {
    const char = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
    } else if (char === '"') inString = true;
    else if (char === "{") depth += 1;
    else if (char === "}") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return null;
}

function objectDepthAt(text: string, stopIndex: number): number | null {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < stopIndex; i += 1) {
    const char = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
    } else if (char === '"') inString = true;
    else if (char === "{") depth += 1;
    else if (char === "}") depth -= 1;
  }
  return inString ? null : depth;
}

function extractRootObject(rawBody: string | null): string | null {
  if (!rawBody) return null;
  const openIndex = rawBody.indexOf("{");
  if (openIndex < 0) return null;
  const closeIndex = objectEnd(rawBody, openIndex);
  return closeIndex === null ? null : rawBody.slice(openIndex, closeIndex + 1);
}

function extractDirectObject(rawBody: string | null, key: string): string | null {
  if (!rawBody) return null;
  const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const matcher = new RegExp(`"${escapedKey}"\\s*:\\s*\\{`, "g");
  let match: RegExpExecArray | null;
  while ((match = matcher.exec(rawBody)) !== null) {
    // depth 1 signifie propriété directe de l'objet représenté par rawBody.
    if (objectDepthAt(rawBody, match.index) !== 1) continue;
    const openIndex = match.index + match[0].lastIndexOf("{");
    const closeIndex = objectEnd(rawBody, openIndex);
    if (closeIndex !== null) return rawBody.slice(openIndex, closeIndex + 1);
  }
  return null;
}

function extractDirectNumericProperty(rawObject: string | null, key: string): string | null {
  if (!rawObject) return null;
  const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const numericPattern = "-?(?:\\d+\\.?\\d*|\\.\\d+)(?:[eE][+-]?\\d+)?";
  const matcher = new RegExp(`"${escapedKey}"\\s*:\\s*(?:"(${numericPattern})"|(${numericPattern}))`, "g");
  let match: RegExpExecArray | null;
  while ((match = matcher.exec(rawObject)) !== null) {
    if (objectDepthAt(rawObject, match.index) !== 1) continue;
    return match[1] ?? match[2] ?? null;
  }
  return null;
}

function extractRawCountryObject(rawBody: string | null, payload: unknown): string | null {
  if (!rawBody) return null;
  if (isRecord(payload) && Object.prototype.hasOwnProperty.call(payload, "data")) {
    return extractDirectObject(rawBody, "data");
  }
  return extractRootObject(rawBody);
}

function recordOrNull(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null;
}

function preferOwn(primary: Record<string, unknown>, secondary: Record<string, unknown>, key: string): unknown {
  if (Object.prototype.hasOwnProperty.call(primary, key)) return primary[key];
  return secondary[key];
}

export type NormalizedAnathasCountry = {
  countryId: string;
  countryName: string;
  rulerName: string | null;
  particule: string | null;
  rank: string | null;
  score: string | null;
  registeredTimestamp: string | null;
  seniorityCycles: string | null;
  population: string | null;
  happiness: string | null;
  landSize: string | null;
  habitableRegions: string | null;
  pollution: string | null;
  carbonCredits: string | null;
  agricultureTech: string | null;
  techIndustrial: string | null;
  techCommercial: string | null;
  researchPoints: string | null;
  educationPrimaryRatio: string | null;
  educationSecondaryRatio: string | null;
  educationHigherRatio: string | null;
  educationPrimaryPct: string | null;
  educationSecondaryPct: string | null;
  educationHigherPct: string | null;
  allianceId: string | null;
  allianceName: string | null;
  allianceStatus: string | null;
  allianceGameId: string | null;
  wonderType: string | null;
  wonderScore: string | null;
  gmsMultiplier: string;
  scienceWonderMultiplier: string;
  gmhMultiplier: string;
  economicWonderMultiplier: string;
  researchFundingMultiplier: string;
  militaryStatus: string | null;
  militaryVictories: string | null;
  militaryDefeats: string | null;
  isOnVacation: boolean | null;
  vacationUntil: string | null;
  description: string | null;
  rawRankingJson: string;
  rawDetailsJson: string | null;
};

function percentageFromRatio(value: unknown): string | null {
  const numeric = numericString(value);
  if (numeric === null) return null;
  const number = Number(numeric);
  if (!Number.isFinite(number)) return null;
  // Le JSON fourni exprime toujours ces champs comme ratios : 1 = 100 %, 0.4 = 40 %.
  return String(number * 100);
}

/** Décode les bonus confirmés pour les merveilles ; les autres restent neutres. */
export function wonderMultipliers(type: string | null): {
  gmsMultiplier: string;
  scienceWonderMultiplier: string;
  gmhMultiplier: string;
  economicWonderMultiplier: string;
  researchFundingMultiplier: string;
} {
  const normalized = (type ?? "").trim().toLowerCase();
  const match = normalized.match(/^([xcehgd])([+*#])?$/);
  const category = match?.[1] ?? "";
  const suffix = match?.[2] ?? "";
  const ultimate = suffix === "#";
  const great = suffix === "*" || ultimate;
  const standard = suffix === "+" || great;
  return {
    gmsMultiplier: category === "x" && great ? "0.6" : "1",
    scienceWonderMultiplier: category === "x" && standard ? "1.15" : "1",
    gmhMultiplier: category === "h" && great ? "1.5" : "1",
    economicWonderMultiplier: category === "e" && standard ? "1.3" : "1",
    researchFundingMultiplier: "1",
  };
}

/**
 * Mapping confirmé par l’utilisateur ; tech_military est un alias provisoire pour agriculture_tech.
 */
export function normalizeAnathasCountry(
  rankingRecord: Record<string, unknown>,
  detailPayload: unknown,
  rawDetailsJson: string | null,
): NormalizedAnathasCountry | null {
  const unwrappedDetail = rawDetailsJson === null ? null : recordOrNull(unwrapApiData(detailPayload));
  // Une réponse HTTP 200 qui ne contient pas un objet pays n'est pas une fiche complète.
  if (rawDetailsJson !== null && unwrappedDetail === null) return null;
  const ranking = rankingRecord;
  const details = unwrappedDetail ?? {};
  const hasDetails = rawDetailsJson !== null && unwrappedDetail !== null;
  const id = extractCountryId(ranking) ?? extractCountryId(details);
  if (!id) return null;

  const pick = (key: string) => preferOwn(details, ranking, key);
  const education = recordOrNull(details.education) ?? {};
  const alliance = recordOrNull(details.alliance);
  const wonder = recordOrNull(details.wonder);
  const rawCountryObject = hasDetails ? extractRawCountryObject(rawDetailsJson, detailPayload) : null;
  const rawWonderObject = rawCountryObject ? extractDirectObject(rawCountryObject, "wonder") : null;
  const military = recordOrNull(details.military);

  let allianceId: string | null;
  if (hasDetails && Object.prototype.hasOwnProperty.call(details, "alliance")) {
    allianceId = alliance ? scalarString(alliance.id) : null;
  } else {
    allianceId = scalarString(preferOwn(details, ranking, "alliance_id"));
  }

  // Sans jeton numérique exact dans la réponse brute, on laisse le score nul plutôt que
  // d'enregistrer une valeur qui aurait pu être arrondie par JSON.parse / Number.
  const score = hasDetails ? extractDirectNumericProperty(rawCountryObject, "score") : null;
  const wonderScore = hasDetails
    ? extractDirectNumericProperty(rawWonderObject, "score") ?? (typeof wonder?.score === "string" ? numericString(wonder.score) : null)
    : null;
  const vacationUntil = details.vacation_until;
  const isOnVacation = typeof details.is_on_vacation === "boolean" ? details.is_on_vacation : null;
  const countryName = scalarString(pick("name")) ?? `Pays ${id}`;

  return {
    countryId: id,
    countryName,
    rulerName: scalarString(pick("ruler_name")),
    particule: scalarString(pick("particule")),
    rank: numericString(pick("rank")),
    score,
    registeredTimestamp: hasDetails ? numericString(details.registered_timestamp) : null,
    seniorityCycles: hasDetails ? numericString(details.seniority_cycles) : null,
    population: numericString(pick("population")),
    happiness: hasDetails ? numericString(details.happiness) : null,
    landSize: territoryNumericString(pick("land_size")),
    habitableRegions: hasDetails ? numericString(details.habitable_regions) : null,
    pollution: hasDetails ? numericString(details.pollution) : null,
    carbonCredits: hasDetails ? numericString(details.carbon_credits) : null,
    agricultureTech: hasDetails ? numericString(details.tech_military) : null,
    techIndustrial: hasDetails ? numericString(details.tech_industrial) : null,
    techCommercial: hasDetails ? numericString(details.tech_commercial) : null,
    researchPoints: hasDetails ? numericString(details.research_points) : null,
    educationPrimaryRatio: hasDetails ? numericString(education.primary) : null,
    educationSecondaryRatio: hasDetails ? numericString(education.secondary) : null,
    educationHigherRatio: hasDetails ? numericString(education.higher) : null,
    educationPrimaryPct: hasDetails ? percentageFromRatio(education.primary) : null,
    educationSecondaryPct: hasDetails ? percentageFromRatio(education.secondary) : null,
    educationHigherPct: hasDetails ? percentageFromRatio(education.higher) : null,
    allianceId,
    allianceName: hasDetails ? scalarString(alliance?.name) : null,
    allianceStatus: hasDetails ? scalarString(alliance?.status) : null,
    allianceGameId: hasDetails ? numericString(alliance?.game_id) : null,
    wonderType: hasDetails ? scalarString(wonder?.type) : null,
    wonderScore,
    ...wonderMultipliers(hasDetails ? scalarString(wonder?.type) : null),
    militaryStatus: hasDetails ? scalarString(military?.status) : null,
    militaryVictories: hasDetails ? numericString(military?.victories) : null,
    militaryDefeats: hasDetails ? numericString(military?.defeats) : null,
    isOnVacation,
    vacationUntil: scalarString(vacationUntil),
    description: hasDetails ? (typeof details.description === "string" ? details.description : null) : null,
    rawRankingJson: JSON.stringify(ranking),
    rawDetailsJson: hasDetails ? rawDetailsJson : null,
  };
}


export type LatestAnathasStats = {
  turn: number;
  timestamp: number | null;
  stats: Record<string, string | number | null>;
};

const GLOBAL_GEM_STAT_KEYS = [
  "sum_mmerv_jade",
  "sum_mmerv_emer",
  "sum_mmerv_onyx",
  "sum_mmerv_gold",
  "sum_mmerv_silv",
  "sum_mmerv_ruby",
  "sum_mmerv_saph",
  "sum_mmerv_topa",
] as const;

type GlobalGemStatKey = (typeof GLOBAL_GEM_STAT_KEYS)[number];
type GlobalStatsRecord = {
  record: Record<string, unknown>;
  turn: number;
  stats: Record<string, unknown>;
};

function parseFiniteNumber(value: unknown): number | null {
  if (value === null || value === undefined || (typeof value === "string" && value.trim() === "")) {
    return null;
  }
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function directGlobalGemStats(value: Record<string, unknown>): Record<string, unknown> | null {
  const normalized = new Map<string, unknown>();
  for (const [key, item] of Object.entries(value)) normalized.set(key.toLowerCase(), item);

  const stats: Record<string, unknown> = {};
  let found = false;
  for (const key of GLOBAL_GEM_STAT_KEYS) {
    const item = normalized.get(key.toLowerCase());
    if (parseFiniteNumber(item) !== null) {
      stats[key] = item;
      found = true;
    }
  }
  return found ? stats : null;
}

function parseJsonContainer(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return value;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return value;
  }
}

function readTurn(record: Record<string, unknown>): number | null {
  const value = record.turn ?? record.game_turn ?? record.gameTurn ?? record.turnNumber
    ?? record.turn_id ?? record.cycle ?? record.cycleNumber ?? record.tour ?? record.id;
  const parsed = parseFiniteNumber(value);
  return parsed !== null && parsed >= 0 ? Math.trunc(parsed) : null;
}

/** Décrit uniquement l'arborescence JSON, jamais les valeurs, pour diagnostiquer l'API. */
function describeGlobalStatsShape(payload: unknown): string {
  const parts: string[] = [];
  const visited = new Set<object>();

  function visit(rawValue: unknown, path: string, depth: number): void {
    if (depth > 4 || parts.length >= 8) return;
    const value = parseJsonContainer(rawValue);
    if (Array.isArray(value)) {
      parts.push(`${path}=array(${value.length})`);
      if (value.length > 0) visit(value[0], `${path}[0]`, depth + 1);
      return;
    }
    if (!isRecord(value) || visited.has(value)) {
      if (value === null) parts.push(`${path}=null`);
      else if (!isRecord(value)) parts.push(`${path}=${typeof value}`);
      return;
    }
    visited.add(value);
    const keys = Object.keys(value).filter((key) => key !== "_links" && key !== "links");
    const gemKeys = keys.filter((key) => key.toLowerCase().startsWith("sum_mmerv_"));
    parts.push(`${path}=object{${keys.slice(0, 14).join(",")}${keys.length > 14 ? ",…" : ""}}`);
    if (gemKeys.length) parts.push(`${path} gemKeys={${gemKeys.join(",")}}`);

    const preferred = ["data", "stats", "statistics", "results", "items", "values", "attributes"];
    for (const key of preferred) {
      if (Object.prototype.hasOwnProperty.call(value, key)) {
        visit(value[key], `${path}.${key}`, depth + 1);
        if (parts.length >= 8) return;
      }
    }
  }

  visit(payload, "root", 0);
  return parts.join("; ") || "structure vide";
}

/**
 * Associe les compteurs de gemmes au tour le plus proche dans l'arbre JSON.
 * L'API peut répondre sous la forme { data: { turn, timestamp, stats: {...} } },
 * { data: [...] } ou avec des conteneurs supplémentaires entre le tour et stats.
 */
function collectGlobalStatsRecords(payload: unknown): GlobalStatsRecord[] {
  const found: GlobalStatsRecord[] = [];
  const visited = new Set<object>();

  function visit(rawValue: unknown, ancestors: Record<string, unknown>[], depth: number): void {
    if (depth > 10 || rawValue === null || rawValue === undefined) return;
    const value = parseJsonContainer(rawValue);

    if (Array.isArray(value)) {
      for (const child of value) visit(child, ancestors, depth + 1);
      return;
    }
    if (!isRecord(value) || visited.has(value)) return;
    visited.add(value);

    const stats = directGlobalGemStats(value);
    if (stats) {
      const contexts = [...ancestors, value];
      let turn: number | null = null;
      let turnRecord: Record<string, unknown> | null = null;

      // Recherche du tour du nœud courant vers ses parents, pour gérer les
      // réponses où les compteurs et les métadonnées sont séparés.
      for (let index = contexts.length - 1; index >= 0; index -= 1) {
        const parsedTurn = readTurn(contexts[index]);
        if (parsedTurn !== null) {
          turn = parsedTurn;
          turnRecord = contexts[index];
          break;
        }
      }

      if (turn !== null && turnRecord) {
        const metadataRecord = [...contexts].reverse().find((item) =>
          item.timestamp !== undefined && item.timestamp !== null,
        ) ?? turnRecord;
        found.push({ record: metadataRecord, turn, stats });
      }
    }

    const nextAncestors = [...ancestors, value];
    for (const [key, child] of Object.entries(value)) {
      if (key === "_links" || key === "links") continue;
      if (child !== null && typeof child === "object") {
        visit(child, nextAncestors, depth + 1);
      } else if (typeof child === "string" && (child.trim().startsWith("{") || child.trim().startsWith("["))) {
        visit(child, nextAncestors, depth + 1);
      }
    }
  }

  visit(payload, [], 0);
  return found;
}

type GlobalStatsIndexRecord = {
  record: Record<string, unknown>;
  turn: number;
};

/**
 * L'endpoint /games/current/stats est un index, pas toujours un endpoint de détail.
 * Dans cette forme, data contient une liste de { turn, timestamp } ; les compteurs
 * sont fournis par /games/current/stats/{turn}.
 */
function collectGlobalStatsIndexRecords(payload: unknown): GlobalStatsIndexRecord[] {
  const found: GlobalStatsIndexRecord[] = [];
  const visited = new Set<object>();

  function explicitTurn(record: Record<string, unknown>): number | null {
    const value = record.turn ?? record.game_turn ?? record.gameTurn ?? record.turnNumber
      ?? record.turn_id ?? record.cycle ?? record.cycleNumber ?? record.tour;
    const parsed = parseFiniteNumber(value);
    return parsed !== null && parsed >= 0 ? Math.trunc(parsed) : null;
  }

  function visit(rawValue: unknown, depth: number): void {
    if (depth > 8 || rawValue === null || rawValue === undefined) return;
    const value = parseJsonContainer(rawValue);

    if (Array.isArray(value)) {
      for (const child of value) visit(child, depth + 1);
      return;
    }
    if (!isRecord(value) || visited.has(value)) return;
    visited.add(value);

    const turn = explicitTurn(value);
    if (turn !== null) {
      found.push({ record: value, turn });
      return;
    }

    for (const key of ["data", "results", "items", "records", "entries", "collection"]) {
      if (Object.prototype.hasOwnProperty.call(value, key)) visit(value[key], depth + 1);
    }
  }

  visit(payload, 0);
  return found;
}

export type IndexedAnathasStatsTurn = {
  turn: number;
  timestamp: number | null;
  /** Présent lorsque l'index contient déjà les compteurs détaillés. */
  stats?: LatestAnathasStats;
};

function normalizeGlobalStatsRecord(
  record: GlobalStatsRecord,
  fallbackTimestamp?: unknown,
): LatestAnathasStats {
  const normalized: Record<GlobalGemStatKey, string | number | null> = {} as Record<GlobalGemStatKey, string | number | null>;
  for (const key of GLOBAL_GEM_STAT_KEYS) {
    const value = record.stats[key];
    normalized[key] = parseFiniteNumber(value) !== null && (typeof value === "string" || typeof value === "number")
      ? value
      : null;
  }
  const rawTimestamp = record.record.timestamp ?? fallbackTimestamp;
  const parsedTimestamp = parseFiniteNumber(rawTimestamp);
  return {
    turn: record.turn,
    timestamp: parsedTimestamp === null ? null : Math.trunc(parsedTimestamp),
    stats: normalized,
  };
}

/**
 * Retourne tous les tours publiés par l'index des statistiques Anathas.
 * L'index est généralement une collection de résumés { turn, timestamp } ;
 * certaines versions peuvent toutefois y inclure directement les compteurs.
 */
export async function getAvailableAnathasStatsTurns(): Promise<IndexedAnathasStatsTurn[]> {
  const response = await requestAnathasResponse("/games/current/stats");
  const payload = response.payload;
  const byTurn = new Map<number, IndexedAnathasStatsTurn>();

  // On conserve tous les tours de l'index même si certains objets ont déjà
  // les compteurs et d'autres ne contiennent que { turn, timestamp }.
  for (const entry of collectGlobalStatsIndexRecords(payload)) {
    const parsedTimestamp = parseFiniteNumber(entry.record.timestamp);
    byTurn.set(entry.turn, {
      turn: entry.turn,
      timestamp: parsedTimestamp === null ? null : Math.trunc(parsedTimestamp),
    });
  }

  for (const record of collectGlobalStatsRecords(payload)) {
    const stats = normalizeGlobalStatsRecord(record);
    const hasEveryGemCounter = GLOBAL_GEM_STAT_KEYS.every((key) => stats.stats[key] !== null);
    const existing = byTurn.get(record.turn);
    byTurn.set(record.turn, {
      turn: record.turn,
      timestamp: stats.timestamp ?? existing?.timestamp ?? null,
      ...(hasEveryGemCounter ? { stats } : {}),
    });
  }

  if (byTurn.size === 0) {
    throw new AnathasApiError(
      `L'index des statistiques globales Anathas ne contient aucun tour exploitable. Structure observée (clés uniquement) : ${describeGlobalStatsShape(payload)}.`,
      502,
    );
  }
  return [...byTurn.values()].sort((a, b) => a.turn - b.turn);
}

/** Charge les compteurs détaillés d'un tour précis, sans jamais substituer un autre tour. */
export async function getAnathasGlobalStatsForTurn(
  turn: number,
  fallbackTimestamp?: number | null,
): Promise<LatestAnathasStats> {
  if (!Number.isInteger(turn) || turn < 0) {
    throw new AnathasApiError(`Numéro de tour Anathas invalide : ${turn}.`, 400);
  }
  const detailResponse = await requestAnathasResponse(
    `/games/current/stats/${encodeURIComponent(String(turn))}`,
  );
  const detailRecords = collectGlobalStatsRecords(detailResponse.payload);
  const detailMatch = detailRecords.find((record) => record.turn === turn);
  if (!detailMatch) {
    const availableTurns = detailRecords.map((record) => record.turn).join(", ") || "aucun";
    throw new AnathasApiError(
      `Anathas a fourni le détail demandé pour le tour ${turn}, mais les compteurs de ce même tour sont introuvables (tours détaillés détectés : ${availableTurns}). Structure du détail (clés uniquement) : ${describeGlobalStatsShape(detailResponse.payload)}.`,
      502,
    );
  }
  const normalized = normalizeGlobalStatsRecord(detailMatch, fallbackTimestamp);
  const missingCounters = GLOBAL_GEM_STAT_KEYS.filter((key) => normalized.stats[key] === null);
  if (missingCounters.length > 0) {
    throw new AnathasApiError(
      `Le détail Anathas du tour ${turn} ne contient pas tous les compteurs de pierres attendus : ${missingCounters.join(", ")}.`,
      502,
    );
  }
  return normalized;
}

/** Statistiques globales du cycle le plus récent (les huit compteurs sont conservés sans arrondi). */
export async function getLatestAnathasStats(): Promise<LatestAnathasStats> {
  const turns = await getAvailableAnathasStatsTurns();
  const latest = turns.at(-1);
  if (!latest) {
    throw new AnathasApiError("L'index des statistiques globales Anathas ne contient aucun tour.", 502);
  }
  return latest.stats ?? getAnathasGlobalStatsForTurn(latest.turn, latest.timestamp);
}
