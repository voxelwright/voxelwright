// Who the place is made from, as the credits key shows it (first.ts): one line for each source, with its licence and a
// link. The release and the far model name their sources in free text, several to an entry and joined by "; ", with
// "; " inside brackets too ("Terrain: Mapterhorn (USGS 3DEP; https://…)"). Each entry is cut only where a "; " stands
// outside brackets, and each piece is matched to a known source below; a piece that matches none is shown as written,
// so nothing the build credits is dropped. The wording and terms are DATA-LICENSES.md's and CREDITS.md's.

export interface Source {
  /** Who, as the line says it. */
  name: string
  /** Under what terms. */
  licence: string
  /** Where the full terms or attribution live. */
  href: string
  /** Which written credits are this source's. */
  match: RegExp
}

export const SOURCES: readonly Source[] = [
  { name: '© OpenStreetMap contributors', licence: 'ODbL 1.0', href: 'https://www.openstreetmap.org/copyright', match: /OpenStreetMap/i },
  { name: 'Overture Maps Foundation', licence: 'ODbL 1.0, places CDLA-Permissive-2.0', href: 'https://overturemaps.org/', match: /Overture/i },
  { name: 'City and County of San Francisco, DataSF', licence: 'PDDL 1.0, parcels CC0 1.0', href: 'https://datasf.org/opendata/', match: /DataSF|parcel land use/i },
  { name: 'U.S. Geological Survey, 3DEP lidar and elevation', licence: 'public domain', href: 'https://www.usgs.gov/3d-elevation-program', match: /Geological Survey 3DEP/i },
  { name: 'Terrain: Mapterhorn, from USGS 3DEP', licence: 'each provider’s terms', href: 'https://mapterhorn.com/attribution/', match: /Mapterhorn/i },
  { name: 'USGS, USDA, The National Map: Orthoimagery (NAIP)', licence: 'public domain', href: 'https://www.usgs.gov/programs/national-geospatial-program/national-map', match: /NAIP/ },
  { name: 'Street colours and signs: © Mapillary and contributing photographers', licence: 'CC BY-SA 4.0', href: 'https://www.mapillary.com/', match: /Mapillary/i },
  { name: 'First view’s colours after a photograph by Frank Schulenburg', licence: 'CC BY-SA 4.0', href: 'https://commons.wikimedia.org/wiki/File:View_of_San_Francisco_from_Ina_Coolbrith_Park-01445.jpg', match: /Schulenburg/i },
  { name: 'Street lamps and trolley wires: San Francisco Public Works', licence: 'no licence stated', href: 'https://sfpublicworks.org/', match: /Public Works/i },
]

/** An entry cut at each "; " that stands outside brackets. */
export function pieces(entry: string): string[] {
  const out: string[] = []
  let depth = 0, from = 0
  for (let i = 0; i < entry.length; i++) {
    const c = entry[i]
    if (c === '(' || c === '[') depth++
    else if ((c === ')' || c === ']') && depth > 0) depth--
    else if (c === ';' && depth === 0 && entry[i + 1] === ' ') { out.push(entry.slice(from, i)); from = i + 2 }
  }
  out.push(entry.slice(from))
  return out.map((p) => p.trim()).filter(Boolean)
}

/** The credits to show: the known sources the entries name, in SOURCES' order, then what matched none, each once. */
export function creditLines(entries: readonly string[]): { sources: Source[]; others: string[] } {
  const named = new Set<Source>(), others = new Map<string, string>()
  for (const piece of entries.flatMap(pieces)) {
    const hits = SOURCES.filter((s) => s.match.test(piece))
    for (const s of hits) named.add(s)
    if (!hits.length && !others.has(piece.toLowerCase())) others.set(piece.toLowerCase(), piece)
  }
  return { sources: SOURCES.filter((s) => named.has(s)), others: [...others.values()] }
}
