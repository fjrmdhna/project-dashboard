#!/usr/bin/env node
/**
 * Export Site Transfer scheduler-queue system keys (Not Sent / needy pool)
 * with Rp value = mapping qty × latest IDR PO net (all moving lines on the key).
 * Adds PATP Fully Approved date and CAC workflow-completed date (blank if none).
 *
 * Usage:
 *   node scripts/export-site-transfer-eligible.mjs
 *
 * Needs PMIS_DATABASE_URL, or sibling ..\db_credential.txt (postgresql://...).
 * Writes: exports/site-transfer-queue-YYYYMMDD-HHmm.xlsx
 */
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import * as XLSX from 'xlsx'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const OUT_DIR = join(ROOT, 'exports')
const NUM_RE = "'^-{0,1}[0-9]+([.][0-9]+){0,1}$'"

function loadEnvFile(file) {
  if (!existsSync(file)) return
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/)
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '')
  }
}
loadEnvFile(join(ROOT, '.env.local'))
loadEnvFile(join(ROOT, '.sanitation.env'))

function readCredentialUrl() {
  if (process.env.PMIS_DATABASE_URL) return process.env.PMIS_DATABASE_URL
  const credPath = join(ROOT, '..', 'db_credential.txt')
  if (!existsSync(credPath)) throw new Error('Set PMIS_DATABASE_URL or create ../db_credential.txt')
  const line = readFileSync(credPath, 'utf8')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l && !l.startsWith('#') && /^postgres(ql)?:\/\//.test(l))
  if (!line) throw new Error('No postgresql:// URL in db_credential.txt')
  const schemeSep = line.indexOf('://')
  const scheme = line.slice(0, schemeSep)
  const rest = line.slice(schemeSep + 3)
  const at = rest.lastIndexOf('@')
  const userInfo = rest.slice(0, at)
  const hostPart = rest.slice(at + 1)
  const colon = userInfo.indexOf(':')
  return `${scheme}://${encodeURIComponent(userInfo.slice(0, colon))}:${encodeURIComponent(userInfo.slice(colon + 1))}@${hostPart}`
}

function loadMigrationSkCte() {
  const paths = [
    join(ROOT, 'scripts', 'data', 'po-auc-migration-sk.json'),
    join(ROOT, '..', 'PMIS Code', 'be-pmis-aj-production', 'modules', 'oracle-fusion', 'po-auc-migration-sk.json'),
  ]
  for (const p of paths) {
    if (!existsSync(p)) continue
    try {
      const keys = JSON.parse(readFileSync(p, 'utf8'))
      if (!Array.isArray(keys) || !keys.length) continue
      const lit = keys.map((k) => `'${String(k).replace(/'/g, "''")}'`).join(',')
      return `mig_sk as materialized (select unnest(ARRAY[${lit}]::text[]) as sk),`
    } catch {
      /* try next */
    }
  }
  return 'mig_sk as materialized (select null::text as sk where false),'
}

