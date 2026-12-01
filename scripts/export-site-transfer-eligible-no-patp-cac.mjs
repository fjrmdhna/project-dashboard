#!/usr/bin/env node
/**
 * Export Site Transfer queue keys EXCLUDING:
 * - PATP Fully Approved OR CAC workflow completed
 * - Done (already sent with matching destination)
 * Keeps: Never sent + Need re-export. Value = qty mapping × latest IDR PO net.
 *
 * Writes: exports/site-transfer-queue-no-patp-cac-YYYYMMDD-HHmm.xlsx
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

function loadMigrationLit() {
  const p = join(ROOT, 'scripts', 'data', 'po-auc-migration-sk.json')
  const keys = JSON.parse(readFileSync(p, 'utf8'))
  return keys.map((k) => `'${String(k).replace(/'/g, "''")}'`).join(',')
}

function stampNow() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`
}

const SQL = `
with mig_sk as materialized (select unnest(ARRAY[${loadMigrationLit()}]::text[]) as sk),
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
latest_patp as materialized (
  select distinct on (la.system_key) la.system_key sk, la.status st
  from list_acceptance la
  where la.acceptance_number like 'PATP-%'
    and la.system_key in (select distinct sk from moving_mos)
  order by la.system_key, coalesce(la.update_time, la.create_time) desc nulls last, la.acceptance_number desc
),
patp_fa as materialized (
  select sk from latest_patp where st like 'Acceptance Fully Approved%'
),
scoped_ba as materialized (
  select ba from (
    select x.ba_number ba,
      bool_or(x.po_number in (select po from scope_po)) has_in,
      bool_or(x.po_number is not null and x.po_number not in (select po from scope_po)) has_out
    from acceptance_certificate_detail x group by 1) t
  where has_in and not has_out
),
ba_sk_all as materialized (
  select distinct d.system_key sk, h.ba_number ba
  from acceptance_certificate_detail d
  join scoped_ba s on s.ba = d.ba_number
  join acceptance_certificate_header h on h.ba_number = d.ba_number
  where d.system_key is not null and d.system_key <> ''
    and d.system_key in (select distinct sk from moving_mos)
),
wf as materialized (
  select distinct on (w.entity_id) w.entity_id ba, w.status wf
  from workflow_instances w
  where w.entity_type = 'acceptance_certificates' and w.entity_id in (select ba from ba_sk_all)
  order by w.entity_id, w.version desc, w.id desc
),
cac_fa as materialized (
  select distinct b.sk
  from ba_sk_all b
  join wf w on w.ba = b.ba and w.wf = 'completed'
),
has_patp_or_cac as materialized (
  select sk from patp_fa
  union
  select sk from cac_fa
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
waiting_sk as materialized (select distinct sk from needy),
sent007 as materialized (
  select nullif(trim(i.mps_id),'') mps_id,
    nullif(trim(i.transaction_reference_oracle),'') xref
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
),
po_price as materialized (
  select distinct on (t.po_number, t.line_subline)
    t.po_number po, t.line_subline li, t.net_price::numeric np
  from transaction_po t
  where t.po_number in (select distinct po from moving_mos)
    and upper(trim(coalesce(t.currency,''))) = 'IDR' and t.net_price ~ ${NUM_RE}
  order by t.po_number, t.line_subline, t.created_at desc nulls last, t.id desc
),
elig as materialized (
  select distinct sk from moving_mos
  where sk not in (select sk from has_patp_or_cac)
    and sk in (select sk from waiting_sk)
),
counts as materialized (
  select
    (select count(distinct sk) from moving_mos) as eligible_all,
    (select count(*) from has_patp_or_cac h where h.sk in (select sk from moving_mos)) as taken_out_patp_cac,
    (select count(distinct sk) from moving_mos
      where sk not in (select sk from has_patp_or_cac)
        and sk not in (select sk from waiting_sk)) as taken_out_done,
    (select count(*) from elig) as remaining
)
select
  mm.sk as system_key,
  max(mm.vc) as vendor_code,
  max(mm.mos_af) as mos_af,
  count(*)::int as moving_lines,
  coalesce(sum(mm.qty * pp.np), 0)::bigint as amount_idr,
  case
    when exists (select 1 from sent_sk s where s.sk = mm.sk)
      then 'Need re-export (destination changed)'
    else 'Never sent'
  end as status,
  (select eligible_all from counts) as cnt_eligible_all,
  (select taken_out_patp_cac from counts) as cnt_taken_out_patp_cac,
  (select taken_out_done from counts) as cnt_taken_out_done,
  (select remaining from counts) as cnt_remaining
from moving_mos mm
left join po_price pp on pp.po = mm.po and pp.li = mm.li
where mm.sk in (select sk from elig)
group by mm.sk
order by mm.sk
`

async function main() {
  const client = new pg.Client({
    connectionString: readCredentialUrl(),
    statement_timeout: 600_000,
  })
  console.log('[export] ST queue minus PATP/CAC + Done...')
  await client.connect()
  const t0 = Date.now()
  const { rows } = await client.query(SQL)
  await client.end()

  const totalAmount = rows.reduce((s, r) => s + Number(r.amount_idr || 0), 0)
  const by = {}
  for (const r of rows) by[r.status] = (by[r.status] || 0) + 1
  const meta = rows[0] || {}
  console.log(JSON.stringify({
    ms: Date.now() - t0,
    remaining: rows.length,
    taken_out_patp_cac: meta.cnt_taken_out_patp_cac,
    taken_out_done: meta.cnt_taken_out_done,
    eligible_all: meta.cnt_eligible_all,
    totalAmount,
    by,
  }, null, 2))

  mkdirSync(OUT_DIR, { recursive: true })
  const outPath = join(OUT_DIR, `site-transfer-queue-no-patp-cac-${stampNow()}.xlsx`)
  const wb = XLSX.utils.book_new()
  const data = [
    ['System Key', 'Vendor Code', 'Moving Lines', 'Amount IDR', 'Status', 'MOS AF'],
    ...rows.map((r) => [
      r.system_key,
      r.vendor_code || '',
      r.moving_lines,
      Number(r.amount_idr || 0),
      r.status || '',
      r.mos_af || '',
    ]),
  ]
  const ws = XLSX.utils.aoa_to_sheet(data)
  ws['!cols'] = [{ wch: 28 }, { wch: 14 }, { wch: 14 }, { wch: 18 }, { wch: 40 }, { wch: 24 }]
  XLSX.utils.book_append_sheet(wb, ws, 'Queue')

  const notes = XLSX.utils.aoa_to_sheet([
    ['Field', 'Value'],
    ['Generated at', new Date().toISOString()],
    ['Row count (queue after takeouts)', rows.length],
    ['Eligible before takeout', meta.cnt_eligible_all],
    ['Taken out (PATP FA or CAC completed)', meta.cnt_taken_out_patp_cac],
    ['Taken out (Done / already sent)', meta.cnt_taken_out_done],
    ['Never sent', by['Never sent'] || 0],
    ['Need re-export', by['Need re-export (destination changed)'] || 0],
    ['Total Amount IDR', totalAmount],
    ['Takeout rule', 'Exclude PATP Fully Approved OR CAC completed; exclude Done (sent + matching dest)'],
    ['Included', 'Never sent + Need re-export only'],
    ['Value', 'qty mapping × latest IDR PO net, all moving lines on the key'],
  ])
  notes['!cols'] = [{ wch: 42 }, { wch: 90 }]
  XLSX.utils.book_append_sheet(wb, notes, 'Notes')
  XLSX.writeFile(wb, outPath)
  console.log(`[export] wrote ${outPath}`)
}

main().catch((err) => {
  console.error('[export] failed:', err.message)
  process.exit(1)
})
