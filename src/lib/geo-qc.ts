// Géographie du Québec pour la découverte : municipalités voisines d'une ville ciblée, et rattachement
// d'une localité Google (secteur fusionné, village voisin) à la ville ciblée.
// Données : src/data/qc-places.json — Répertoire des municipalités du Québec (MAMH, Données Québec : nom,
// code, population) joint aux coordonnées GeoNames (CC-BY 4.0) par le code municipal officiel.
//   m : [code, nom, lat, lng, population]  (municipalités)
//   p : [nom, lat, lng, code de la municipalité]  (secteurs, villages, anciennes municipalités fusionnées)
import data from "@/data/qc-places.json";

type Mun = { code: string; name: string; lat: number; lng: number; pop: number };
type Place = { name: string; lat: number; lng: number; parent: string };

/** Minuscules sans accents ni tirets : « Saint-Nicéphore » = « saint nicephore ». */
export function foldPlace(name: string): string {
  return name
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[-'’.]/g, " ")
    .replace(/\bst\b/g, "saint")
    .replace(/\bste\b/g, "sainte")
    .replace(/\s+/g, " ")
    .trim();
}

let cache: { muns: Mun[]; byCode: Map<string, Mun>; munByName: Map<string, Mun>; placeByName: Map<string, Place[]> } | null = null;
function db() {
  if (cache) return cache;
  const raw = data as unknown as { m: [string, string, number, number, number][]; p: [string, number, number, string][] };
  const muns: Mun[] = raw.m.map(([code, name, lat, lng, pop]) => ({ code, name, lat, lng, pop }));
  const byCode = new Map(muns.map((m) => [m.code, m]));
  const munByName = new Map<string, Mun>();
  // Deux municipalités du même nom : la plus peuplée gagne pour la recherche par nom
  for (const m of [...muns].sort((a, b) => a.pop - b.pop)) munByName.set(foldPlace(m.name), m);
  const placeByName = new Map<string, Place[]>();
  for (const [name, lat, lng, parent] of raw.p) {
    const k = foldPlace(name);
    const list = placeByName.get(k) ?? [];
    list.push({ name, lat, lng, parent });
    placeByName.set(k, list);
  }
  cache = { muns, byCode, munByName, placeByName };
  return cache;
}

export function distanceKm(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const R = 6371;
  const dLat = ((b.lat - a.lat) * Math.PI) / 180;
  const dLng = ((b.lng - a.lng) * Math.PI) / 180;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos((a.lat * Math.PI) / 180) * Math.cos((b.lat * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/** Municipalité (officielle) portant ce nom, ou null. */
export function findMunicipality(name: string): Mun | null {
  return db().munByName.get(foldPlace(name)) ?? null;
}

/** Coordonnées d'une localité : municipalité, sinon secteur / village (près de `near` s'il y a plusieurs homonymes). */
export function locate(name: string, near?: { lat: number; lng: number }): { lat: number; lng: number; municipality: Mun | null } | null {
  const k = foldPlace(name);
  const mun = db().munByName.get(k);
  if (mun) return { lat: mun.lat, lng: mun.lng, municipality: mun };
  const places = db().placeByName.get(k);
  if (!places?.length) return null;
  const best = near ? [...places].sort((a, b) => distanceKm(a, near) - distanceKm(b, near))[0] : places[0];
  return { lat: best.lat, lng: best.lng, municipality: db().byCode.get(best.parent) ?? null };
}

export interface NeighbourOptions {
  radiusKm?: number;
  max?: number;
  minPop?: number;
  /** Villes déjà ciblées : jamais proposées comme voisines (elles ont leurs propres recherches) */
  exclude?: string[];
}

/**
 * Municipalités voisines d'une ville (les plus peuplées d'abord) : là où se trouvent les petites entreprises
 * que la recherche « métier + grande ville » ne montre pas (Saint-Lucien, Wickham… autour de Drummondville).
 */
export function neighbourMunicipalities(city: string, opts: NeighbourOptions = {}): { name: string; pop: number; km: number }[] {
  const { radiusKm = 25, max = 6, minPop = 1000, exclude = [] } = opts;
  const center = findMunicipality(city) ?? null;
  const at = center ?? locate(city);
  if (!at) return [];
  const excluded = new Set([foldPlace(city), ...exclude.map(foldPlace)]);
  return db()
    .muns.filter((m) => m.pop >= minPop && !excluded.has(foldPlace(m.name)) && m.code !== center?.code)
    .map((m) => ({ name: m.name, pop: m.pop, km: distanceKm(at, m) }))
    .filter((m) => m.km > 0.5 && m.km <= radiusKm)
    .sort((a, b) => b.pop - a.pop)
    .slice(0, max);
}

/** Population de la municipalité (0 si inconnue). */
export function municipalityPopulation(city: string): number {
  return findMunicipality(city)?.pop ?? 0;
}

/**
 * Ville ciblée à laquelle rattacher une localité Google :
 *  1) la localité EST une ville ciblée ;
 *  2) c'est un secteur d'une ville ciblée (Saint-Nicéphore → Drummondville, Chicoutimi → Saguenay) ;
 *  3) sinon la ville ciblée la plus proche à moins de `maxKm` ;
 *  4) localité connue mais loin de toute ville ciblée : null (elle reste sous sa propre ville) ;
 *     localité inconnue de la table : `fallback` (la ville cherchée).
 */
export function targetCityFor(locality: string | null | undefined, targetCities: string[], fallback: string | null = null, maxKm = 35): string | null {
  if (!locality) return fallback;
  const k = foldPlace(locality);
  const direct = targetCities.find((c) => foldPlace(c) === k);
  if (direct) return direct;
  const fb = fallback ? findMunicipality(fallback) : null;
  const loc = locate(locality, fb ?? undefined);
  if (!loc) return fallback;
  if (loc.municipality) {
    const parent = targetCities.find((c) => foldPlace(c) === foldPlace(loc.municipality!.name));
    if (parent) return parent;
  }
  let best: { city: string; km: number } | null = null;
  for (const c of targetCities) {
    const at = findMunicipality(c) ?? locate(c);
    if (!at) continue;
    const km = distanceKm(loc, at);
    if (km <= maxKm && (!best || km < best.km)) best = { city: c, km };
  }
  return best?.city ?? null;
}
