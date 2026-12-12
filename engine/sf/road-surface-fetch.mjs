// Refreshes the compact derived road-surface dataset (engine/sf/road-surface-data.json) from verified San Francisco
// open data (#1418):
//   - DataSF u453-mbgq (SFMTA 24hr Transit Only Lanes, PDDL)
//   - DataSF 78va-8dhi (SF Public Works Historical Pavement Condition Index Scores, PDDL)
//   - SFMTA Bikeway Network (DataSF/master MapServer layer 37 MTA.bikewaynetwork)
//
// Raw external downloads are never committed to git; only the compact derived block records for the verified corridor
// are written to engine/sf/road-surface-data.json.
//
//   node engine/sf/road-surface-fetch.mjs [--out engine/sf/road-surface-data.json]
import { writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const HEADERS = { 'User-Agent': 'village-engine' }

/** Verified corridor CNNs on Mission Street (16th St to 18th St) and 17th Street (Hoff St to Capp St). */
const TARGETS = [
  { cnn: '9116000', streetName: 'Mission Street', axis: 'NS', lanes: { S: 2, N: 1 }, transitCorridor: { st: 'Mission St', from: 'Duboce', to: 'Cesar Chavez Ave' } },
  { cnn: '9117000', streetName: 'Mission Street', axis: 'NS', lanes: { S: 2, N: 1 }, transitCorridor: { st: 'Mission St', from: 'Duboce', to: 'Cesar Chavez Ave' } },
  { cnn: '9118000', streetName: 'Mission Street', axis: 'NS', lanes: { S: 2, N: 1 }, transitCorridor: { st: 'Mission St', from: 'Duboce', to: 'Cesar Chavez Ave' } },
  { cnn: '9119000', streetName: 'Mission Street', axis: 'NS', lanes: { S: 2, N: 1 }, transitCorridor: { st: 'Mission St', from: 'Duboce', to: 'Cesar Chavez Ave' } },
  { cnn: '797000', streetName: '17th Street', axis: 'EW', lanes: { E: 1, W: 1 }, transitCorridor: null },
  { cnn: '796000', streetName: '17th Street', axis: 'EW', lanes: { E: 1, W: 1 }, transitCorridor: null },
]

async function fetchJson(url) {
  const res = await fetch(url, { headers: HEADERS })
  if (!res.ok) throw new Error(`${res.status} fetching ${url}`)
  return res.json()
}

function parseTransitDirs(direction, axis) {
  const d = String(direction ?? '').trim().toLowerCase()
  if (d === 'southbound') return ['S']
  if (d === 'northbound') return ['N']
  if (d === 'eastbound') return ['E']
  if (d === 'westbound') return ['W']
  if (d === 'both') return axis === 'EW' ? ['E', 'W'] : ['S', 'N']
  return []
}

function isActiveTransitStatus(status) {
  const s = String(status ?? '').trim().toLowerCase()
  return (s.startsWith('existing') || s.startsWith('implemented')) && !s.includes('future')
}

async function main() {
  const outIdx = process.argv.indexOf('--out')
  const outPath = outIdx > 0 ? process.argv[outIdx + 1] : join(HERE, 'road-surface-data.json')
  const cnnList = TARGETS.map((t) => `'${t.cnn}'`).join(',')
  const cnnNums = TARGETS.map((t) => t.cnn).join(',')

  const [transitRows, pciRows, bikeResp] = await Promise.all([
    fetchJson('https://data.sf.gov/resource/u453-mbgq.json?$limit=500'),
    fetchJson(`https://data.sf.gov/resource/78va-8dhi.json?$where=cnn%20in(${encodeURIComponent(cnnList)})&$limit=2000`),
    fetchJson(`https://services.sfmta.com/arcgis/rest/services/DataSF/master/MapServer/37/query?where=CNN%20IN%20(${cnnNums})&outFields=CNN,STREETNAME,FROM_ST,TO_ST,FACILITY_T,DIRECT,DIR,SURFACE_TR,SHARROW&f=json`),
  ])

  if (!Array.isArray(bikeResp.features) || bikeResp.error || bikeResp.exceededTransferLimit)
    throw new Error('Incomplete SFMTA bikeway response')
  if (pciRows.length >= 2000 || transitRows.length >= 500) throw new Error('Truncated DataSF response, paginate before refreshing')
  const latestPci = new Map()
  for (const row of pciRows) {
    const cnn = String(row.cnn ?? '').trim()
    if (!cnn) continue
    const prev = latestPci.get(cnn)
    const date = String(row.pci_change_date ?? '')
    if (!prev || date > String(prev.pci_change_date ?? '')) latestPci.set(cnn, row)
  }

  const bikeByCnn = new Map()
  for (const feat of bikeResp.features) {
    const a = feat.attributes ?? {}
    const cnn = String(Math.round(Number(a.CNN)))
    if (!bikeByCnn.has(cnn)) bikeByCnn.set(cnn, [])
    bikeByCnn.get(cnn).push(a)
  }

  const blocks = {}
  for (const t of TARGETS) {
    const pciRow = latestPci.get(t.cnn)
    if (!pciRow) throw new Error(`missing DataSF 78va-8dhi PCI record for CNN ${t.cnn}`)
    const pci = Math.round(Number(pciRow.pci_score))
    if (!String(pciRow.pci_score ?? '').trim() || !Number.isFinite(pci) || pci < 0 || pci > 100)
      throw new Error(`invalid pavement score for CNN ${t.cnn}`)
    let transit = null
    if (t.transitCorridor) {
      const match = transitRows.find((r) =>
        String(r.st_name ?? '').trim().toLowerCase() === t.transitCorridor.st.toLowerCase()
        && String(r.from_st ?? '').trim().toLowerCase() === t.transitCorridor.from.toLowerCase()
        && String(r.to_st ?? '').trim().toLowerCase() === t.transitCorridor.to.toLowerCase(),
      )
      if (!match) throw new Error(`missing DataSF u453-mbgq transit record for ${t.transitCorridor.st} ${t.transitCorridor.from} -> ${t.transitCorridor.to}`)
      const red = String(match.redlane ?? '').trim().toLowerCase() === 'red lane'
      const taxi = String(match.taxi ?? '').trim().toLowerCase() === 'taxi allowed'
      transit = {
        dirs: parseTransitDirs(match.direction, t.axis),
        red,
        taxi,
        active: isActiveTransitStatus(match.status),
        status: String(match.status ?? '').trim(),
        hours: String(match.hours ?? '').trim(),
        corridor: `${match.st_name} (${match.from_st} to ${match.to_st})`,
      }
    }
    let bike = null
    const bikeRecs = bikeByCnn.get(t.cnn) ?? []
    if (t.axis === 'EW' && !bikeRecs.length) throw new Error(`missing 17th Street bike record for CNN ${t.cnn}`)
    if (bikeRecs.length) {
      const dirs = [...new Set(bikeRecs.map((a) => String(a.DIR ?? '').trim().toUpperCase()).filter((d) => ['N', 'S', 'E', 'W'].includes(d)))].sort()
      const surf = bikeRecs.map((a) => String(a.SURFACE_TR ?? '').trim()).find(Boolean) ?? null
      bike = {
        facility: String(bikeRecs[0].FACILITY_T ?? '').trim(),
        dirs,
        surfaceTreatment: surf,
        sharrow: bikeRecs.some((a) => Number(a.SHARROW) === 1),
      }
    }
    blocks[t.cnn] = {
      cnn: t.cnn,
      streetName: t.streetName,
      from: String(pciRow.from_street ?? '').trim(),
      to: String(pciRow.to_street ?? '').trim(),
      axis: t.axis,
      pci,
      pciDate: String(pciRow.pci_change_date ?? '').slice(0, 10),
      pciKind: String(pciRow.treatment_or_survey ?? '').trim(),
      lanes: t.lanes,
      transit,
      bike,
    }
  }

  const out = {
    version: 1,
    fetchedDate: new Date().toISOString().slice(0, 10),
    verifiedCorridor: 'Mission Street (16th St to 18th St) & 17th Street (Hoff St to Capp St), San Francisco',
    graphSquares: ['550.7_4179.5'],
    releasePin: '97b6418b9d4b41b8636dc6133531e3d72bcf09af9ff44b0390b7f14254203d15',
    sources: {
      transit: { dataset: 'DataSF u453-mbgq (SFMTA 24hr Transit Only Lanes)', license: 'PDDL', url: 'https://data.sf.gov/resource/u453-mbgq.json' },
      pci: { dataset: 'DataSF 78va-8dhi (SF Public Works Historical Pavement Condition Index Scores)', license: 'PDDL', url: 'https://data.sf.gov/resource/78va-8dhi.json' },
      bikeways: { dataset: 'SFMTA Bikeway Network (DataSF/master MapServer layer 37 MTA.bikewaynetwork)', url: 'https://services.sfmta.com/arcgis/rest/services/DataSF/master/MapServer/37' },
      trafficLanes: { dataset: 'Authored lane layout fitted to surveyed kerbs' },
    },
    blocks,
    intersections: [
      {
        name: 'Mission Street & 17th Street',
        node: 65317386,
        bikeStreet: '17th Street',
        crossStreet: 'Mission Street',
        bikeCnns: ['797000', '796000'],
        bikeDirs: ['E', 'W'],
      },
    ],
  }

  writeFileSync(outPath, JSON.stringify(out, null, 2) + '\n')
  console.log(`wrote ${outPath} (${Object.keys(blocks).length} verified blocks)`)
}

main().catch((err) => { console.error(err); process.exit(1) })
