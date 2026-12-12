#!/usr/bin/env node
/**
 * Enrich MPS PO List Excel with a Source column from transaction_po.sync_source.
 *
 * Labels:
 *   sap-fusion -> "sap - fusion"
 *   fusion     -> "fusion"
 *   sap / null -> "sap"
 *
 * Efficient path:
 *   1) stream unique PO numbers from every sheet (Python/openpyxl read_only)
 *   2) one grouped SQL lookup for all POs
 *   3) stream-write a new workbook (Python/openpyxl write_only)
 *
 * Usage:
 *   node scripts/enrich-mps-po-list-source.mjs --input in.xlsx --output out.xlsx
 *
 * Requires: PMIS_DATABASE_URL (or DATABASE_URL), python3 + openpyxl
 */
import fs from 'fs'
import os from 'os'
import path from 'path'
import { spawnSync } from 'child_process'
import { fileURLToPath } from 'url'
import pg from 'pg'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PY = path.join(__dirname, 'lib/enrich-mps-po-list-source.py')

function arg(name, fallback = null) {
  const i = process.argv.indexOf(name)
  if (i >= 0 && process.argv[i + 1]) return process.argv[i + 1]
  return fallback
}

function runPython(args) {
  const res = spawnSync('python3', [PY, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  if (res.stdout) process.stdout.write(res.stdout)
  if (res.stderr) process.stderr.write(res.stderr)
  if (res.status !== 0) {
    throw new Error(`python failed (${res.status}): ${args.join(' ')}`)
  }
}

async function buildSourceMap(pos) {
  const connectionString = process.env.PMIS_DATABASE_URL || process.env.DATABASE_URL
  if (!connectionString) throw new Error('PMIS_DATABASE_URL (or DATABASE_URL) is required')

  const pool = new pg.Pool({ connectionString, max: 1, statement_timeout: 600_000 })
  const client = await pool.connect()
  try {
    const { rows } = await client.query(
      `
      select po_number,
             case
               when bool_or(sync_source = 'sap-fusion') then 'sap - fusion'
               when bool_or(sync_source = 'fusion') then 'fusion'
               when bool_or(sync_source = 'sap') then 'sap'
               when bool_or(sync_source is null) then 'sap'
               else coalesce(max(sync_source), 'sap')
             end as source
      from transaction_po
      where po_number = any($1::text[])
      group by po_number
      `,
      [pos],
    )
    const map = Object.fromEntries(rows.map((r) => [r.po_number, r.source]))
    const missing = pos.filter((p) => !(p in map))
    const dist = {}
    for (const v of Object.values(map)) dist[v] = (dist[v] || 0) + 1
    return { map, missing, dist }
  } finally {
    client.release()
    await pool.end()
  }
}

async function main() {
  const input = arg('--input')
  const output = arg('--output')
  if (!input || !output) {
    console.error('Usage: node scripts/enrich-mps-po-list-source.mjs --input in.xlsx --output out.xlsx')
    process.exit(2)
  }
  if (!fs.existsSync(input)) throw new Error(`input not found: ${input}`)

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mps-source-'))
  const posPath = path.join(tmpDir, 'po_list_unique.json')
  const mapPath = path.join(tmpDir, 'po_source_map.json')

  try {
    console.log('scanning unique PO numbers...')
    runPython(['unique-pos', '--input', input, '--output', posPath])
    const pos = JSON.parse(fs.readFileSync(posPath, 'utf8'))
    console.log(`unique POs: ${pos.length.toLocaleString()}`)

    console.log('querying transaction_po.sync_source...')
    const { map, missing, dist } = await buildSourceMap(pos)
    console.log('map dist:', dist, 'missing:', missing.length)
    if (missing.length) {
      console.warn('POs not found in transaction_po (Source left blank):', missing.slice(0, 20))
    }
    fs.writeFileSync(mapPath, JSON.stringify(map))

    console.log('writing enriched workbook...')
    runPython(['enrich', '--input', input, '--map', mapPath, '--output', output])
    console.log('done:', output)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