function stampNow() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`
}

const SQL = `
with ${loadMigrationSkCte()}
scope_po as materialized (
  select distinct po_number po from transaction_po
  where sync_source in ('sap-fusion','fusion') and po_number is not null
),
fusion_line as materialized (
  select distinct tp.po_number po, tp.line_subline li
  from transaction_po tp
  where tp.sync_source in ('fusion','sap-fusion')
    and tp.po_number in (select po from scope_po)
),
moving as materialized (
  select distinct m.system_key sk, m.po, nullif(trim(m.mps_id),'') mps_id,
    trim(m.material_line_item) li, trim(m.destination_subtask) dest,
    nullif(m.vendor_code,'') vc,
    case when m.quanty_mapping ~ ${NUM_RE} then m.quanty_mapping::numeric end qty
  from mapping_systemkey_po m
  join scope_po sp on sp.po = m.po
  join fusion_line fl on fl.po = m.po and fl.li = trim(m.material_line_item)
  where m.system_key is not null and m.system_key <> ''
    and nullif(trim(m.current_subtask),'') is not null
    and nullif(trim(m.destination_subtask),'') is not null
    and trim(m.current_subtask) <> trim(m.destination_subtask)
    and not exists (select 1 from mig_sk x where x.sk = m.system_key)
),
mos as materialized (
  select distinct sm.system_key sk,
    nullif(btrim(sm.content_column -> 0 ->> 'mos_af'), '') mos_af
  from sitelist_mt sm
  where sm.system_key in (select distinct sk from moving)
    and nullif(btrim(sm.content_column -> 0 ->> 'mos_af'), '') is not null
    and nullif(btrim(sm.content_column -> 0 ->> 'mos_af'), '-') is not null
),
moving_mos as materialized (
  select m.*, mos.mos_af from moving m join mos on mos.sk = m.sk
),
sent_elig as materialized (
  select nullif(trim(i.mps_id),'') mps_id,
    nullif(trim(i.transaction_reference_oracle),'') xref,
    trim(i.po) po, trim(i.material_line_item) li,
    nullif(trim(i.transfer_inv_task_oracle),'') dest,
    i.created_at ct
  from oracle_fusion_intinv_007_interface i
  where i.record_status is null or i.record_status <> 'ERROR'
),
sent_mps as materialized (
  select distinct mps_id, po, li from sent_elig where mps_id is not null
),
sent_ref as materialized (
  select distinct xref, po, li from sent_elig where xref is not null
),
last_dest_mps as materialized (
  select distinct on (mps_id, po, li) mps_id, po, li, dest
  from sent_elig where mps_id is not null and dest is not null
  order by mps_id, po, li, ct desc nulls last
),
last_dest_ref as materialized (
  select distinct on (xref, po, li) xref, po, li, dest
  from sent_elig where xref is not null and dest is not null
  order by xref, po, li, ct desc nulls last
),
needy as materialized (
  select mm.sk
  from moving_mos mm
  left join sent_mps sm on sm.mps_id = mm.mps_id and sm.po = trim(mm.po) and sm.li = mm.li
  left join sent_ref sr on sr.xref = mm.sk and sr.po = trim(mm.po) and sr.li = mm.li
  left join last_dest_mps ldm on ldm.mps_id = mm.mps_id and ldm.po = trim(mm.po) and ldm.li = mm.li
  left join last_dest_ref ldr on ldr.xref = mm.sk and ldr.po = trim(mm.po) and ldr.li = mm.li
  where not (
    (sm.mps_id is not null or sr.xref is not null)
    and (
      (ldm.dest is not null and ldm.dest = mm.dest)
      or (ldr.dest is not null and ldr.dest = mm.dest)
    )
  )
),
waiting_sk as materialized (
  select distinct sk from needy
),
-- PATP Fully Approved date (latest FA acceptance per SK)
patp_approved as materialized (
  select distinct on (la.system_key)
    la.system_key sk,
    coalesce(la.update_time, la.create_time)::date as patp_approved_date
  from list_acceptance la
  where la.acceptance_number like 'PATP-%'
    and la.status like 'Acceptance Fully Approved%'
    and la.system_key in (select sk from waiting_sk)
  order by la.system_key, coalesce(la.update_time, la.create_time) desc nulls last, la.acceptance_number desc
),
-- CAC completed date (latest completed BA workflow per SK)
scoped_ba as materialized (
  select ba from (
    select x.ba_number ba,
      bool_or(x.po_number in (select po from scope_po)) has_in,
      bool_or(x.po_number is not null and x.po_number not in (select po from scope_po)) has_out
    from acceptance_certificate_detail x group by 1) t
  where has_in and not has_out
),
ba_sk_wait as materialized (
  select distinct d.system_key sk, h.ba_number ba
  from acceptance_certificate_detail d
  join scoped_ba s on s.ba = d.ba_number
  join acceptance_certificate_header h on h.ba_number = d.ba_number
  where d.system_key is not null and d.system_key <> ''
    and d.system_key in (select sk from waiting_sk)
),
wf_cac as materialized (
  select distinct on (w.entity_id)
    w.entity_id ba, w.status wf,
    coalesce(w.updated_date, w.created_date) as wf_ts
  from workflow_instances w
  where w.entity_type = 'acceptance_certificates'
    and w.entity_id in (select ba from ba_sk_wait)
  order by w.entity_id, w.version desc, w.id desc
),
cac_approved as materialized (
  select b.sk,
    max(w.wf_ts)::date as cac_approved_date
  from ba_sk_wait b
  join wf_cac w on w.ba = b.ba and w.wf = 'completed'
  group by b.sk
),
po_price as materialized (
  select distinct on (t.po_number, t.line_subline)
    t.po_number po, t.line_subline li, t.net_price::numeric np
  from transaction_po t
  where t.po_number in (select distinct po from moving_mos where sk in (select sk from waiting_sk))
    and upper(trim(coalesce(t.currency,''))) = 'IDR' and t.net_price ~ ${NUM_RE}
  order by t.po_number, t.line_subline, t.created_at desc nulls last, t.id desc
),
sent007 as materialized (
  select nullif(trim(i.mps_id),'') mps_id,
    nullif(trim(i.transaction_reference_oracle),'') xref,
    trim(i.po) po, trim(i.material_line_item) li
  from oracle_fusion_intinv_007_interface i
  where coalesce(i.export_status,'') <> 'GATE_FILTERED'
    and (i.record_status is null or i.record_status <> 'ERROR')
),
sent_sk as materialized (
  select distinct mp.system_key sk
  from sent007 i
  join mapping_systemkey_po mp on mp.mps_id = i.mps_id
  where mp.system_key is not null and mp.system_key <> ''
    and mp.po in (select po from scope_po)
  union
  select distinct xref from sent007
  where xref is not null and xref in (select sk from moving)
)
select
  w.sk as system_key,
  max(mm.vc) as vendor_code,
  max(mm.mos_af) as mos_af,
  count(*)::int as moving_lines,
  coalesce(sum(mm.qty * pp.np), 0)::bigint as amount_idr,
  case when exists (select 1 from sent_sk s where s.sk = w.sk)
    then 'Need re-export (destination changed)'
    else 'Never sent'
  end as queue_reason,
  max(pa.patp_approved_date)::text as patp_approved_date,
  max(ca.cac_approved_date)::text as cac_approved_date
