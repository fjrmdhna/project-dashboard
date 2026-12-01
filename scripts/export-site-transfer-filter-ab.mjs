#!/usr/bin/env node
/**
 * Site Transfer filter A + B, run in parts (fail-fast).
 *
 * A = findMosReadyUnexportedKeys (no 1000 cap).
 * B = computeSiteTransfers + GATE-06 + already-exported + ACK-005.
 * A system key PASSES B only if EVERY needy line passes.
 *
 * Usage:
 *   node scripts/export-site-transfer-filter-ab.mjs
 *
 * Writes:
 *   exports/st-filter-ab/partN-summary.json
 *   exports/site-transfer-filter-ab-YYYYMMDD-HHmm.xlsx
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import * as XLSX from 'xlsx'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const OUT_DIR = join(ROOT, 'exports')
const CKPT_DIR = join(OUT_DIR, 'st-filter-ab')
const NUM_RE = "'^-{0,1}[0-9]+([.][0-9]+){0,1}$'"
const DEAD_STATUS = '12,13,14,15,16,17,31'
const LINE_KEY = `COALESCE(mm.line_subline_normalized, ltrim(REGEXP_REPLACE(mm.line_subline, '[.]0$', ''), '0'))`
const MOVE_QTY = `CASE
  WHEN NULLIF(BTRIM(COALESCE(mm.service_number, '')), '') IS NOT NULL
    OR (NULLIF(BTRIM(COALESCE(mm.posubserviceline, '')), '') IS NOT NULL AND BTRIM(COALESCE(mm.posubserviceline, '')) <> '0')
  THEN CASE WHEN mm.quantity_in_unit_of_entry ~ ${NUM_RE} THEN mm.quantity_in_unit_of_entry::numeric END
  ELSE mm.qty
END`
const PROJECT_OF = (expr) =>
  `array_to_string((string_to_array(regexp_replace(btrim(${expr}), '^Bulk\\.', '', 'i'), '.'))[1:4], '.')`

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
  const paths = [
    join(ROOT, 'scripts', 'data', 'po-auc-migration-sk.json'),
    join(ROOT, '..', 'PMIS Code', 'be-pmis-aj-production', 'modules', 'oracle-fusion', 'po-auc-migration-sk.json'),
  ]
  for (const p of paths) {
    if (!existsSync(p)) continue
    try {
      const keys = JSON.parse(readFileSync(p, 'utf8'))
      if (!Array.isArray(keys) || !keys.length) continue
      return keys.map((k) => `'${String(k).replace(/'/g, "''")}'`).join(',')
    } catch { /* next */ }
  }
  return null
}

function stampNow() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`
}

function saveCkpt(name, payload) {
  mkdirSync(CKPT_DIR, { recursive: true })
  const path = join(CKPT_DIR, `${name}.json`)
  writeFileSync(path, JSON.stringify(payload, null, 2))
  console.log(`[ckpt] ${path}`)
}

async function timed(label, fn) {
  const t0 = Date.now()
  console.log(`[${label}] start`)
  const out = await fn()
  console.log(`[${label}] done ${Date.now() - t0} ms`)
  return out
}

const PART1_SQL = `
with mig_sk as materialized (
  select unnest(ARRAY[${loadMigrationLit() || "''"}]::text[]) as sk
  ${loadMigrationLit() ? '' : 'where false'}
),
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
  select distinct
    m.system_key sk, m.po, nullif(trim(m.mps_id),'') mps_id,
    trim(m.material_line_item) li, trim(m.destination_subtask) dest,
    trim(m.current_subtask) cur,
    nullif(trim(m.transaction_id),'') txn_id,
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
)
select mm.sk, mm.po, mm.li, mm.mps_id, mm.vc, mm.qty, mm.dest, mm.cur, mm.txn_id, mm.mos_af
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
`

function failSql(reason, predicate) {
  return `
update st_lines l
set reasons = coalesce(l.reasons, '{}'::text[]) || array['${reason}']::text[],
    ok = false
