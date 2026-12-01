#!/usr/bin/env node
/**
 * Export system keys with Site Transfer (INTINV-007) ACK Success — same rules as
 * sanitation-report Site Transfer card — plus related module/card statuses.
 *
 * Usage:
 *   node scripts/export-site-transfer-ack-success.mjs
 *
 * Needs PMIS_DATABASE_URL, or sibling ..\db_credential.txt (postgresql://...).
 * Writes: exports/site-transfer-ack-success-YYYYMMDD-HHmm.xlsx
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import * as XLSX from 'xlsx'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const OUT_DIR = join(ROOT, 'exports')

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

const NUM_RE = "'^-{0,1}[0-9]+([.][0-9]+){0,1}$'"
const IS_SVC = (a) =>
  `(coalesce(${a}.material_type,'') ilike 'Y%' or coalesce(${a}.material_type,'') = 'Network Service' or coalesce(${a}.material_type,'') ilike '%Svc%')`
const IN_PO = (col) => `${col} in (select po from scope_po)`
const WF_LATEST = (type, key) =>
  `(select w.status from workflow_instances w where w.entity_type = '${type}' and w.entity_id = ${key} order by w.version desc, w.id desc limit 1)`
const BA_SCOPE = (table, col) =>
  `${col} in (select x.ba_number from ${table} x where ${IN_PO('x.po_number')})
    and not exists (select 1 from ${table} y where y.ba_number = ${col} and y.po_number is not null and y.po_number not in (select po from scope_po))`

const SQL = `
with scope_po as materialized (
  select distinct po_number po from transaction_po
  where sync_source in ('sap-fusion','fusion') and po_number is not null
),
scope_sk as materialized (
  select distinct system_key sk from mapping_systemkey_po
  where po in (select po from scope_po) and system_key is not null
),
-- ----- Site Transfer universe + ACK Success (same as sanitation siteTransfer) -----
tx as materialized (
  select p.transaction_id, max(p.update_time) ut
  from mapping_systemkey_po p
  where ${IN_PO('p.po')} and p.transaction_id is not null
  group by 1
),
okx as materialized (
  select tx.transaction_id, tx.ut from tx
  where not exists (
    select 1 from mapping_systemkey_po q
    where q.transaction_id = tx.transaction_id and q.po is not null
      and q.po not in (select po from scope_po))
),
sk_tx as materialized (
  select distinct on (p.system_key) p.system_key, p.transaction_id
  from mapping_systemkey_po p join okx on okx.transaction_id = p.transaction_id
  where p.system_key is not null and p.system_key <> ''
  order by p.system_key, p.update_time desc nulls last, p.transaction_id desc
),
val as materialized (
  select sk.system_key, sk.transaction_id,
    count(*) filter (where not ${IS_SVC('p')}) nm
  from sk_tx sk
  join mapping_systemkey_po p on p.system_key = sk.system_key and p.transaction_id = sk.transaction_id
  group by 1,2
),
txsk as materialized (
  select distinct system_key from mapping_systemkey_po
  where transaction_id is not null and transaction_id <> '' and system_key is not null
),
u as materialized (
  select val.system_key sk
  from val where val.nm > 0
  union
  select p.system_key
  from mapping_systemkey_po p
  where p.status_id in (1,2) and ${IN_PO('p.po')}
    and p.system_key is not null and p.system_key <> ''
    and not exists (select 1 from txsk where txsk.system_key = p.system_key)
  group by p.system_key
  having count(*) filter (where not ${IS_SVC('p')}) > 0
),
st_line as materialized (
  select distinct on (mp.system_key, mp.po, mp.material_line_item)
    i.id, mp.system_key sk, mp.po, mp.material_line_item li, i.quantity_gi q, i.created_at ct
  from oracle_fusion_intinv_007_interface i
  join mapping_systemkey_po mp on mp.mps_id = i.mps_id
  where coalesce(i.export_status,'') <> 'GATE_FILTERED' and mp.system_key in (select sk from u)
  order by mp.system_key, mp.po, mp.material_line_item, i.id desc
),
st_ack as materialized (
  select distinct on (a.interface_id_ref) a.interface_id_ref, a.ack_status
  from oracle_fusion_intinv_007_ack a where a.interface_id_ref in (select id from st_line)
  order by a.interface_id_ref, a.processing_date desc nulls last, a.id desc
),
st_agg as materialized (
  select l.sk,
    count(*) lines,
    count(*) filter (where k.ack_status = 'SUCCESS') ok,
    count(*) filter (where k.ack_status = 'ERROR') err,
    coalesce(sum(case when l.q::text ~ ${NUM_RE} then l.q::numeric * tp.np end), 0)::bigint amount_idr,
    to_char(max(l.ct)::date, 'YYYY-MM-DD') modified_date
  from st_line l
  left join st_ack k on k.interface_id_ref = l.id
  left join lateral (
    select t.net_price::numeric np from transaction_po t
    where t.po_number = l.po and t.line_subline = l.li
      and upper(trim(coalesce(t.currency,''))) = 'IDR' and t.net_price ~ ${NUM_RE}
    order by t.created_at desc, t.id desc limit 1
  ) tp on true
  group by l.sk
),
ack_ok as materialized (
  select g.sk, g.lines, g.ok, g.err, g.amount_idr, g.modified_date,
    case when g.err > 0 then 'ACK Error'
         when g.ok = g.lines then 'ACK Success'
         else 'Waiting ACK' end site_transfer_status
  from st_agg g
  where g.err = 0 and g.ok = g.lines and g.lines > 0
),
-- ----- Vendor -----
vendor as materialized (
  select a.sk,
    coalesce(
      (select max(nullif(p.vendor_code,'')) from mapping_systemkey_po p where p.system_key = a.sk),
      null
    ) vendor_code
  from ack_ok a
),
-- ----- MPS status (latest tx) / Reserved/Ready -----
mps_b as materialized (
  select distinct on (t.mps_transaction_id) t.mps_transaction_id, t.status_approval
  from mps_transaction t
  where t.mps_transaction_id in (select transaction_id from sk_tx where system_key in (select sk from ack_ok))
  order by t.mps_transaction_id, t.id desc
),
mps_st as materialized (
  select s.system_key sk,
    coalesce(ms.name, 'Status ' || b.status_approval) mps_status
  from sk_tx s
  join mps_b b on b.mps_transaction_id = s.transaction_id
  left join mps_status ms on ms.id = b.status_approval
  where s.system_key in (select sk from ack_ok)
),
mps_res as materialized (
  select a.sk, 'Reserved/Ready'::text mps_status
  from ack_ok a
  where not exists (select 1 from sk_tx s where s.system_key = a.sk)
),
mps_all as materialized (
  select sk, mps_status from mps_st
  union all
  select sk, mps_status from mps_res
),
-- ----- Baseline (latest per SK) -----
baseline_st as materialized (
  select sk, baseline_status, baseline_id from (
    select k.v sk,
      regexp_replace(b.baseline_status, '\\s*:.*$', '') baseline_status,
      b.baseline_id,
      row_number() over (
        partition by k.v
        order by coalesce(b.update_time, b.create_time) desc nulls last, b.baseline_id desc
      ) rn
    from baseline b
    cross join lateral json_array_elements_text(b.system_key) k(v)
    where json_typeof(b.system_key) = 'array' and ${IN_PO('b.po_number')} and k.v <> ''
      and k.v in (select sk from ack_ok)
  ) z where rn = 1
),
-- ----- CAF (latest CAF touching SK) -----
caf_st as materialized (
  select sk, caf_no, caf_status from (
    select kk.v sk, d.caf_no,
      coalesce(cs.label, 'Status ' || d.status) caf_status,
      row_number() over (
        partition by kk.v
        order by coalesce(d.modified_date, d.created_date) desc nulls last, d.caf_no desc
      ) rn
    from caf_detail d
    cross join lateral jsonb_array_elements_text(d.system_key) kk(v)
    left join caf_status cs on cs.status_id = d.status
    where kk.v in (select sk from ack_ok)
  ) z where rn = 1
),
-- ----- CR Relocation (latest per SK) -----
cr_st as materialized (
  select sk, cr_number, cr_status from (
    select c.system_key sk, c.cr_number,
      (select h.cr_status from cr_history h where h.cr_number = c.cr_number
        order by h.cr_version desc, h.date_status desc nulls last, h.created_date desc nulls last limit 1) cr_status,
      row_number() over (
        partition by c.system_key
        order by coalesce(
          (select max(h.date_status) from cr_history h where h.cr_number = c.cr_number),
          c.created_date
        ) desc nulls last, c.cr_number desc
      ) rn
    from cr_document c
    where c.cr_type = 'Relocation' and ${IN_PO('c.po_number')}
      and c.system_key in (select sk from ack_ok)
  ) z where rn = 1
),
-- ----- MATC (workflow priority across BAs) -----
matc_ba as materialized (
  select mc.ba_number ba, dd.system_key sk
  from material_certificates mc
  join material_certificate_details dd on dd.ba_number = mc.ba_number
  where ${BA_SCOPE('material_certificate_details', 'mc.ba_number')}
    and dd.system_key in (select sk from ack_ok)
  group by mc.ba_number, dd.system_key
),
matc_st as materialized (
  select b.sk,
    case when bool_or(w.wf = 'completed') then 'Fully Approved'
         when bool_or(w.wf = 'in_progress') then 'In Progress'
         when bool_or(w.wf = 'rejected') then 'Rejected'
         else 'No Workflow' end matc_status
  from matc_ba b
  left join lateral (select ${WF_LATEST('material_certificates', 'b.ba')} wf) w on true
  group by b.sk
),
-- ----- PATP (FA if ever Fully Approved) -----
patp_st as materialized (
  select p.sk, coalesce(fa.an, p.an) patp_acceptance_number, coalesce(fa.st, p.st) patp_status
  from (
    select distinct on (la.system_key)
      la.system_key sk, la.acceptance_number an, la.status st
    from list_acceptance la
    where la.acceptance_number like 'PATP-%' and la.system_key in (select sk from ack_ok)
    order by la.system_key, coalesce(la.update_time, la.create_time) desc nulls last, la.acceptance_number desc
  ) p
  left join lateral (
    select x.acceptance_number an, x.status st
    from list_acceptance x
    where x.system_key = p.sk and x.acceptance_number like 'PATP-%'
      and x.status like 'Acceptance Fully Approved%'
    order by coalesce(x.update_time, x.create_time) desc nulls last, x.acceptance_number desc
    limit 1
  ) fa on true
),
-- ----- FATP (latest) -----
fatp_st as materialized (
  select distinct on (la.system_key)
    la.system_key sk, la.acceptance_number fatp_acceptance_number, la.status fatp_status
  from list_acceptance la
  where la.acceptance_number like 'FATP-%' and la.system_key in (select sk from ack_ok)
  order by la.system_key, coalesce(la.update_time, la.create_time) desc nulls last, la.acceptance_number desc
),
-- ----- Endorsement (latest) -----
end_st as materialized (
  select sk, endorse_number, endorsement_status from (
    select e.system_key sk, e.endorse_number,
      case when h.approval_value = 'ENDORSE_APPROVED' then 'Fully Approved'
           when h.approval_value = 'REJECTED' then 'Rejected'
           else 'Waiting Approval' end endorsement_status,
      row_number() over (partition by e.system_key order by coalesce(e.updated_at, e.created_at) desc nulls last, e.endorse_number desc) rn
    from endorsements e
    left join lateral (
      select ha.approval_value
      from endorsement_history_approval ha
      where ha.system_key = e.system_key and ha.created_at >= e.created_at - interval '1 minute'
      order by ha.created_at desc nulls last, ha.id desc
      limit 1
    ) h on true
    where e.system_key in (select sk from ack_ok)
      and (${IN_PO('e.po_number')} or e.system_key in (select sk from scope_sk))
  ) z where rn = 1
),
-- ----- CAC (workflow priority) -----
cac_ba as materialized (
  select distinct d.system_key sk, h.ba_number ba
  from acceptance_certificate_detail d
  join acceptance_certificate_header h on h.ba_number = d.ba_number
  where d.system_key in (select sk from ack_ok)
    and d.ba_number in (
      select ba from (
        select x.ba_number ba,
          bool_or(${IN_PO('x.po_number')}) has_in,
          bool_or(x.po_number is not null and x.po_number not in (select po from scope_po)) has_out
        from acceptance_certificate_detail x group by 1
      ) t where has_in and not has_out
    )
),
cac_st as materialized (
  select b.sk,
    case when bool_or(w.wf = 'completed') then 'Fully Approved'
         when bool_or(w.wf = 'in_progress') then 'In Progress'
         when bool_or(w.wf = 'rejected') then 'Rejected'
         else 'No Workflow' end cac_status
  from cac_ba b
  left join lateral (select ${WF_LATEST('acceptance_certificates', 'b.ba')} wf) w on true
  group by b.sk
)
select
  a.sk as system_key,
  v.vendor_code,
  mv.name as vendor_name,
  a.site_transfer_status,
  a.lines as site_transfer_lines,
  a.ok as site_transfer_ack_success_lines,
  a.amount_idr as site_transfer_amount_idr,
  a.modified_date as site_transfer_modified,
  m.mps_status,
  b.baseline_status,
  b.baseline_id,
  c.caf_no,
  c.caf_status,
  cr.cr_number,
  cr.cr_status as cr_relocation_status,
  mt.matc_status,
  p.patp_acceptance_number,
  p.patp_status,
  f.fatp_acceptance_number,
  f.fatp_status,
  e.endorse_number,
  e.endorsement_status,
  ca.cac_status
from ack_ok a
left join vendor v on v.sk = a.sk
left join master_vendor mv on mv.code = v.vendor_code
left join mps_all m on m.sk = a.sk
left join baseline_st b on b.sk = a.sk
left join caf_st c on c.sk = a.sk
left join cr_st cr on cr.sk = a.sk
left join matc_st mt on mt.sk = a.sk
left join patp_st p on p.sk = a.sk
left join fatp_st f on f.sk = a.sk
left join end_st e on e.sk = a.sk
left join cac_st ca on ca.sk = a.sk
order by a.sk
`

function sheetFromRows(name, rows, columns) {
  const header = columns.map((c) => c.header)
  const data = rows.map((r) => columns.map((c) => (r[c.key] == null ? '' : r[c.key])))
  const aoa = [header, ...data]
  const ws = XLSX.utils.aoa_to_sheet(aoa)
  ws['!cols'] = columns.map((c) => ({ wch: c.width || Math.max(12, c.header.length + 2) }))
  return { name, ws }
}

async function main() {
  const url = readCredentialUrl()
  const client = new pg.Client({ connectionString: url, statement_timeout: 600_000 })
  console.error('[export] connecting…')
  await client.connect()
  const t0 = Date.now()
  try {
    await client.query('begin read only')
    await client.query("set local work_mem = '256MB'")
    await client.query('set local jit = off')
    console.error('[export] querying ACK Success site-transfer keys + module statuses…')
    const { rows } = await client.query(SQL)
    await client.query('rollback').catch(() => {})
    console.error(`[export] ${rows.length} rows in ${Date.now() - t0} ms`)

    const columns = [
      { key: 'system_key', header: 'System Key', width: 22 },
      { key: 'vendor_code', header: 'Vendor Code', width: 14 },
      { key: 'vendor_name', header: 'Vendor Name', width: 28 },
      { key: 'site_transfer_status', header: 'Site Transfer Status', width: 18 },
      { key: 'site_transfer_lines', header: 'Site Transfer Lines', width: 16 },
      { key: 'site_transfer_ack_success_lines', header: 'Site Transfer ACK Success Lines', width: 22 },
      { key: 'site_transfer_amount_idr', header: 'Site Transfer Amount (IDR)', width: 22 },
      { key: 'site_transfer_modified', header: 'Site Transfer Modified', width: 14 },
      { key: 'mps_status', header: 'MPS Status', width: 28 },
      { key: 'baseline_status', header: 'Baseline Status', width: 22 },
      { key: 'baseline_id', header: 'Baseline ID', width: 14 },
      { key: 'caf_no', header: 'CAF No (latest)', width: 16 },
      { key: 'caf_status', header: 'CAF Status (latest)', width: 28 },
      { key: 'cr_number', header: 'CR Relocation No (latest)', width: 18 },
      { key: 'cr_relocation_status', header: 'CR Relocation Status', width: 28 },
      { key: 'matc_status', header: 'MATC / BABT Status', width: 18 },
      { key: 'patp_acceptance_number', header: 'PATP Acceptance No', width: 22 },
      { key: 'patp_status', header: 'PATP Status', width: 42 },
      { key: 'fatp_acceptance_number', header: 'FATP Acceptance No', width: 22 },
      { key: 'fatp_status', header: 'FATP Status', width: 42 },
      { key: 'endorse_number', header: 'Endorsement No', width: 18 },
      { key: 'endorsement_status', header: 'Endorsement Status', width: 18 },
      { key: 'cac_status', header: 'CAC / BAUT Status', width: 18 },
    ]

    const legend = [
      ['Field', 'Meaning'],
      ['Scope', 'Same as Sanitation Report: PO sync_source sap-fusion / fusion'],
      ['Site Transfer filter', 'INTINV-007 material lines; ACK Success = all transfer lines ACK SUCCESS (dashboard rule)'],
      ['Row count expected', 'Matches Site Transfer card "ACK Success" count (all vendors, all dates)'],
      ['MPS / Baseline / …', 'Latest or priority status for that system key (same card rules where applicable)'],
      ['CAF / CR', 'Latest document touching the system key (one row per SK)'],
      ['Empty cell', 'No document / not in that module universe for the system key'],
      ['Generated at (UTC)', new Date().toISOString()],
      ['Row count', String(rows.length)],
    ]

    mkdirSync(OUT_DIR, { recursive: true })
    const stamp = new Date().toISOString().replace(/[:T]/g, '').slice(0, 13)
    const outPath = join(OUT_DIR, `site-transfer-ack-success-${stamp}.xlsx`)

    const wb = XLSX.utils.book_new()
    const dataSheet = sheetFromRows('Site Transfer ACK Success', rows, columns)
    XLSX.utils.book_append_sheet(wb, dataSheet.ws, dataSheet.name)
    const legendWs = XLSX.utils.aoa_to_sheet(legend)
    legendWs['!cols'] = [{ wch: 22 }, { wch: 90 }]
    XLSX.utils.book_append_sheet(wb, legendWs, 'Legend')

    // Summary pivot-ish counts for module fill rates
    const filled = (key) => rows.filter((r) => r[key] != null && String(r[key]).trim() !== '').length
    const summary = [
      ['Metric', 'Count'],
      ['ACK Success system keys', rows.length],
      ['With MPS status', filled('mps_status')],
      ['With Baseline', filled('baseline_status')],
      ['With CAF', filled('caf_status')],
      ['With CR Relocation', filled('cr_relocation_status')],
      ['With MATC', filled('matc_status')],
      ['With PATP', filled('patp_status')],
      ['With FATP', filled('fatp_status')],
      ['With Endorsement', filled('endorsement_status')],
      ['With CAC', filled('cac_status')],
      ['Total Site Transfer Amount IDR', rows.reduce((s, r) => s + Number(r.site_transfer_amount_idr || 0), 0)],
    ]
    const sumWs = XLSX.utils.aoa_to_sheet(summary)
    sumWs['!cols'] = [{ wch: 36 }, { wch: 22 }]
    XLSX.utils.book_append_sheet(wb, sumWs, 'Summary')

    XLSX.writeFile(wb, outPath)
    // Also write a tiny sidecar for quick check
    writeFileSync(
      join(OUT_DIR, `site-transfer-ack-success-${stamp}.meta.json`),
      JSON.stringify({ rows: rows.length, path: outPath, ms: Date.now() - t0 }, null, 2),
    )
    console.log(outPath)
    console.error(`[export] done: ${rows.length} rows → ${outPath}`)
  } finally {
    await client.end()
  }
}

main().catch((e) => {
  console.error('[export] FAILED:', e.message)
  process.exit(1)
})