from waiting_sk w
join moving_mos mm on mm.sk = w.sk
left join po_price pp on pp.po = mm.po and pp.li = mm.li
left join patp_approved pa on pa.sk = w.sk
left join cac_approved ca on ca.sk = w.sk
group by w.sk
order by w.sk
`

async function main() {
  const url = readCredentialUrl()
  const client = new pg.Client({
    connectionString: url,
    statement_timeout: 600_000,
  })
  console.log('[export] querying Site Transfer queue (~25k) + PATP/CAC approved dates...')
  await client.connect()
  const t0 = Date.now()
  const { rows } = await client.query(SQL)
  await client.end()
  const totalAmount = rows.reduce((s, r) => s + Number(r.amount_idr || 0), 0)
  const withPatp = rows.filter((r) => r.patp_approved_date).length
  const withCac = rows.filter((r) => r.cac_approved_date).length
  console.log(JSON.stringify({
    ms: Date.now() - t0,
    rows: rows.length,
    totalAmount,
    withPatp,
    withCac,
  }, null, 2))

  mkdirSync(OUT_DIR, { recursive: true })
  const outPath = join(OUT_DIR, `site-transfer-queue-${stampNow()}.xlsx`)

  const wb = XLSX.utils.book_new()
  const data = [
    [
      'System Key',
      'Vendor Code',
      'Moving Lines',
      'Amount IDR',
      'Queue Reason',
      'MOS AF',
      'PATP Approved Date',
      'CAC Approved Date',
    ],
    ...rows.map((r) => [
      r.system_key,
      r.vendor_code || '',
      r.moving_lines,
      Number(r.amount_idr || 0),
      r.queue_reason || '',
      r.mos_af || '',
      r.patp_approved_date || '',
      r.cac_approved_date || '',
    ]),
  ]
  const ws = XLSX.utils.aoa_to_sheet(data)
  ws['!cols'] = [
    { wch: 28 }, { wch: 14 }, { wch: 14 }, { wch: 18 },
    { wch: 40 }, { wch: 24 }, { wch: 18 }, { wch: 18 },
  ]
  XLSX.utils.book_append_sheet(wb, ws, 'Queue')

  const neverSent = rows.filter((r) => r.queue_reason === 'Never sent').length
  const reexport = rows.length - neverSent
  const meta = XLSX.utils.aoa_to_sheet([
    ['Field', 'Value'],
    ['Generated at', new Date().toISOString()],
    ['Row count', rows.length],
    ['Never sent', neverSent],
    ['Need re-export', reexport],
    ['With PATP Fully Approved date', withPatp],
    ['With CAC completed date', withCac],
    ['Total Amount IDR', totalAmount],
    ['Scope', 'Site Transfer scheduler queue only (Not Sent / needy) — Done excluded; PATP/CAC NOT taken out'],
    ['PATP Approved Date', 'Latest list_acceptance PATP with status Acceptance Fully Approved (blank if none)'],
    ['CAC Approved Date', 'Latest completed acceptance_certificates workflow date for Fusion-scoped BA (blank if none)'],
    ['Value', 'qty mapping × latest IDR PO net, all moving lines on the key'],
    ['Filters', 'Current≠Destination; MOS AF; Fusion/sap-fusion PO line; exclude PO-AUC migration; still needs export or dest changed'],
  ])
  meta['!cols'] = [{ wch: 28 }, { wch: 110 }]
  XLSX.utils.book_append_sheet(wb, meta, 'Notes')

  XLSX.writeFile(wb, outPath)
  console.log(`[export] wrote ${outPath}`)
}

main().catch((err) => {
  console.error('[export] failed:', err.message)
  process.exit(1)
})