where l.ok and (${predicate})
`
}

async function counts(client, extra = '') {
  const { rows } = await client.query(`
    select
      count(*)::int as lines,
      count(*) filter (where ok)::int as ok_lines,
      count(distinct sk)::int as sk,
      count(distinct sk) filter (where ok)::int as ok_sk_any_line,
      (select count(*) from (
        select sk from st_lines group by sk having bool_and(ok)
      ) x)::int as ok_sk_all_lines
    from st_lines
    ${extra}
  `)
  return rows[0]
}

async function main() {
  mkdirSync(CKPT_DIR, { recursive: true })
  const client = new pg.Client({
    connectionString: readCredentialUrl(),
    statement_timeout: 900_000,
  })
  await client.connect()
  const runStarted = Date.now()
  const summaries = []

  try {
    await timed('part1', async () => {
      await client.query(`
        drop table if exists st_lines;
        create temp table st_lines as
        select sk, po, li, mps_id, vc, qty, dest, cur, txn_id, mos_af,
          '{}'::text[] as reasons, true as ok
        from (${PART1_SQL}) q;
        create index on st_lines (sk);
        create index on st_lines (po, li);
        create index on st_lines (ok);
      `)
    })
    const p1 = await counts(client)
    console.log('[part1]', p1)
    saveCkpt('part1-summary', { part: 1, name: 'Filter A universe', ...p1 })
    summaries.push({ part: 1, name: 'Filter A (queue / Not Sent)', ...p1 })

    await timed('part2', async () => {
      await client.query(`
        create temp table st_i007 as
        select distinct on (po_number, btrim(line_subline))
          po_number as po, btrim(line_subline) as li,
          nullif(btrim(mat_serv_number),'') as mat,
          nullif(btrim(mat_type),'') as mat_type,
          nullif(btrim(wbs_element),'') as wbs,
          nullif(btrim(inventory_organization),'') as org
        from oracle_fusion_intpur_007_interface
        where po_number in (select distinct po from st_lines)
        order by po_number, btrim(line_subline), id desc;

        create temp table st_po_src as
        select po_number as po,
          bool_or(sync_source = 'sap-fusion') as is_mig,
          bool_or(sync_source in ('fusion','sap-fusion')) as has_fusion
        from transaction_po
        where po_number in (select distinct po from st_lines)
        group by po_number;

        create temp table st_fusion_line as
        select distinct po_number as po, btrim(line_subline) as li
        from transaction_po
        where po_number in (select distinct po from st_lines)
          and sync_source in ('fusion','sap-fusion');

        create temp table st_exported as
        select distinct nullif(trim(mps_id),'') as mps_id, trim(po) as po, trim(material_line_item) as li
        from oracle_fusion_intinv_007_interface
        where (record_status is null or record_status <> 'ERROR')
          and nullif(trim(mps_id),'') is not null
          and trim(po) in (select distinct po from st_lines);

        create temp table st_ppm002_id as
        select distinct btrim(receipt_number) as rn,
          split_part(btrim(receipt_number), '_', 1) as head
        from oracle_fusion_intppm_002_interface
        where receipt_number is not null;

        create temp table st_ppm002_po as
        select distinct btrim(po_number) as po
        from oracle_fusion_intppm_002_interface
        where po_number is not null;

        create temp table st_ack005 as
        select distinct trim(x.po) as po, trim(i5.line_item) as li
        from oracle_fusion_intinv_005_interface i5
        join oracle_fusion_intinv_005_ack a5 on a5.interface_id_ref = i5.id
        join lateral unnest(string_to_array(trim(i5.po_numbers), ',')) as x(po) on true
        where i5.file_type = 'goods_receipt'
          and a5.ack_status = 'SUCCESS'
          and trim(x.po) in (select distinct po from st_lines);

        create index on st_i007 (po, li);
        create index on st_fusion_line (po, li);
        create index on st_exported (mps_id, po, li);
        create index on st_ppm002_id (rn);
        create index on st_ppm002_id (head);
        create index on st_ppm002_po (po);
        create index on st_ack005 (po, li);
        create index on st_po_src (po);
      `)

      await client.query(failSql('nothing mapped', 'l.qty is null or l.qty <= 0'))
      await client.query(`
        update st_lines l
        set reasons = coalesce(l.reasons, '{}'::text[]) || array['SAP source line']::text[],
            ok = false
        where l.ok
          and not exists (select 1 from st_fusion_line f where f.po = l.po and f.li = l.li)
      `)
      await client.query(`
        update st_lines l
        set reasons = coalesce(l.reasons, '{}'::text[]) || array['unknown material']::text[],
            ok = false
        from st_i007 i
        where l.ok and i.po = l.po and i.li = l.li and i.mat is null
      `)
      await client.query(`
        update st_lines l
        set reasons = coalesce(l.reasons, '{}'::text[]) || array['unknown material']::text[],
            ok = false
        where l.ok
          and not exists (select 1 from st_i007 i where i.po = l.po and i.li = l.li)
      `)
      await client.query(`
        delete from st_lines l
        using st_i007 i
        where i.po = l.po and i.li = l.li
          and (btrim(coalesce(i.mat,'')) like '4%' or btrim(coalesce(i.mat_type,'')) ilike 'y%')
      `)
      await client.query(`
        update st_lines l
        set reasons = coalesce(l.reasons, '{}'::text[]) || array['already exported']::text[],
            ok = false
        where l.ok and l.mps_id is not null
          and exists (
            select 1 from st_exported e
            where e.mps_id = l.mps_id and e.po = trim(l.po) and e.li = l.li
          )
      `)
      await client.query(`
        update st_lines l
        set reasons = coalesce(l.reasons, '{}'::text[]) || array['PO line already in INTPPM-002']::text[],
            ok = false
        where l.ok and l.mps_id is not null
          and exists (
            select 1 from st_ppm002_id p
            where p.rn = l.mps_id or p.head = l.mps_id
          )
      `)
      await client.query(`
        update st_lines l
        set reasons = coalesce(l.reasons, '{}'::text[]) || array['PO line already in INTPPM-002']::text[],
            ok = false
        where l.ok and (l.mps_id is null or l.mps_id = '')
          and exists (select 1 from st_ppm002_po p where p.po = trim(l.po))
      `)
      await client.query(`
        update st_lines l
        set reasons = coalesce(l.reasons, '{}'::text[]) || array['INTINV-005 ACK missing']::text[],
            ok = false
        where l.ok
          and not exists (select 1 from st_po_src s where s.po = l.po and s.is_mig)
          and not exists (select 1 from st_ack005 a where a.po = trim(l.po) and a.li = l.li)
      `)
    })
    const p2 = await counts(client)
    console.log('[part2]', p2)
    saveCkpt('part2-summary', { part: 2, name: 'Filter B cheap gates', ...p2 })
    summaries.push({ part: 2, name: 'Filter B cheap (mapped/service/SAP/exported/GATE-06/ACK-005)', ...p2 })

    await timed('part3', async () => {
      await client.query(`
        create temp table st_po_qty as
        select po_number as po, line_subline as li, max(
          case when quantity ~ ${NUM_RE} then quantity::numeric else 0 end
        ) as po_qty
        from transaction_po
        where po_number in (select distinct po from st_lines where ok)
        group by 1,2;
        create index on st_po_qty (po, li);

        create temp table st_fusion_gr_line as
        select po, li, sum(qty) as fusion_gr
        from (
          select m.po, trim(m.material_line_item) li, max(m.quantity_gr) as qty
          from mapping_systemkey_po m
          where m.po in (select distinct po from st_lines where ok)
            and m.ba_no is not null
          group by m.po, trim(m.material_line_item), m.ba_no
        ) x
        group by 1,2;

        create temp table st_fusion_gr_sk as
        select system_key as sk, po, trim(material_line_item) as li,
          sum(coalesce(quantity_gr, 0)) as fusion_gr
        from mapping_systemkey_po
        where po in (select distinct po from st_lines where ok)
          and (status_id is null or status_id not in (${DEAD_STATUS}))
        group by 1,2,3;

        create temp table st_sap as
        select mm.po_number as po, ${LINE_KEY} as li,
          coalesce(sum(case when mm.movement_type = '101' then ${MOVE_QTY}
                            when mm.movement_type = '102' then -${MOVE_QTY} else 0 end), 0) as sap_gr,
          coalesce(sum(case when mm.movement_type = '281' then ${MOVE_QTY}
                            when mm.movement_type = '282' then -${MOVE_QTY} else 0 end), 0) as sap_gi
        from material_movements mm
        where mm.po_number in (select distinct po from st_lines where ok)
        group by 1,2;
        create index on st_fusion_gr_line (po, li);
        create index on st_fusion_gr_sk (sk, po, li);
        create index on st_sap (po, li);
      `)
      await client.query(`
        update st_lines l
        set reasons = coalesce(l.reasons, '{}'::text[]) || array['GR exceeds PO quantity']::text[],
            ok = false
        from st_po_qty pq
        left join st_fusion_gr_line fg on fg.po = pq.po and fg.li = pq.li
        left join st_sap sap on sap.po = pq.po and sap.li = pq.li
        where l.ok and pq.po = l.po and pq.li = l.li
          and pq.po_qty is not null
          and (coalesce(sap.sap_gr,0) + coalesce(fg.fusion_gr,0)) > pq.po_qty
      `)
      await client.query(`
        update st_lines l
        set reasons = coalesce(l.reasons, '{}'::text[]) || array['quantity exceeds GR']::text[],
            ok = false
        from st_fusion_gr_sk fg
        left join st_sap sap on sap.po = fg.po and sap.li = fg.li
        left join st_po_qty pq on pq.po = fg.po and pq.li = fg.li
        where l.ok and fg.sk = l.sk and fg.po = l.po and fg.li = l.li
          and coalesce(l.qty,0) > least(
            coalesce(nullif(pq.po_qty,0), coalesce(fg.fusion_gr,0) + coalesce(sap.sap_gr,0)),
            coalesce(fg.fusion_gr,0) + coalesce(sap.sap_gr,0)
          )
      `)
      await client.query(`
        update st_lines l
        set reasons = coalesce(l.reasons, '{}'::text[]) || array['quantity exceeds GR']::text[],
            ok = false
        where l.ok
          and not exists (
            select 1 from st_fusion_gr_sk fg
            where fg.sk = l.sk and fg.po = l.po and fg.li = l.li and fg.fusion_gr > 0
          )
          and not exists (
            select 1 from st_sap sap where sap.po = l.po and sap.li = l.li and sap.sap_gr > 0
          )
          and coalesce(l.qty,0) > 0
      `)
    })
    const p3 = await counts(client)
    console.log('[part3]', p3)
    saveCkpt('part3-summary', { part: 3, name: 'Filter B qty', ...p3 })
    summaries.push({ part: 3, name: 'Filter B qty (GR vs PO, mapping vs GR)', ...p3 })

    await timed('part4', async () => {
      await client.query(`
        create temp table st_ack006 as
        select distinct i6.system_key as sk, trim(i6.po) as po, trim(i6.material_line_item) as li
        from oracle_fusion_intinv_006_interface i6
        join oracle_fusion_intinv_006_ack a6 on a6.interface_id_ref = i6.id and a6.ack_status = 'SUCCESS'
        where i6.system_key in (select distinct sk from st_lines where ok);

        create temp table st_patp_claim as
        select la.system_key as sk, trim(ma.po_number) as po, trim(ma.line_item) as li,
          case
            when la.status ilike 'Acceptance Fully Approved%' then 'CONSUMED'
            when la.status ilike '%reject%' then 'RELEASED'
            else 'LOCKED'
          end as cls,
          coalesce(
            case when nullif(btrim(ma.mapping_po_sk_quantity), '') ~ ${NUM_RE}
              then nullif(btrim(ma.mapping_po_sk_quantity), '')::numeric end,
            case when ma.quantity_netgear ~ ${NUM_RE} then ma.quantity_netgear::numeric end
          ) as qty
        from material_acceptance ma
        join list_acceptance la on la.acceptance_number = ma.acceptance_number
        where la.system_key in (select distinct sk from st_lines where ok)
          and not (btrim(coalesce(ma.material_number,'')) like '4%');
        create index on st_ack006 (sk, po, li);
        create index on st_patp_claim (sk, po, li);

        create temp table st_claim_agg as
        select c.sk, c.po, c.li,
          coalesce(sum(c.qty) filter (
            where c.cls = 'LOCKED'
               or (c.cls = 'CONSUMED' and not exists (
                 select 1 from st_ack006 a where a.sk = c.sk and a.po = c.po and a.li = c.li
               ))
          ), 0) as on_approval,
          coalesce(sum(c.qty) filter (
            where c.cls = 'CONSUMED' and exists (
              select 1 from st_ack006 a where a.sk = c.sk and a.po = c.po and a.li = c.li
            )
          ), 0) as issued
        from st_patp_claim c
        group by 1,2,3;
        create index on st_claim_agg (sk, po, li);
      `)
      await client.query(`
        create temp table st_gi as
        select l.sk, l.po, l.li,
          greatest(0,
            coalesce(fg.fusion_gr, 0) + coalesce(sap.sap_gr, 0)
            - coalesce(ca.on_approval, 0) - coalesce(ca.issued, 0)
          ) as gi_avail
        from st_lines l
        left join st_fusion_gr_sk fg on fg.sk = l.sk and fg.po = l.po and fg.li = l.li
        left join st_sap sap on sap.po = l.po and sap.li = l.li
        left join st_claim_agg ca on ca.sk = l.sk and ca.po = trim(l.po) and ca.li = l.li
        where l.ok;
        create index on st_gi (sk, po, li);

        update st_lines l
        set reasons = coalesce(l.reasons, '{}'::text[]) || array['no GI available']::text[],
            ok = false
        from st_gi g
        where l.ok and g.sk = l.sk and g.po = l.po and g.li = l.li
          and not (g.gi_avail > 0)
      `)
    })
    const p4 = await counts(client)
    console.log('[part4]', p4)
    saveCkpt('part4-summary', { part: 4, name: 'Filter B GI', ...p4 })
    summaries.push({ part: 4, name: 'Filter B GI available (system-key scope)', ...p4 })

    await timed('part5', async () => {
      await client.query(`
        create temp table st_site as
        select distinct on (system_key) system_key as sk, nullif(btrim(site_id),'') as site_id
        from sitelist_mt
        where system_key in (select distinct sk from st_lines where ok)
        order by system_key;

        create temp table st_i016_bulk as
        select distinct on (bulk_po_number, btrim(bulk_po_line_number))
          bulk_po_number as po, btrim(bulk_po_line_number) as li,
          task_number as task, project_number as project, material_service_number as msn
        from oracle_fusion_intpur_016_interface
        where bulk_po_number in (select distinct po from st_lines where ok)
          and bulk_po_line_number not like '%,%'
          and task_number ~* '^Bulk\\.'
        order by bulk_po_number, btrim(bulk_po_line_number), id desc;

        create temp table st_ppm as
        select distinct on (btrim(wbs_element))
          btrim(wbs_element) as wbs, project_number as project
        from oracle_fusion_intppm_001_interface
        where wbs_element is not null
          and (
            btrim(wbs_element) in (select dest from st_lines where ok)
            or btrim(wbs_element) in (select cur from st_lines where ok)
          )
        order by btrim(wbs_element), id desc;

        create temp table st_dest_org as
        select x.sk, x.dest,
          coalesce(
            (select i.inventory_organization
             from mapping_systemkey_po m
             join oracle_fusion_intpur_007_interface i on i.po_number = m.po
             where m.system_key = x.sk and i.inventory_organization is not null
               and ${PROJECT_OF('i.wbs_element')} = ${PROJECT_OF('x.dest')}
             limit 1),
            (select min(i.inventory_organization)
             from mapping_systemkey_po m
             join oracle_fusion_intpur_007_interface i on i.po_number = m.po
             where m.system_key = x.sk and i.inventory_organization is not null
             having count(distinct i.inventory_organization) = 1)
          ) as dest_org
        from (select distinct sk, dest from st_lines where ok) x;
        create index on st_site (sk);
        create index on st_i016_bulk (po, li);
        create index on st_ppm (wbs);
        create index on st_dest_org (sk, dest);
      `)

      await client.query(`
        update st_lines l
        set reasons = coalesce(l.reasons, '{}'::text[]) || array[
          'missing: ' || concat_ws(', ',
            case when nullif(l.cur,'') is null then 'sourceTask' end,
            case when nullif(l.dest,'') is null then 'destTask' end,
            case when nullif(l.txn_id,'') is null then 'transactionId' end,
            case when not exists (
              select 1 from st_i007 i where i.po = l.po and i.org is not null
            ) then 'orgName' end,
            case when nullif(l.mps_id,'') is null then 'mpsId' end,
            case when not exists (
              select 1 from st_dest_org d where d.sk = l.sk and d.dest = l.dest and nullif(d.dest_org,'') is not null
            ) then 'destOrg' end,
            case
              when exists (
                select 1 from st_i007 i where i.po = l.po and i.li = l.li and i.wbs ~* '^Bulk\\.'
              ) and not exists (
                select 1 from st_i016_bulk i16 where i16.po = l.po and i16.li = l.li and i16.project is not null
              ) and not exists (
                select 1 from st_ppm p where p.wbs = l.cur and p.project is not null
              ) then 'invProject'
              when not exists (
                select 1 from st_i007 i where i.po = l.po and i.li = l.li and i.wbs ~* '^Bulk\\.'
              ) and not exists (
                select 1 from st_i016_bulk b where b.po = l.po and b.li = l.li
              ) and not exists (
                select 1 from st_ppm p where p.wbs = l.cur and p.project is not null
              ) then 'invProject'
            end,
            case when not exists (
              select 1 from st_ppm p where p.wbs = l.dest and p.project is not null
            ) and not exists (
              select 1 from st_i016_bulk i16 where i16.po = l.po and i16.li = l.li and i16.project is not null
            ) then 'destProject' end
          )
        ]::text[],
            ok = false
        where l.ok and (
          nullif(l.cur,'') is null
          or nullif(l.dest,'') is null
          or nullif(l.txn_id,'') is null
          or not exists (select 1 from st_i007 i where i.po = l.po and i.org is not null)
          or nullif(l.mps_id,'') is null
          or not exists (
            select 1 from st_dest_org d where d.sk = l.sk and d.dest = l.dest and nullif(d.dest_org,'') is not null
          )
          or (
            exists (select 1 from st_i007 i where i.po = l.po and i.li = l.li and i.wbs ~* '^Bulk\\.')
            and not exists (select 1 from st_i016_bulk i16 where i16.po = l.po and i16.li = l.li and i16.project is not null)
            and not exists (select 1 from st_ppm p where p.wbs = l.cur and p.project is not null)
          )
          or (
            not exists (select 1 from st_i007 i where i.po = l.po and i.li = l.li and i.wbs ~* '^Bulk\\.')
            and not exists (select 1 from st_i016_bulk b where b.po = l.po and b.li = l.li)
            and not exists (select 1 from st_ppm p where p.wbs = l.cur and p.project is not null)
          )
          or (
            not exists (select 1 from st_ppm p where p.wbs = l.dest and p.project is not null)
            and not exists (select 1 from st_i016_bulk i16 where i16.po = l.po and i16.li = l.li and i16.project is not null)
          )
        )
      `)
      await client.query(`
        update st_lines l
        set reasons = array_remove(l.reasons, 'missing: ')
        where not l.ok and 'missing: ' = any(l.reasons)
      `)
    })
    const p5 = await counts(client)
    console.log('[part5]', p5)
    saveCkpt('part5-summary', { part: 5, name: 'Filter B resolve fields', ...p5 })
    summaries.push({ part: 5, name: 'Filter B resolve required fields', ...p5 })

    const { rows: skRows } = await timed('rollup', () => client.query(`
      select
        sk,
        max(vc) as vendor_code,
        max(mos_af) as mos_af,
        count(*)::int as needy_lines,
        count(*) filter (where ok)::int as pass_lines,
        bool_and(ok) as passed,
        array_to_string(array(
          select distinct r
          from st_lines x, unnest(x.reasons) r
          where x.sk = s.sk and r is not null and r <> '' and r <> 'missing: '
          order by 1
        ), ' | ') as fail_reasons
      from st_lines s
      group by sk
      order by bool_and(ok) desc, sk
    `))

    const { rows: lineRows } = await client.query(`
      select sk, po, li, mps_id, vc, qty, dest, ok,
        array_to_string(array(
          select r from unnest(reasons) r
          where r is not null and r <> '' and r <> 'missing: '
        ), ' | ') as fail_reasons
      from st_lines
      order by sk, po, li
    `)

    const passSk = skRows.filter((r) => r.passed)
    const failSk = skRows.filter((r) => !r.passed)
    const reasonCount = {}
    for (const r of failSk) {
      const bits = String(r.fail_reasons || '').split(' | ').filter(Boolean)
      for (const b of bits) reasonCount[b] = (reasonCount[b] || 0) + 1
    }

    const generatedAt = new Date().toISOString()
    mkdirSync(OUT_DIR, { recursive: true })
    const outPath = join(OUT_DIR, `site-transfer-filter-ab-${stampNow()}.xlsx`)
    const wb = XLSX.utils.book_new()

    const summaryAoA = [
      ['Field', 'Value'],
      ['Generated at', generatedAt],
      ['Duration ms', Date.now() - runStarted],
      ['Pass rule', 'System key passes B only if ALL needy lines pass'],
      ['Filter A system keys', p1.sk],
      ['Filter A needy lines', p1.lines],
      ['Pass A+B system keys', passSk.length],
      ['Fail B system keys', failSk.length],
      [],
      ['Part', 'OK lines', 'OK SK (all lines)', 'Lines', 'SK'],
      ...summaries.map((s) => [s.name, s.ok_lines, s.ok_sk_all_lines, s.lines, s.sk]),
      [],
      ['Fail reason (SK count; a key may have several)', 'System keys'],
      ...Object.entries(reasonCount).sort((a, b) => b[1] - a[1]).map(([k, n]) => [k, n]),
    ]
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(summaryAoA), 'Summary')

    const passSheet = [
      ['System Key', 'Vendor Code', 'MOS AF', 'Needy Lines'],
      ...passSk.map((r) => [r.sk, r.vendor_code || '', r.mos_af || '', r.needy_lines]),
    ]
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(passSheet), 'Pass')

    const failSheet = [
      ['System Key', 'Vendor Code', 'MOS AF', 'Needy Lines', 'Pass Lines', 'Fail Reasons'],
      ...failSk.map((r) => [r.sk, r.vendor_code || '', r.mos_af || '', r.needy_lines, r.pass_lines, r.fail_reasons || '']),
    ]
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(failSheet), 'Fail')

    const lineSheet = [
      ['System Key', 'PO', 'Line', 'MPS ID', 'Vendor Code', 'Qty Mapping', 'Destination', 'Line Pass', 'Fail Reasons'],
      ...lineRows.map((r) => [
        r.sk, r.po, r.li, r.mps_id || '', r.vc || '', Number(r.qty || 0),
        r.dest || '', r.ok ? 'Y' : 'N', r.fail_reasons || '',
      ]),
    ]
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(lineSheet), 'Lines')

    const notes = XLSX.utils.aoa_to_sheet([
      ['Field', 'Value'],
      ['Filter A', 'Same as sanitation Not Sent / findMosReadyUnexportedKeys (no 1000 cap). ALL moving mapping rows count, not latest-only.'],
      ['Filter B cheap', 'nothing mapped, SAP source, unknown material, already exported, GATE-06 INTPPM-002, INTINV-005 ACK missing (sap-fusion bypass). Service lines are omitted from this Excel.'],
      ['Filter B qty', 'GR exceeds PO (SAP+Fusion vs PO qty); mapping qty exceeds effective GR (Fusion SK + SAP, capped at PO qty)'],
      ['Filter B GI', 'no GI available = GR − PATP on-approval − PATP issued (006 ACK SUCCESS), system-key scope'],
      ['Filter B resolve', 'required: sourceTask, destTask, transactionId, orgName, mpsId, destOrg, invProject, destProject'],
      ['Pass rule', 'ALL remaining needy lines of the system key must pass B (service lines excluded from the file)'],
      ['Connection', 'Direct pg to PMIS — not MCP'],
    ])
    notes['!cols'] = [{ wch: 22 }, { wch: 120 }]
    XLSX.utils.book_append_sheet(wb, notes, 'Notes')

    XLSX.writeFile(wb, outPath)
    console.log(JSON.stringify({
      outPath,
      filterA_sk: p1.sk,
      pass_ab_sk: passSk.length,
      fail_b_sk: failSk.length,
      topReasons: Object.entries(reasonCount).sort((a, b) => b[1] - a[1]).slice(0, 12),
      ms: Date.now() - runStarted,
    }, null, 2))
    console.log(`[export] wrote ${outPath}`)
  } finally {
    await client.end()
  }
}

main().catch((err) => {
  console.error('[export] failed:', err.message)
  if (err.stack) console.error(err.stack.split('\n').slice(0, 8).join('\n'))
  process.exit(1)
})
