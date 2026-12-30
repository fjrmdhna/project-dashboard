#!/usr/bin/env node
/**
 * Sanitation Report snapshot collector v2 (READ-ONLY terhadap PMIS prod).
 *
 * Menjalankan query agregat SELECT per (vendor, status) ke DB PMIS, lalu menyimpan 1 baris JSON
 * ke tabel Supabase VPS `sanitation_report_snapshots`. Filter vendor dilakukan di browser.
 *
 * Sumber koneksi PMIS (pilih salah satu):
 *   - PMIS_DATABASE_URL  -> driver `pg` (VPS / laptop via VPN)
 *   - ../db_credential.txt (postgresql://...) bila env kosong — auto di-load ke PMIS_DATABASE_URL
 *   - (fallback)         -> DBX MCP lokal (dbx-mcp.exe, koneksi "PMIS Prod") — lebih lambat, hindari untuk full run
 *
 * Opsi:
 *   --dry-run         cetak ringkasan JSON, tidak menulis ke Supabase
 *   Scope: PO dengan transaction_po.sync_source 'sap-fusion' / 'fusion' (tanpa batas tanggal).
 *   SANITATION_DAILY_DAYS=N  data lebih tua dari N hari digabung per bulan (default 0 = harian penuh).
 *   --require-vpn     (VPS) keluar diam-diam jika interface tun0 tidak ada
 *
 * Env: NEXT_PUBLIC_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY. Rahasia tidak pernah dicetak.
 */
import { spawn, execSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { collectSiteTransferRows } from './lib/collect-site-transfer.mjs'
import { collectNetgearMpsApprovedRows } from './lib/collect-netgear-mps.mjs'
import { collectPage2MatcGrRows } from './lib/collect-page2-matc-gr.mjs'
import { collectPage2GiRows } from './lib/collect-page2-gi.mjs'
import { collectFusionAllRows } from './lib/collect-fusion-all.mjs'
import { collectPgSharedPipeline } from './lib/collect-pg-pipeline.mjs'
import { normalizeErrorLabel } from './lib/error-normalize.mjs'
import {
  ACCEPTED_SQL,
  FUNNEL_STATUS_PARTIAL,
  GREEN_LINE_SQL,
  IS_BULK_TASK_SQL,
  MOS_DONE_SQL,
  MOS_LINE_SQL,
  MOS_RANK_SQL,
  QTY_SQL,
  SVC_SQL,
  ZERO_QTY_SQL,
} from './lib/page2-rules.mjs'
import { ACK_FILE_SQL, GATE_FAIL_SQL, grServiceAckCteSql } from './lib/fusion-pmis.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
function loadEnvFile(file) {
  if (!existsSync(file)) return
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/)
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '')
  }
}
loadEnvFile(join(ROOT, '.env.local'))
loadEnvFile(join(ROOT, '.sanitation.env'))
loadEnvFile('/opt/project-dashboard/.sanitation.env')
loadEnvFile('/opt/project-dashboard/.env')

/** Prefer PMIS_DATABASE_URL; else sibling ../db_credential.txt (same as export scripts / trigger ps1). */
function resolvePmisDatabaseUrl() {
  if (process.env.PMIS_DATABASE_URL) return process.env.PMIS_DATABASE_URL
  const credPath = join(ROOT, '..', 'db_credential.txt')
  if (!existsSync(credPath)) return ''
  const line = readFileSync(credPath, 'utf8')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l && !l.startsWith('#') && /^postgres(ql)?:\/\//.test(l))
  if (!line) return ''
  const schemeSep = line.indexOf('://')
  const scheme = line.slice(0, schemeSep)
  const rest = line.slice(schemeSep + 3)
  const at = rest.lastIndexOf('@')
  if (at < 0) return ''
  const userInfo = rest.slice(0, at)
  const hostPart = rest.slice(at + 1)
  const colon = userInfo.indexOf(':')
  if (colon < 0) return ''
  return `${scheme}://${encodeURIComponent(userInfo.slice(0, colon))}:${encodeURIComponent(userInfo.slice(colon + 1))}@${hostPart}`
}
if (!process.env.PMIS_DATABASE_URL) {
  const fromFile = resolvePmisDatabaseUrl()
  if (fromFile) process.env.PMIS_DATABASE_URL = fromFile
}

const DRY = process.argv.includes('--dry-run')
// Selalu log progress per query (DBX sekuensial bisa >10 mnt; tanpa log terlihat hang).
const VERBOSE = true
// Boleh dipakai tanpa --dry-run (merge modul lain dari snapshot sebelumnya).
const ONLY = process.env.SANITATION_ONLY ? process.env.SANITATION_ONLY.split(',') : null
const REQUIRE_VPN = process.argv.includes('--require-vpn')
const DBX_PATH = process.env.DBX_MCP_PATH || 'C:\\Users\\ACER\\.dbx\\bin\\dbx-mcp.exe'
const DBX_CONNECTION = process.env.DBX_CONNECTION || 'PMIS Prod'
const PMIS_DB = process.env.PMIS_DB_NAME || 'pmisdb_20261008'
// Default 5 mnt/query ringan; query berat (patp/fusion/cac) default 10 mnt.
// Tes CI set SANITATION_QUERY_TIMEOUT_MS pendek → heavy/connect ikut pendek (jangan floor 600s).
const QUERY_TIMEOUT_MS = Math.max(1, Number(process.env.SANITATION_QUERY_TIMEOUT_MS) || 300_000)
const HEAVY_TIMEOUT_MS = Math.max(
  QUERY_TIMEOUT_MS,
  Number(process.env.SANITATION_HEAVY_TIMEOUT_MS) || (QUERY_TIMEOUT_MS < 60_000 ? QUERY_TIMEOUT_MS : 600_000),
)
const UNKNOWN_VENDOR = 'UNKNOWN'
const UNKNOWN_PT = 'UNKNOWN'

/** true = driver pg (paralel, timeout panjang). false = DBX sekuensial. */
const USE_PG = !!process.env.PMIS_DATABASE_URL
/**
 * Di DBX, patpAll/patpFunnel hampir selalu timeout 60s dan menduplikasi CTE need.
 * Default: skip + inherit dari snapshot lama. Paksa jalan: SANITATION_FORCE_PATP=1.
 */
const SKIP_PATP_ON_DBX = !USE_PG && process.env.SANITATION_FORCE_PATP !== '1'

// Workflow status (MATC/CAC) -> label PMIS
const WF_LABEL = `case wf when 'completed' then 'Fully Approved' when 'in_progress' then 'In Progress'
  when 'rejected' then 'Rejected' else 'No Workflow' end`
const WF_LATEST = (type, key) => `(select w.status from workflow_instances w
  where w.entity_type = '${type}' and w.entity_id = ${key} order by w.version desc, w.id desc limit 1)`
const VENDOR_BY_SYSTEM_KEY = (key) =>
  `(select max(nullif(p.vendor_code,'')) from mapping_systemkey_po p where p.system_key = ${key})`

// ---------- Scope sumber: hanya PO dengan transaction_po.sync_source 'sap-fusion' dan 'fusion' ----------
// Tanpa batas tanggal. Himpunan PO (±15 rb) dan system_key-nya dihitung di dalam DB sebagai CTE materialized (jangan ditarik ke Node:
// DBX hanya 100 baris/query). Entitas yang tersambung ke PO di luar scope (legacy) dikeluarkan sepenuhnya ("takeout").
// Debug (hanya --dry-run): SANITATION_SCOPE_LIMIT=N membatasi scope ke N PO pertama agar uji alur penuh lewat DBX cepat.
const SCOPE_LIMIT = DRY && Number(process.env.SANITATION_SCOPE_LIMIT) > 0 ? ` order by 1 limit ${Math.floor(Number(process.env.SANITATION_SCOPE_LIMIT))}` : ''
const SCOPE_PO_SQL = `select po_number po from transaction_po
    where sync_source = 'fusion' and po_number is not null
    union
    select po_number from transaction_po
    where sync_source = 'sap-fusion' and po_number is not null${SCOPE_LIMIT}`
const CTE_SCOPE = `scope_po as materialized (${SCOPE_PO_SQL}),
  scope_sk as materialized (select distinct system_key sk from mapping_systemkey_po
    where po in (select po from scope_po) and system_key is not null)`
const withScope = (sql) => (/^\s*with\s/i.test(sql) ? sql.replace(/^\s*with\s+/i, `with ${CTE_SCOPE}, `) : `with ${CTE_SCOPE} ${sql}`)
const IN_PO = (col) => `${col} in (select po from scope_po)`

/** PO-AUC migration SKs di-skip scheduler INTINV-007 (ops kit). File lokal = salinan PMIS BE. */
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
      /* coba path berikutnya */
    }
  }
  return 'mig_sk as materialized (select null::text as sk where false),'
}
const MIG_SK_CTE = loadMigrationSkCte()
// caf_detail.system_key bertipe jsonb array: CAF masuk scope bila salah satu system_key-nya ada di scope (di-unnest sekali, hash join).
// Ambil 1 project_type deterministik (min) per caf_no agar 1 CAF tetap 1 hitungan.
const CAF_SCOPE_CTE = `scope_caf as materialized (select d0.caf_no, min(sm.project_type)::text as p from caf_detail d0
    cross join lateral jsonb_array_elements_text(d0.system_key) kk(v)
    join scope_sk s on s.sk = kk.v
    left join sitelist_mt sm on sm.system_key = kk.v
    group by d0.caf_no)`
const IN_SK = (col) => `${col} in (select sk from scope_sk)`
// Scope per BA: punya >=1 PO scope dan tidak punya PO di luar scope. `col` harus ter-qualify (mis. mc.ba_number).
const BA_SCOPE = (table, col) => `${col} in (select x.ba_number from ${table} x where ${IN_PO('x.po_number')})
    and not exists (select 1 from ${table} y where y.ba_number = ${col} and y.po_number is not null and y.po_number not in (select po from scope_po))`
// Tanggal modified. SANITATION_DAILY_DAYS>0: data lebih tua dari N hari digabung per bulan (tanggal = awal bulan) agar payload ringan.
const BUCKET_DAYS = Math.max(0, Number(process.env.SANITATION_DAILY_DAYS) || 0)
const DT = (e) => BUCKET_DAYS > 0
  ? `to_char(case when (${e}) >= current_date - ${BUCKET_DAYS} then (${e})::date else date_trunc('month', ${e})::date end,'YYYY-MM-DD')`
  : `to_char((${e})::date,'YYYY-MM-DD')`

// PATP/FATP: 1 system key = 1 hitungan (unik per jenis). Status = acceptance TERBARU untuk system key itu
// (update_time/create_time, tie-break acceptance_number). Scope = system_key di scope_sk Fusion.
// Funnel Fusion per Fully Approved system key (status terbaru Fully Approved). Kunci sama GR Control PMIS:
//   GI = system_key, GR Service = acceptance_number/ba_reference terbaru SK, Fixed Asset = receipt_number (strip _N).
// ACK dari tabel ack terbaru; GATE_FILTERED tidak dihitung terkirim.
// Rp PATP = Current Realisation per (acceptance terbaru, system key): qty x net_price IDR line ber-PO.
const NUM_RE = "'^-{0,1}[0-9]+([.][0-9]+){0,1}$'"
/** Status id mapping yang diabaikan saat agregat Fusion GR (selaras Filter B PMIS). */
const ST_DEAD = '12,13,14,15,16,17,31'
const ST_LINE_KEY = `COALESCE(mm.line_subline_normalized, ltrim(REGEXP_REPLACE(mm.line_subline, '[.]0$', ''), '0'))`
const ST_MOVE_QTY = `CASE
  WHEN NULLIF(BTRIM(COALESCE(mm.service_number, '')), '') IS NOT NULL
    OR (NULLIF(BTRIM(COALESCE(mm.posubserviceline, '')), '') IS NOT NULL AND BTRIM(COALESCE(mm.posubserviceline, '')) <> '0')
  THEN CASE WHEN mm.quantity_in_unit_of_entry ~ ${NUM_RE} THEN mm.quantity_in_unit_of_entry::numeric END
  ELSE mm.qty
END`
const ST_PROJECT_OF = (expr) =>
  `array_to_string((string_to_array(regexp_replace(btrim(${expr}), '^Bulk\\.', '', 'i'), '.'))[1:4], '.')`

// Status ACK funnel dari agregat hash-join (bukan lateral per system key).
const FUNNEL_STATUS = FUNNEL_STATUS_PARTIAL

// Page 2 fusion valuation still uses the older service test so send totals stay unchanged.
const IS_SVC = (a) => `(coalesce(${a}.material_type,'') ilike 'Y%' or coalesce(${a}.material_type,'') = 'Network Service' or coalesce(${a}.material_type,'') ilike '%Svc%')`
// Page 1 material/service split follows the PMIS service-line rule.
const PAGE1_SVC = SVC_SQL
// One system key, one MPS status. Mixed lines keep the earliest unfinished mapping status.
const MPS_LINE_STATUS = (alias) => `(array_agg(${alias}.status_id order by
  case
    when ${alias}.status_id in (12, 13, 14, 15, 31) then 0
    when ${alias}.status_id between 3 and 6 then 1
    when ${alias}.status_id = 7 then 2
    when ${alias}.status_id = 8 then 3
    when ${alias}.status_id = 9 then 4
    when ${alias}.status_id = 10 then 5
    when ${alias}.status_id = 11 then 6
    else 7
  end,
  ${alias}.status_id
))[1]`

/**
 * Prefiks CTE PATP. withMtSc=true (jalur pg): scope dari list_acceptance + sitelist_mt JSON.
 * withMtSc=false (DBX): hanya list_acceptance — jauh lebih cepat, Reserved tanpa LA bisa kurang ter-cover.
 */
const PATP_BASE_CTE = (withMtSc) => `with tx as materialized (select p.transaction_id, max(p.update_time) ut from mapping_systemkey_po p
          where ${IN_PO('p.po')} and p.transaction_id is not null group by 1),
    okx as materialized (select tx.transaction_id, tx.ut from tx where not exists (select 1 from mapping_systemkey_po q
          where q.transaction_id = tx.transaction_id and q.po is not null and q.po not in (select po from scope_po))),
    m as (select t.mps_transaction_id, max(nullif(t.vendor_code,'')) vc,
          ${DT('greatest(max(t.created_date), max(okx.ut))')} d
        from mps_transaction t join okx on okx.transaction_id = t.mps_transaction_id group by 1),
    sk as materialized (select distinct on (p.system_key) p.system_key, p.transaction_id
        from mapping_systemkey_po p join okx on okx.transaction_id = p.transaction_id
        where p.system_key is not null and p.system_key <> ''
        order by p.system_key, p.update_time desc nulls last, p.transaction_id desc),
    mps_tx as materialized (
      select sk.system_key sk, m.vc v, m.d d from sk join m on m.mps_transaction_id = sk.transaction_id),
    txsk as materialized (select distinct system_key from mapping_systemkey_po
        where transaction_id is not null and transaction_id <> '' and system_key is not null),
    mps_res as materialized (
      select p.system_key sk, max(nullif(p.vendor_code,'')) v, ${DT('max(coalesce(p.update_time, p.create_time))')} d
      from mapping_systemkey_po p
      where p.status_id in (1,2) and ${IN_PO('p.po')} and p.system_key is not null and p.system_key <> ''
        and not exists (select 1 from txsk where txsk.system_key = p.system_key)
      group by p.system_key),
    mps_sk as materialized (select * from mps_tx union all select * from mps_res),
    sm_pt as materialized (
      select sm.system_key, sm.project_type from sitelist_mt sm
      where sm.system_key in (select sk from mps_sk)),
    ${withMtSc ? `mt_sc as materialized (
      select sm.system_key, nullif(btrim(sm.content_column -> 0 ->> 'scope_category'), '') as scope_category
      from sitelist_mt sm
      where sm.system_key in (select sk from mps_sk)
        and nullif(btrim(sm.content_column -> 0 ->> 'scope_category'), '') is not null),` : `la_sc as materialized (
      select distinct on (la.system_key) la.system_key, btrim(la.scope_category) as scope_category
      from list_acceptance la
      where la.system_key in (select sk from mps_sk) and coalesce(btrim(la.scope_category), '') <> ''
      order by la.system_key, la.create_time desc nulls last),`}
    mptc_n as materialized (select id, btrim(name) as nm from master_project_type_code),
    msa_n as materialized (select btrim(project_type) pt, btrim(scope_category) sc, fatp, patp from master_scope_acceptance),
    need as materialized (
      select m.sk, m.v, m.d, max(sm.project_type)::text p,
        bool_or(coalesce(msa.fatp, false)) need_fatp,
        bool_or(coalesce(msa.patp, false)) need_patp
      from mps_sk m
      join sm_pt sm on sm.system_key = m.sk
      left join mptc_n mptc on mptc.id = sm.project_type
      ${withMtSc
        ? `left join mt_sc on mt_sc.system_key = m.sk
      left join msa_n msa
        on msa.pt = mptc.nm
       and msa.sc = mt_sc.scope_category`
        : `join la_sc on la_sc.system_key = m.sk
      left join msa_n msa
        on msa.pt = mptc.nm
       and msa.sc = la_sc.scope_category`}
      group by m.sk, m.v, m.d),
    fatp_need as materialized (select sk, v, d, p from need where need_fatp),
    patp_need as materialized (select sk, v, d, p from need where need_patp),
    latest_patp as materialized (
      select p.sk, coalesce(fa.an, p.an) an, p.v, p.d, p.p, coalesce(fa.st, p.st) st
      from (
        select distinct on (la.system_key)
          la.system_key sk, la.acceptance_number an, n.v, n.d, n.p, la.status st
        from list_acceptance la
        join patp_need n on n.sk = la.system_key
        where la.acceptance_number like 'PATP-%'
        order by la.system_key, coalesce(la.update_time, la.create_time) desc nulls last, la.acceptance_number desc) p
      left join lateral (
        select x.acceptance_number an, x.status st
        from list_acceptance x
        where x.system_key = p.sk and x.acceptance_number like 'PATP-%'
          and x.status like 'Acceptance Fully Approved%'
        order by coalesce(x.update_time, x.create_time) desc nulls last, x.acceptance_number desc
        limit 1) fa on true),
    latest_fatp as materialized (
      select distinct on (la.system_key)
        la.system_key sk, la.acceptance_number an, n.v, n.d, n.p, la.status st
      from list_acceptance la
      join fatp_need n on n.sk = la.system_key
      where la.acceptance_number like 'FATP-%'
      order by la.system_key, coalesce(la.update_time, la.create_time) desc nulls last, la.acceptance_number desc)`
// System key MPS (aturan sama dengan card MPS: transaksi scope Fusion tanpa PO legacy, transaksi terbaru per system key).
// nm = jumlah line MATERIAL (bukan service) di transaksi itu; a = Rp hanya line material. System key tanpa line material (service only) tidak dihitung.
// onlyMatc=true membatasi ke system key yang ada di BA MATC (lebih ringan). Berakhir di CTE `val`.
const MPS_SK_VAL = (onlyMatc) => `with tx as materialized (select p.transaction_id, max(p.update_time) ut from mapping_systemkey_po p
          where ${IN_PO('p.po')} and p.transaction_id is not null group by 1),
      okx as materialized (select tx.transaction_id, tx.ut from tx where not exists (select 1 from mapping_systemkey_po q
          where q.transaction_id = tx.transaction_id and q.po is not null and q.po not in (select po from scope_po))),
      sk as materialized (select distinct on (p.system_key) p.system_key, p.transaction_id
        from mapping_systemkey_po p join okx on okx.transaction_id = p.transaction_id
        where p.system_key is not null and p.system_key <> ''${onlyMatc ? ' and p.system_key in (select x.system_key from material_certificate_details x where x.system_key is not null)' : ''}
        order by p.system_key, p.update_time desc nulls last, p.transaction_id desc),
      src as materialized (select sk.system_key, sk.transaction_id, p.quanty_mapping,
          ${PAGE1_SVC('p')} svc, tp.np,
          row_number() over (partition by sk.system_key, sk.transaction_id, p.po, p.material_line_item order by p.id desc) rn
        from sk join mapping_systemkey_po p on p.system_key = sk.system_key and p.transaction_id = sk.transaction_id
        left join lateral (select t.net_price::numeric np from transaction_po t where t.po_number = p.po and t.line_subline = p.material_line_item
            and upper(trim(coalesce(t.currency,''))) = 'IDR' and t.net_price ~ ${NUM_RE}
          order by t.created_at desc, t.id desc limit 1) tp on true),
      val as materialized (select system_key, transaction_id,
          count(*) filter (where not svc) nm,
          sum(case when rn = 1 and not svc and quanty_mapping ~ ${NUM_RE} then quanty_mapping::numeric * np end) a
        from src
        group by 1,2)`

// MATC per unique system key: 1 SK = 1 baris. Status = prioritas workflow lintas semua BA
// (completed > in_progress > rejected > none). Rp (a) = line material MPS (harga PO terbaru, IDR).
const MATC_SK = `select z.sk, z.d, coalesce(v.a, 0) a, z.wf from (
              select b.sk, ${DT('max(b.ts)')} d,
                case when bool_or(w.wf = 'completed') then 'completed'
                     when bool_or(w.wf = 'in_progress') then 'in_progress'
                     when bool_or(w.wf = 'rejected') then 'rejected'
                     else null end wf
              from (
                select mc.ba_number, dd.system_key sk,
                  max(coalesce(mc.updated_date, mc.created_date)) ts
                from material_certificates mc
                join material_certificate_details dd on dd.ba_number = mc.ba_number
                where ${BA_SCOPE('material_certificate_details', 'mc.ba_number')}
                  and dd.system_key is not null and dd.system_key <> ''
                group by mc.ba_number, dd.system_key) b
              left join lateral (select ${WF_LATEST('material_certificates', 'b.ba_number')} wf) w on true
              group by b.sk) z
            join (${MPS_SK_VAL(true)} select system_key, a from val where nm > 0) v on v.system_key = z.sk`

// ---------- Query: semua mengembalikan baris (v = vendor_code, s = status, n = jumlah, x = extra) ----------
/** PATP queries: pg = monolit 1× need CTE; DBX = pecah (atau di-skip). */
const PATP_QUERIES = (() => {
  const base = PATP_BASE_CTE(USE_PG)
  // Of-Y Rp: valuasi MPS/PO (semua line IDR) untuk universe patp_need (tx terbaru + Reserved/Ready).
  const scopeVal = `
    scope_tx as materialized (
      select sk, sum(case when quanty_mapping ~ ${NUM_RE} then quanty_mapping::numeric * np end) a
      from (
        select sk.system_key sk, p.quanty_mapping, tp.np,
          row_number() over (partition by sk.system_key, p.po, p.material_line_item order by p.id desc) rn
      from sk
      join patp_need n on n.sk = sk.system_key
      join mapping_systemkey_po p on p.system_key = sk.system_key and p.transaction_id = sk.transaction_id
      left join lateral (select t.net_price::numeric np from transaction_po t
        where t.po_number = p.po and t.line_subline = p.material_line_item
          and upper(trim(coalesce(t.currency,''))) = 'IDR' and t.net_price ~ ${NUM_RE}
        order by t.created_at desc, t.id desc limit 1) tp on true
      ) x
      where rn = 1
      group by sk),
    scope_res as materialized (
      select sk, sum(case when quanty_mapping ~ ${NUM_RE} then quanty_mapping::numeric * np end) a
      from (
        select p.system_key sk, p.quanty_mapping, tp.np,
          row_number() over (partition by p.system_key, p.po, p.material_line_item order by p.id desc) rn
      from mapping_systemkey_po p
      join patp_need n on n.sk = p.system_key
      left join lateral (select t.net_price::numeric np from transaction_po t
        where t.po_number = p.po and t.line_subline = p.material_line_item
          and upper(trim(coalesce(t.currency,''))) = 'IDR' and t.net_price ~ ${NUM_RE}
        order by t.created_at desc, t.id desc limit 1) tp on true
      where p.status_id in (1,2) and ${IN_PO('p.po')}
        and not exists (select 1 from txsk where txsk.system_key = p.system_key)
      ) x
      where rn = 1
      group by sk),
    scope_val as materialized (
      select sk, a from scope_tx
      union all
      select sk, a from scope_res)`
  const pvLatest = `
    l as materialized (
      select s.acceptance_number, s.po_number, s.line_item, s.mapping_po_sk_quantity
        from service_powo_acceptance s where s.acceptance_number in (select an from latest_patp)
      union all
      select m.acceptance_number, m.po_number, m.line_item, m.mapping_po_sk_quantity
        from material_acceptance m where m.acceptance_number in (select an from latest_patp)),
    mp as materialized (select distinct on (po, material_line_item, system_key) po, material_line_item, system_key, quanty_mapping
      from mapping_systemkey_po where po in (select po_number from l) order by po, material_line_item, system_key, id desc),
    pv as materialized (
      select lp.sk, sum(
          case when l.mapping_po_sk_quantity ~ ${NUM_RE} then least(l.mapping_po_sk_quantity::numeric,
                case when mp.quanty_mapping::text ~ ${NUM_RE} then mp.quanty_mapping::numeric else l.mapping_po_sk_quantity::numeric end) end
          * case when tp.net_price ~ ${NUM_RE} then tp.net_price::numeric end) a
        from latest_patp lp
        join l on l.acceptance_number = lp.an
        join mp on mp.po = l.po_number and mp.material_line_item = l.line_item and mp.system_key = lp.sk
        join lateral (select t.net_price, t.currency from transaction_po t
          where t.po_number = l.po_number and t.line_subline = l.line_item
          order by t.created_at desc, t.id desc limit 1) tp on true
        where upper(trim(coalesce(tp.currency,''))) = 'IDR'
          and ${IN_PO('l.po_number')}
        group by lp.sk)`
  // Funnel Rp = MPS PO mapping (qty x latest IDR net price) scoped ke Fully Approved PATP saja
  // (ringan: hanya SK di `b`). GI = material, GR Service = service, FA = material+service.
  // Card PATP utama tetap pakai pv (Current Realisation acceptance).
  const funnelTail = `
    b as materialized (select sk, an, v, d, p, st from latest_patp where st like 'Acceptance Fully Approved%'),
    mps_funnel_val as materialized (
      select sk.system_key sk,
        coalesce(sum(case when not ${IS_SVC('p')} and p.quanty_mapping ~ ${NUM_RE} then p.quanty_mapping::numeric * tp.np end), 0) a_mat,
        coalesce(sum(case when ${IS_SVC('p')} and p.quanty_mapping ~ ${NUM_RE} then p.quanty_mapping::numeric * tp.np end), 0) a_svc,
        coalesce(sum(case when p.quanty_mapping ~ ${NUM_RE} then p.quanty_mapping::numeric * tp.np end), 0) a_all
      from sk
      join b on b.sk = sk.system_key
      join mapping_systemkey_po p on p.system_key = sk.system_key and p.transaction_id = sk.transaction_id
      left join lateral (select t.net_price::numeric np from transaction_po t
        where t.po_number = p.po and t.line_subline = p.material_line_item
          and upper(trim(coalesce(t.currency,''))) = 'IDR' and t.net_price ~ ${NUM_RE}
        order by t.created_at desc, t.id desc limit 1) tp on true
      group by sk.system_key
      union all
      select p.system_key sk,
        coalesce(sum(case when not ${IS_SVC('p')} and p.quanty_mapping ~ ${NUM_RE} then p.quanty_mapping::numeric * tp.np end), 0),
        coalesce(sum(case when ${IS_SVC('p')} and p.quanty_mapping ~ ${NUM_RE} then p.quanty_mapping::numeric * tp.np end), 0),
        coalesce(sum(case when p.quanty_mapping ~ ${NUM_RE} then p.quanty_mapping::numeric * tp.np end), 0)
      from mapping_systemkey_po p
      join b on b.sk = p.system_key
      left join lateral (select t.net_price::numeric np from transaction_po t
        where t.po_number = p.po and t.line_subline = p.material_line_item
          and upper(trim(coalesce(t.currency,''))) = 'IDR' and t.net_price ~ ${NUM_RE}
        order by t.created_at desc, t.id desc limit 1) tp on true
      where p.status_id in (1,2) and ${IN_PO('p.po')}
        and not exists (select 1 from sk where sk.system_key = p.system_key)
      group by p.system_key),
    b_an as materialized (
      select distinct la.system_key sk, la.acceptance_number an
      from list_acceptance la
      where la.acceptance_number like 'PATP-%'
        and la.status like 'Acceptance Fully Approved%'
        and la.system_key in (select sk from b)),
    gi_i as materialized (
      select i.id, i.system_key sk from oracle_fusion_intinv_006_interface i
      where coalesce(i.export_status,'') <> 'GATE_FILTERED' and i.system_key in (select sk from b)),
    gi_ack as materialized (
      select distinct on (a.interface_id_ref) a.interface_id_ref, a.ack_status
      from oracle_fusion_intinv_006_ack a where a.interface_id_ref in (select id from gi_i)
      order by a.interface_id_ref, a.processing_date desc nulls last, a.id desc),
    gi_agg as materialized (
      select i.sk, count(*) lines,
        count(*) filter (where k.ack_status = 'ERROR') err,
        count(*) filter (where k.ack_status = 'SUCCESS') ok
      from gi_i i left join gi_ack k on k.interface_id_ref = i.id group by i.sk),
    -- Interface di-materialize sekali; OR / regexp diganti UNION equality join (hash join, hasil sama).
    gr_src as materialized (
      select i.id, i.acceptance_number an, i.ba_reference br
      from oracle_fusion_intinv_005_interface i
      where coalesce(i.file_type,'') ilike 'service%' and coalesce(i.export_status,'') <> 'GATE_FILTERED'),
    gr_i as materialized (
      select g.id, ba.sk from b_an ba join gr_src g on g.an = ba.an
      union
      select g.id, ba.sk from b_an ba join gr_src g on g.br = ba.an),
    ${grServiceAckCteSql('select id from gr_i', 'gr_ack')},
    gr_agg as materialized (
      select i.sk, count(*) lines,
        count(*) filter (where k.ack_status = 'ERROR') err,
        count(*) filter (where k.ack_status = 'SUCCESS') ok
      from gr_i i left join gr_ack k on k.interface_id_ref = i.id group by i.sk),
    fa_src as materialized (
      select i.id, i.receipt_number rn, regexp_replace(i.receipt_number, '_[0-9]+$', '') rs
      from oracle_fusion_intppm_002_interface i
      where i.receipt_number like 'PATP-%' and coalesce(i.export_status,'') <> 'GATE_FILTERED'),
    fa as materialized (
      select f.id, ba.sk from b_an ba join fa_src f on f.rn = ba.an
      union
      select f.id, ba.sk from b_an ba join fa_src f on f.rs = ba.an),
    fa_ack as materialized (
      select distinct on (a.interface_id_ref) a.interface_id_ref, a.ack_status
      from oracle_fusion_intppm_002_ack a where a.interface_id_ref in (select id from fa)
      order by a.interface_id_ref, a.processing_date desc nulls last, a.id desc),
    fl as materialized (
      select f.sk, count(*) lines,
        count(*) filter (where k.ack_status = 'ERROR') err,
        count(*) filter (where k.ack_status = 'SUCCESS') ok
      from fa f left join fa_ack k on k.interface_id_ref = f.id group by f.sk)`
  const coreSelect = `
    select 'patp' k, v, s, d, p, count(*) n, sum(a)::bigint a from (
      select lp.v, lp.st s, lp.d, lp.p, coalesce(pv.a, 0) a
      from latest_patp lp left join pv on pv.sk = lp.sk) y group by 2,3,4,5
    union all select 'fatp' k, v, s, d, p, count(*) n, 0::bigint a from (
      select lf.v, lf.st s, lf.d, lf.p from latest_fatp lf) z group by 2,3,4,5
    union all select 'fatpScope' k, v, 'Required' s, d, p, count(*) n, 0::bigint a from fatp_need group by v, d, p
    union all select 'patpScope' k, v, 'Required' s, d, p, count(*) n, coalesce(sum(a), 0)::bigint a from (
      select n.v, n.d, n.p, coalesce(sv.a, 0) a from patp_need n left join scope_val sv on sv.sk = n.sk) z group by v, d, p`
  const funnelSelect = `
    select 'patpGi' k, v, s, d, p, count(*) n, sum(a)::bigint a from (
      select b.v, b.d, b.p, coalesce(mv.a_mat, 0) a, ${FUNNEL_STATUS} s
      from b left join mps_funnel_val mv on mv.sk = b.sk left join gi_agg g on g.sk = b.sk) x group by 2,3,4,5
    union all select 'patpGr' k, v, s, d, p, count(*) n, sum(a)::bigint a from (
      select b.v, b.d, b.p, coalesce(mv.a_svc, 0) a, ${FUNNEL_STATUS} s
      from b left join mps_funnel_val mv on mv.sk = b.sk left join gr_agg g on g.sk = b.sk) x group by 2,3,4,5
    union all select 'patpFa' k, v, s, d, p, count(*) n, sum(a)::bigint a from (
      select b.v, b.d, b.p, coalesce(mv.a_all, 0) a, ${FUNNEL_STATUS} s
      from b left join mps_funnel_val mv on mv.sk = b.sk left join fl g on g.sk = b.sk) x group by 2,3,4,5`
  // Query ringan of-Y saja (jalan di DBX meski patpAll di-skip).
  // Pakai withMtSc=true agar universe of-Y sama dengan jalur pg (~100rb; include Reserved via sitelist_mt).
  const patpScopeVal = `${PATP_BASE_CTE(true)},${scopeVal}
    select v, 'Required' s, d, p, count(*) n, coalesce(sum(a), 0)::bigint a from (
      select n.v, n.d, n.p, coalesce(sv.a, 0) a from patp_need n left join scope_val sv on sv.sk = n.sk) z group by v, d, p`
  // Core vs funnel dipisah (PG + DBX): monolit patpAll sering >5 mnt + timeout saat
  // berebut CPU dengan fusion/cac. Data sama — digabung di part() setelah query.
  return {
    patpAll: `${base},${scopeVal},${pvLatest}
    ${coreSelect}`,
    // Fallback of-Y bila SANITATION_ONLY=patpScopeVal / patpAll di-skip di DBX.
    patpScopeVal,
    patpFunnel: `${base},
    ${funnelTail}
    ${funnelSelect}`,
  }
})()

/**
 * Universe system key Page 2 = SAMA dengan card MPS Page 1 (transaksi MPS bersih Fusion):
 * transaksi yang punya PO di luar scope dikeluarkan; 1 system key = transaksi terbaru-nya.
 * Dipakai semua card Netgear supaya angkanya bisa dibandingkan langsung dengan Page 1.
 * Kolom: sk, vc (vendor transaksi), ut (modified, untuk tanggal bila belum ada baris Netgear).
 */
const MPS_UNIVERSE_CTE = `mtx as materialized (select p.transaction_id, max(p.update_time) ut from mapping_systemkey_po p
          where ${IN_PO('p.po')} and p.transaction_id is not null group by 1),
      mokx as materialized (select mtx.transaction_id, mtx.ut from mtx where not exists (select 1 from mapping_systemkey_po q
          where q.transaction_id = mtx.transaction_id and q.po is not null and q.po not in (select po from scope_po))),
      msk as materialized (select distinct on (p.system_key) p.system_key, p.transaction_id
        from mapping_systemkey_po p join mokx on mokx.transaction_id = p.transaction_id
        where p.system_key is not null and p.system_key <> ''
        order by p.system_key, p.update_time desc nulls last, p.transaction_id desc),
      uni as materialized (
        select msk.system_key sk, mokx.ut,
          (select max(nullif(t.vendor_code,'')) from mps_transaction t where t.mps_transaction_id = msk.transaction_id) vc,
          coalesce((select ms.name = 'MPS Fully Approved' from mps_transaction t
              left join mps_status ms on ms.id = t.status_approval
            where t.mps_transaction_id = msk.transaction_id order by t.id desc limit 1), false) fa
        from msk join mokx on mokx.transaction_id = msk.transaction_id
        where exists (select 1 from mps_transaction t where t.mps_transaction_id = msk.transaction_id)
          and exists (select 1 from mapping_systemkey_po p where p.system_key = msk.system_key
            and p.transaction_id = msk.transaction_id and p.quanty_mapping ~ ${NUM_RE}))`

/**
 * Tagging MOS/GREEN + overlay ACK MPS Approved (rollup sama card MPS Approved).
 * Status normal hanya untuk key yang ACK Success; selain itu Anomaly:* supaya
 * angka besar card = tagging ∩ ACK Success, anomali tetap terlihat.
 * GREEN: map PO+line → system key (task tidak membawa system_key).
 */
const NETGEAR_TAGGING_SQL = (type, uniTable = null) => {
  const uniRef = uniTable || 'uni'
  const linePred = type === 'GREEN' ? GREEN_LINE_SQL('p') : MOS_LINE_SQL('p')
  const statusCol = type === 'GREEN' ? 'p.task_green_status' : 'p.task_mos_status'
  const qtyCol = type === 'GREEN' ? 'p.quantity_tagging_green' : 'p.quantity_tagging_mos'
  const lineDone = type === 'GREEN'
    ? `coalesce(nullif(btrim(line_st), ''), '') = 'Fully Approved'
        and coalesce(${QTY_SQL('tag_qty', NUM_RE)}, 0) >= coalesce(${QTY_SQL('quanty_mapping', NUM_RE)}, 0)`
    : `${MOS_DONE_SQL(`coalesce(nullif(btrim(line_st), ''), '')`)}`
  const skDone = type === 'GREEN'
    ? 'bool_and(line_done)'
    : `bool_and(line_done) and coalesce(sum(${QTY_SQL('tag_qty', NUM_RE)}), 0) = coalesce(sum(${QTY_SQL('quanty_mapping', NUM_RE)}), -1)`
  const rank = type === 'GREEN'
    ? `case when coalesce(nullif(btrim(line_st), ''), '') in ('Fully Approved', 'Cancelled') then 50
            when coalesce(nullif(btrim(line_st), ''), '') = '' then 0 else 1 end`
    : `case when coalesce(nullif(btrim(line_st), ''), '') = 'Cancelled' then 99
            else ${MOS_RANK_SQL(`coalesce(nullif(btrim(line_st), ''), 'Waiting Tagging')`)} end`
  return `with ${uniTable ? '' : `${MPS_UNIVERSE_CTE},`}
    line as materialized (
      select p.system_key sk,
        coalesce(nullif(btrim(${statusCol}), ''), 'Waiting Tagging') line_st,
        ${qtyCol} tag_qty, p.quanty_mapping,
        coalesce(p.update_time, p.create_time) ts
      from mapping_systemkey_po p
      join ${uniRef} u on u.sk = p.system_key
      where ${IN_PO('p.po')}
        and ${linePred}
        and not ${ZERO_QTY_SQL('p.quanty_mapping')}
        and (p.status_id is null or p.status_id not in (16, 17))),
    scored as materialized (
      select sk, line_st, tag_qty, quanty_mapping, ts,
        (${lineDone}) as line_done
      from line),
    per_sk as materialized (
      select sk, max(ts) ts,
        case
          when ${skDone} then 'Fully Approved'
          when bool_and(line_st = 'Cancelled') then 'Cancelled'
          else (array_agg(line_st order by ${rank}, ts desc nulls last))[1]
        end st
      from scored
      group by sk),
    exp_latest as materialized (
      select distinct on (r.system_key, coalesce(r.transaction_id,''), coalesce(r.po,''), coalesce(r.material_line_item,''))
        r.system_key sk, r.ack_status
      from netgear_mps_approved_rows r
      left join netgear_upload_logs u on u.id = r.upload_log_id
      where r.superseded_at is null and r.system_key in (select sk from per_sk)
        and coalesce(u.file_name,'') not ilike 'backfill%'
      order by r.system_key, coalesce(r.transaction_id,''), coalesce(r.po,''), coalesce(r.material_line_item,''),
        r.exported_at desc nulls last, r.id desc),
    exp_agg as materialized (
      select sk, count(*) lines,
        count(*) filter (where lower(coalesce(ack_status,'')) in ('true','t','1','success')) ok,
        count(*) filter (where lower(coalesce(ack_status,'')) in ('false','f','0','error')) err
      from exp_latest group by sk)
    select v, s, d, p, count(*) n from (
      select coalesce(u.vc, ${VENDOR_BY_SYSTEM_KEY('g.sk')}) v, ${DT('g.ts')} d, sm.project_type::text p,
        case
          when e.sk is null then 'Anomaly: ${type} without MPS export'
          when e.err > 0 then 'Anomaly: ${type} without MPS ACK Success (ACK Error)'
          when e.ok = e.lines then g.st
          else 'Anomaly: ${type} without MPS ACK Success (Waiting ACK MPS)'
        end s
      from per_sk g
      join ${uniRef} u on u.sk = g.sk
      left join exp_agg e on e.sk = g.sk
      left join sitelist_mt sm on sm.system_key = g.sk) x group by 1,2,3,4`
}
const NETGEAR_TAGGING_WITH_MPS_ACK = (type) => NETGEAR_TAGGING_SQL(type, null)

const Q = {
  // Hanya system key yang SUDAH punya MPS (set sama dengan card MPS); yang belum punya MPS tidak dihitung.
  // 1 system key = 1 baris (unik global). Punya baseline = modul baseline ATAU header *_bf terisi di sitelist_mt.
  // Prioritas status: modul Baseline terbaru (update_time/create_time, tie-break baseline_id); MT-only = Has BF on Master tracker.
  // baseline.po_number sering CSV multi-PO: masuk modul bila minimal 1 PO Fusion (po kosong/null tidak masuk).
  // Scan MT dibatasi mpssk agar ringan. x = jumlah project pembawa (hanya dari modul; MT-only tidak menambah).
  baseline: `with tx as materialized (select p.transaction_id from mapping_systemkey_po p
          where ${IN_PO('p.po')} and p.transaction_id is not null group by 1),
      okx as materialized (select tx.transaction_id from tx where not exists (select 1 from mapping_systemkey_po q
          where q.transaction_id = tx.transaction_id and q.po is not null and q.po not in (select po from scope_po))),
      mpssk as materialized (select distinct p.system_key from mapping_systemkey_po p join okx on okx.transaction_id = p.transaction_id
        where p.system_key is not null and p.system_key <> ''),
      from_module as materialized (
        select sk, baseline_id, v, s, d from (
          select k.v as sk, b.baseline_id::text as baseline_id, nullif(b.vendor_code,'')::text v,
            regexp_replace(b.baseline_status, '\\s*:.*$', '')::text s,
        ${DT('coalesce(b.update_time, b.create_time)')} d,
            row_number() over (
              partition by k.v
              order by
                case when b.baseline_status ~ '^Rejected' then 1 else 0 end,
                b.create_time desc nulls last,
                b.baseline_id_time desc nulls last,
                b.baseline_id desc
            ) rn
      from baseline b cross join lateral json_array_elements_text(b.system_key) k(v)
          where json_typeof(b.system_key) = 'array' and k.v <> ''
            and k.v in (select system_key from mpssk)
            and exists (
              select 1 from regexp_split_to_table(coalesce(b.po_number, ''), '\\s*,\\s*') as x(po)
              where nullif(btrim(x.po), '') in (select po from scope_po))) z
        where rn = 1),
      no_module as materialized (
        select m.system_key as sk
        from mpssk m
        where not exists (select 1 from from_module fm where fm.sk = m.system_key)),
      from_mt_bf as materialized (
        select m.sk
        from no_module m
        join sitelist_mt sm on sm.system_key = m.sk
        where exists (
          select 1
          from jsonb_array_elements(
            case
              when sm.content_column is null then '[]'::jsonb
              when jsonb_typeof(sm.content_column::jsonb) = 'array' then sm.content_column::jsonb
              when jsonb_typeof(sm.content_column::jsonb) = 'object' then jsonb_build_array(sm.content_column::jsonb)
              else '[]'::jsonb
            end) obj
          cross join lateral jsonb_each(
            case when jsonb_typeof(obj) = 'object' then obj else '{}'::jsonb end) e(k, val)
          where e.k ilike '%\\_bf%' escape '\\'
            and nullif(btrim(e.val #>> '{}'), '') is not null)),
      mt_only as materialized (
        select bf.sk, null::text as baseline_id, max(nullif(p.vendor_code,''))::text as v,
          'Has BF on Master tracker'::text as s,
          ${DT('max(coalesce(p.update_time, p.create_time))')} as d
        from from_mt_bf bf
        join mapping_systemkey_po p on p.system_key = bf.sk
        group by bf.sk),
      merged as (
        select sk, baseline_id, v, s, d from from_module
        union all
        select sk, baseline_id, v, s, d from mt_only)
    select m.v, m.s, m.d, sm.project_type::text p, count(*) n, count(distinct m.baseline_id) x
    from merged m left join sitelist_mt sm on sm.system_key = m.sk
    group by 1,2,3,4`,

  // Modified = max(mapping_systemkey_po.update_time) per transaksi (kolom Modified Date list MPS PMIS), fallback created_date.
  // Transaksi yang punya PO legacy dikeluarkan.
  mps: `with tx as materialized (select p.transaction_id, max(p.update_time) ut from mapping_systemkey_po p
          where ${IN_PO('p.po')} and p.transaction_id is not null group by 1),
      okx as materialized (select tx.transaction_id, tx.ut from tx where not exists (select 1 from mapping_systemkey_po q
          where q.transaction_id = tx.transaction_id and q.po is not null and q.po not in (select po from scope_po))),
      m as (select t.mps_transaction_id, max(nullif(t.vendor_code,'')) vc,
          ${DT('greatest(max(t.created_date), max(okx.ut))')} d
        from mps_transaction t join okx on okx.transaction_id = t.mps_transaction_id group by 1),
      b as (select distinct on (t.mps_transaction_id) t.mps_transaction_id, t.status_approval
        from mps_transaction t join m using (mps_transaction_id) order by t.mps_transaction_id, t.id desc),
      sk as materialized (select distinct on (p.system_key) p.system_key, p.transaction_id
        from mapping_systemkey_po p join okx on okx.transaction_id = p.transaction_id
        where p.system_key is not null and p.system_key <> ''
        order by p.system_key, p.update_time desc nulls last, p.transaction_id desc),
      st as materialized (
        select p.system_key, ${MPS_LINE_STATUS('p')}::int as status_id
        from sk join mapping_systemkey_po p on p.system_key = sk.system_key and p.transaction_id = sk.transaction_id
        where coalesce(p.status_id, 0) not in (16, 17)
        group by p.system_key),
      src as materialized (select sk.system_key, sk.transaction_id, p.quanty_mapping,
          ${PAGE1_SVC('p')} svc, tp.np,
          row_number() over (partition by sk.system_key, sk.transaction_id, p.po, p.material_line_item order by p.id desc) rn
        from sk join mapping_systemkey_po p on p.system_key = sk.system_key and p.transaction_id = sk.transaction_id
        left join lateral (select t.net_price::numeric np from transaction_po t where t.po_number = p.po and t.line_subline = p.material_line_item
            and upper(trim(coalesce(t.currency,''))) = 'IDR' and t.net_price ~ ${NUM_RE}
          order by t.created_at desc, t.id desc limit 1) tp on true
        where p.quanty_mapping ~ ${NUM_RE}),
      val as materialized (select system_key, transaction_id,
          sum(case when rn = 1 then quanty_mapping::numeric * np end) a,
          sum(case when rn = 1 and svc then quanty_mapping::numeric * np end) a_svc
        from src group by 1,2)
    select m.vc v, coalesce(ms.name, 'Status ' || coalesce(st.status_id, b.status_approval)) s, m.d d, sm.project_type::text p, count(*) n,
      coalesce(sum(val.a), 0)::bigint a, coalesce(sum(val.a_svc), 0)::bigint a_svc
    from val join b on b.mps_transaction_id = val.transaction_id
    join m on m.mps_transaction_id = val.transaction_id
    left join st on st.system_key = val.system_key
    left join mps_status ms on ms.id = coalesce(st.status_id, b.status_approval)
    left join sitelist_mt sm on sm.system_key = val.system_key
    group by 1,2,3,4`,

  // Penyebut "of Y" card MATC: system key dengan >= 1 line material (service only tidak dihitung),
  // termasuk Reserved/Ready yang belum punya transaksi MPS (selaras total MPS gabungan di UI).
  // Rp (a) = line material saja (qty x latest PO net price IDR).
  mpsMaterial: `${MPS_SK_VAL(false)},
      m as (select t.mps_transaction_id, max(nullif(t.vendor_code,'')) vc,
          ${DT('greatest(max(t.created_date), max(okx.ut))')} d
        from mps_transaction t join okx on okx.transaction_id = t.mps_transaction_id group by 1),
      b as (select distinct on (t.mps_transaction_id) t.mps_transaction_id, t.status_approval
        from mps_transaction t join m using (mps_transaction_id) order by t.mps_transaction_id, t.id desc),
      st as materialized (
        select val.system_key, ${MPS_LINE_STATUS('p')}::int as status_id
        from val join mapping_systemkey_po p on p.system_key = val.system_key and p.transaction_id = val.transaction_id
        where coalesce(p.status_id, 0) not in (16, 17)
        group by val.system_key),
      tx_mat as (
        select m.vc v, coalesce(ms.name, 'Status ' || coalesce(st.status_id, b.status_approval)) s, m.d d, sm.project_type::text p, count(*) n,
          coalesce(sum(val.a), 0)::bigint a
        from val join b on b.mps_transaction_id = val.transaction_id
        join m on m.mps_transaction_id = val.transaction_id
        left join st on st.system_key = val.system_key
        left join mps_status ms on ms.id = coalesce(st.status_id, b.status_approval)
        left join sitelist_mt sm on sm.system_key = val.system_key
        where val.nm > 0
        group by 1,2,3,4),
      txsk as materialized (select distinct system_key from mapping_systemkey_po
        where transaction_id is not null and transaction_id <> '' and system_key is not null),
      res_mat as (
        select x.v, 'Reserved/Ready' s, x.d, sm.project_type::text p, count(*) n, coalesce(sum(x.a), 0)::bigint a from (
          select sk, max(nullif(vendor_code,'')) v, ${DT('max(coalesce(update_time, create_time))')} d,
            sum(case when rn = 1 and not svc and quanty_mapping ~ ${NUM_RE} then quanty_mapping::numeric * np end) a
          from (
            select p.*, ${PAGE1_SVC('p')} svc, tp.np,
              row_number() over (partition by p.system_key, p.po, p.material_line_item order by p.id desc) rn,
              p.system_key sk
          from mapping_systemkey_po p
          left join lateral (select t.net_price::numeric np from transaction_po t where t.po_number = p.po and t.line_subline = p.material_line_item
              and upper(trim(coalesce(t.currency,''))) = 'IDR' and t.net_price ~ ${NUM_RE}
            order by t.created_at desc, t.id desc limit 1) tp on true
          where p.status_id in (1,2) and ${IN_PO('p.po')} and p.system_key is not null and p.system_key <> ''
            and not exists (select 1 from txsk where txsk.system_key = p.system_key)
          ) r
          group by sk
          having count(*) filter (where not svc) > 0) x
        left join sitelist_mt sm on sm.system_key = x.sk
        group by 1,3,4)
    select * from tx_mat
    union all
    select * from res_mat`,

  // Site Transfer fallback (DBX / no temp-table runner): Filter A only — all queue = Not Sent.
  // PG path uses scripts/lib/collect-site-transfer.mjs (Filter A+B via temp tables).
  siteTransfer: `with ${MIG_SK_CTE}
    fusion_line as materialized (
      select distinct tp.po_number po, tp.line_subline li
      from transaction_po tp
      where tp.sync_source in ('fusion','sap-fusion')
        and tp.po_number in (select po from scope_po)
    ),
    moving as materialized (
      select distinct m.system_key sk, m.po, nullif(trim(m.mps_id),'') mps_id,
        trim(m.material_line_item) li, trim(m.destination_subtask) dest,
        trim(m.current_subtask) cur,
        nullif(m.vendor_code,'') vc,
        case when m.quanty_mapping ~ ${NUM_RE} then m.quanty_mapping::numeric end qty
      from mapping_systemkey_po m
      join scope_po sp on sp.po = m.po
      join fusion_line fl on fl.po = m.po and fl.li = trim(m.material_line_item)
      where m.system_key is not null and m.system_key <> ''
        and nullif(trim(m.current_subtask),'') is not null
        and nullif(trim(m.destination_subtask),'') is not null
        and trim(m.current_subtask) <> trim(m.destination_subtask)
        and (m.status_id is null or m.status_id not in (16, 17))
        and not exists (select 1 from mig_sk x where x.sk = m.system_key)
    ),
    mos as materialized (
      select distinct sm.system_key sk
      from sitelist_mt sm
      where sm.system_key in (select distinct sk from moving)
        and nullif(btrim(sm.content_column -> 0 ->> 'mos_af'), '') is not null
        and nullif(btrim(sm.content_column -> 0 ->> 'mos_af'), '-') is not null
    ),
    moving_mos as materialized (
      select m.* from moving m
      left join mos on mos.sk = m.sk
      where not (${IS_BULK_TASK_SQL('m.cur')} and not ${IS_BULK_TASK_SQL('m.dest')})
         or mos.sk is not null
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
    sent007 as materialized (
      select i.id, nullif(trim(i.mps_id),'') mps_id,
        nullif(trim(i.transaction_reference_oracle),'') xref,
        trim(i.po) po, trim(i.material_line_item) li,
        i.quantity_gi q, i.created_at ct,
        nullif(trim(i.file_name), '') file_name
      from oracle_fusion_intinv_007_interface i
      where coalesce(i.export_status,'') <> 'GATE_FILTERED'
        and (i.record_status is null or i.record_status <> 'ERROR')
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
      select mm.sk, mm.vc, mm.po, mm.li, mm.qty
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
      select n.sk, max(n.vc) vc from needy n group by n.sk
    ),
    sent_sk as materialized (
      select distinct mp.system_key sk
      from sent007 i
      join mapping_systemkey_po mp on mp.mps_id = i.mps_id
      where mp.system_key is not null and mp.system_key <> ''
        and ${IN_PO('mp.po')}
      union
      select distinct xref from sent007
      where xref is not null and xref in (select sk from moving)
    ),
    done_sk as materialized (
      select s.sk from sent_sk s
      where s.sk not in (select sk from waiting_sk)
    ),
    po_price as materialized (
      select distinct on (t.po_number, t.line_subline)
        t.po_number po, t.line_subline li, t.net_price::numeric np
      from transaction_po t
      where t.po_number in (
          select distinct po from needy
          union
          select distinct po from sent007
        )
            and upper(trim(coalesce(t.currency,''))) = 'IDR' and t.net_price ~ ${NUM_RE}
      order by t.po_number, t.line_subline, t.created_at desc nulls last, t.id desc
    ),
    wait_val as materialized (
      select n.sk, coalesce(sum(n.qty * pp.np), 0) a,
        to_char(current_date, 'YYYY-MM-DD') d
      from needy n
      left join po_price pp on pp.po = n.po and pp.li = n.li
      group by n.sk
    ),
      st_line as materialized (
      select distinct on (mp.system_key, i.po, i.li)
        i.id, mp.system_key sk, i.po, i.li, i.q, i.ct, i.file_name
      from sent007 i
        join mapping_systemkey_po mp on mp.mps_id = i.mps_id
      where mp.system_key in (select sk from done_sk)
      order by mp.system_key, i.po, i.li, i.id desc
    ),
      st_ack_latest as materialized (
        select distinct on (a.interface_id_ref) a.interface_id_ref, a.ack_status
        from oracle_fusion_intinv_007_ack a where a.interface_id_ref in (select id from st_line)
      order by a.interface_id_ref, a.processing_date desc nulls last, a.id desc
    ),
      st_ack_cur as materialized (
        select distinct a.interface_id_ref
        from oracle_fusion_intinv_007_ack a
        join st_line l on l.id = a.interface_id_ref
        where l.file_name is not null
          and ${ACK_FILE_SQL('a.source_file')} = l.file_name
      ),
      st_ack as materialized (
        select l.id as interface_id_ref,
          case when l.file_name is not null and c.interface_id_ref is null then null else a.ack_status end as ack_status
        from st_line l
        left join st_ack_latest a on a.interface_id_ref = l.id
        left join st_ack_cur c on c.interface_id_ref = l.id
    ),
      st_agg as materialized (
        select l.sk, count(*) lines,
          count(*) filter (where k.ack_status = 'SUCCESS') ok,
          count(*) filter (where k.ack_status = 'ERROR') err,
        sum(case when l.q::text ~ ${NUM_RE} then l.q::numeric * pp.np end) a,
          ${DT('max(l.ct)')} d
        from st_line l
        left join st_ack k on k.interface_id_ref = l.id
      left join po_price pp on pp.po = l.po and pp.li = l.li
      group by l.sk
    ),
    st_line_q as materialized (
      select distinct on (mp.system_key, i.po, i.li)
        i.id, mp.system_key sk
      from sent007 i
      join mapping_systemkey_po mp on mp.mps_id = i.mps_id
      where mp.system_key in (select sk from waiting_sk)
      order by mp.system_key, i.po, i.li, i.id desc
    ),
    st_ack_q as materialized (
      select distinct on (a.interface_id_ref) a.interface_id_ref, a.ack_status
      from oracle_fusion_intinv_007_ack a where a.interface_id_ref in (select id from st_line_q)
      order by a.interface_id_ref, a.processing_date desc nulls last, a.id desc
    ),
    has_success as materialized (
      select distinct l.sk from st_line_q l
      join st_ack_q k on k.interface_id_ref = l.id
      where k.ack_status = 'SUCCESS'
    ),
    vendor_sk as materialized (
      select p.system_key sk, max(nullif(p.vendor_code,'')) v
      from mapping_systemkey_po p
      where p.system_key in (select sk from done_sk) and ${IN_PO('p.po')}
      group by p.system_key
    ),
    u as materialized (
      select sk.sk, vs.v,
        coalesce(g.d, to_char(current_date, 'YYYY-MM-DD')) d,
        coalesce(g.a, 0) a,
        ${FUNNEL_STATUS} as st
      from done_sk sk
      left join st_agg g on g.sk = sk.sk
      left join vendor_sk vs on vs.sk = sk.sk
      union all
      select w.sk, w.vc, coalesce(wv.d, to_char(current_date, 'YYYY-MM-DD')), coalesce(wv.a, 0),
        case when hs.sk is not null then 'Partial Success' else 'Generating' end
      from waiting_sk w
      left join has_success hs on hs.sk = w.sk
      left join wait_val wv on wv.sk = w.sk
    )
    select u.v, u.st as s, u.d, sm.project_type::text p, count(*) n, coalesce(sum(u.a), 0)::bigint a
    from u left join sitelist_mt sm on sm.system_key = u.sk group by 1,2,3,4`,

  // Reserved/Ready: 1 system key = 1 baris (unik global). System key yang sudah punya transaksi MPS dikeluarkan.
  // Rp = sum(quanty_mapping x net_price PO terbaru, IDR) semua line; a_svc = service lines only (untuk of-Y CAC).
  mpsReserved: `with txsk as materialized (select distinct system_key from mapping_systemkey_po
      where transaction_id is not null and transaction_id <> '' and system_key is not null)
    select x.v, 'Reserved/Ready' s, x.d, sm.project_type::text p, count(*) n, coalesce(sum(x.a), 0)::bigint a, coalesce(sum(x.a_svc), 0)::bigint a_svc from (
      select sk, max(nullif(vendor_code,'')) v, ${DT('max(coalesce(update_time, create_time))')} d,
        sum(case when rn = 1 and quanty_mapping ~ ${NUM_RE} then quanty_mapping::numeric * np end) a,
        sum(case when rn = 1 and svc and quanty_mapping ~ ${NUM_RE} then quanty_mapping::numeric * np end) a_svc
      from (
        select p.system_key sk, p.vendor_code, p.update_time, p.create_time, p.quanty_mapping,
          ${PAGE1_SVC('p')} svc, tp.np,
          row_number() over (partition by p.system_key, p.po, p.material_line_item order by p.id desc) rn
      from mapping_systemkey_po p
      left join lateral (select t.net_price::numeric np from transaction_po t where t.po_number = p.po and t.line_subline = p.material_line_item
              and upper(trim(coalesce(t.currency,''))) = 'IDR' and t.net_price ~ ${NUM_RE}
            order by t.created_at desc, t.id desc limit 1) tp on true
      where p.status_id in (1,2) and ${IN_PO('p.po')} and p.system_key is not null and p.system_key <> ''
        and not exists (select 1 from txsk where txsk.system_key = p.system_key)
      ) r
      group by sk) x
    left join sitelist_mt sm on sm.system_key = x.sk
    group by 1,3,4`,

  // Page 1 MATC Rp = material lines on the BA Material Certificate owned by the system key,
  // on BAs whose workflow matches the status shown. The same PO line on several of those BAs counts once.
  matc: `with mk as materialized (select * from (${MATC_SK}) m),
    status_ba as materialized (
      select distinct b.ba_number ba, b.sk, b.ts
      from (
        select mc.ba_number, dd.system_key sk, max(coalesce(mc.updated_date, mc.created_date)) ts
        from material_certificates mc
        join material_certificate_details dd on dd.ba_number = mc.ba_number
        where ${BA_SCOPE('material_certificate_details', 'mc.ba_number')}
          and dd.system_key is not null and dd.system_key <> ''
        group by mc.ba_number, dd.system_key) b
      join mk on mk.sk = b.sk
      where coalesce(${WF_LATEST('material_certificates', 'b.ba_number')}, '') = coalesce(mk.wf, '')),
    map_qty as materialized (
      select p.system_key sk, p.po, ltrim(p.material_line_item::text, '0') li,
        max(case when p.quanty_mapping ~ ${NUM_RE} then p.quanty_mapping::numeric end) qty
      from mapping_systemkey_po p
      where p.system_key in (select sk from mk)
      group by 1, 2, 3),
    ba_line as materialized (
      select distinct on (d.system_key, d.ba_number, d.po_number, ltrim(d.line_item::text, '0'))
        d.system_key sk, d.ba_number ba, d.po_number po, ltrim(d.line_item::text, '0') li, sb.ts,
        case
          when d.purpose_gr_qty::text !~ ${NUM_RE} then m.qty
          when m.qty is not null and d.purpose_gr_qty::numeric > m.qty then m.qty
          else d.purpose_gr_qty::numeric
        end qty
      from material_certificate_details d
      join status_ba sb on sb.ba = d.ba_number and sb.sk = d.system_key
      left join map_qty m on m.sk = d.system_key and m.po = d.po_number and m.li = ltrim(d.line_item::text, '0')
      where d.gr_rejected_at is null and d.po_number is not null
      order by d.system_key, d.ba_number, d.po_number, ltrim(d.line_item::text, '0'), d.id desc),
    one_line as materialized (
      select distinct on (sk, po, li) sk, po, li, qty
      from ba_line
      order by sk, po, li, ts desc nulls last, ba desc),
    line_val as materialized (
      select l.sk, sum(l.qty * tp.np) a
      from one_line l
      left join lateral (
        select t.net_price::numeric np from transaction_po t
        where t.po_number = l.po and ltrim(t.line_subline::text, '0') = l.li
          and ${IN_PO('t.po_number')}
          and upper(trim(coalesce(t.currency,''))) = 'IDR' and t.net_price ~ ${NUM_RE}
        order by t.created_at desc, t.id desc limit 1) tp on true
      group by l.sk)
    select v, s, d, p, count(*) n, sum(a)::bigint a from (
      select ${VENDOR_BY_SYSTEM_KEY('m.sk')} v,
        case m.wf when 'completed' then 'Fully Approved' when 'in_progress' then 'In Progress'
          when 'rejected' then 'Rejected' else 'No Workflow' end s,
        m.d d, sm.project_type::text p, coalesce(lv.a, 0) a
      from mk m
      left join line_val lv on lv.sk = m.sk
      left join sitelist_mt sm on sm.system_key = m.sk) x group by 1,2,3,4`,

  // GR Material (INTINV-005): basis = unique SK Fully Approved (prioritas workflow).
  // Match material files across ALL completed BAs for that SK (bukan BA terbaru saja); ACK digabung per SK.
  // Line GATE_FILTERED / GR-rejected tidak dihitung.
  matcGr: `with fa as materialized (select sk, d, a from (${MATC_SK}) m where m.wf = 'completed'),
    fa_ba as materialized (
      select distinct b.ba, b.sk from (
        select mc.ba_number ba, dd.system_key sk
        from material_certificates mc
        join material_certificate_details dd on dd.ba_number = mc.ba_number
        where ${BA_SCOPE('material_certificate_details', 'mc.ba_number')}
          and dd.system_key is not null and dd.system_key <> ''
        group by mc.ba_number, dd.system_key) b
      where b.sk in (select sk from fa)
        and ${WF_LATEST('material_certificates', 'b.ba')} = 'completed'),
    lines as materialized (
      select fb.sk, i.id, i.export_status
      from oracle_fusion_intinv_005_interface i
      join fa_ba fb on fb.ba = i.ba_number
      where coalesce(i.file_type,'') not ilike 'service%'
        and coalesce(i.export_status,'') <> 'GATE_FILTERED'
        and not exists (select 1 from material_certificate_details rej where rej.ba_number = i.ba_number
          and rej.line_item = i.line_item::text and rej.gr_rejected_at is not null)),
    ack as materialized (
      select distinct on (a.interface_id_ref) a.interface_id_ref, a.ack_status
      from oracle_fusion_intinv_005_ack a where a.interface_id_ref in (select id from lines)
      order by a.interface_id_ref, a.processing_date desc nulls last, a.id desc),
    g as materialized (
      select l.sk, count(*) lines,
        count(*) filter (where l.export_status = 'EXPORTED' or k.ack_status is not null) sent,
        count(*) filter (where k.ack_status = 'SUCCESS') ok,
        count(*) filter (where k.ack_status = 'ERROR') err
      from lines l left join ack k on k.interface_id_ref = l.id
      group by l.sk)
    select v, s, d, p, count(*) n, sum(a)::bigint a from (
      select ${VENDOR_BY_SYSTEM_KEY('f.sk')} v, f.d d, sm.project_type::text p, f.a a,
        case when g.sk is not null then ${FUNNEL_STATUS}
             else 'Generating' end s
      from fa f left join g on g.sk = f.sk left join sitelist_mt sm on sm.system_key = f.sk) x group by 1,2,3,4`,

  // Page 2 GR Material: MATC/BABT Fully Approved AND every material line GREEN Fully Approved.
  // MATC keys whose GREEN is not ready stay visible as Blocked and stay out of the of-total.
  page2MatcGr: `with fa as materialized (select sk, d, a from (${MATC_SK}) m where m.wf = 'completed'),
    sk as materialized (
      select distinct on (p.system_key) p.system_key, p.transaction_id
      from mapping_systemkey_po p
      where p.system_key in (select sk from fa) and p.transaction_id is not null
      order by p.system_key, p.update_time desc nulls last, p.transaction_id desc),
    green as materialized (
      select f.sk,
        count(*) filter (where not ${SVC_SQL('p')} and not ${ZERO_QTY_SQL('p.quanty_mapping')}) mat_lines,
        bool_and(coalesce(p.task_green_status, '') = 'Fully Approved')
          filter (where not ${SVC_SQL('p')} and not ${ZERO_QTY_SQL('p.quanty_mapping')}) green_ok
      from fa f
      join sk on sk.system_key = f.sk
      join mapping_systemkey_po p on p.system_key = f.sk and p.transaction_id = sk.transaction_id
      group by f.sk),
    fa_ba as materialized (
      select distinct b.ba, b.sk from (
        select mc.ba_number ba, dd.system_key sk
        from material_certificates mc
        join material_certificate_details dd on dd.ba_number = mc.ba_number
        where ${BA_SCOPE('material_certificate_details', 'mc.ba_number')}
          and dd.system_key is not null and dd.system_key <> ''
        group by mc.ba_number, dd.system_key) b
      where b.sk in (select sk from fa)
        and ${WF_LATEST('material_certificates', 'b.ba')} = 'completed'),
    lines as materialized (
      select fb.sk, i.id, i.export_status
      from oracle_fusion_intinv_005_interface i
      join fa_ba fb on fb.ba = i.ba_number
      where coalesce(i.file_type,'') not ilike 'service%'
        and coalesce(i.file_type,'') not ilike '%reversal%'
        and coalesce(i.export_status,'') <> 'GATE_FILTERED'
        and not exists (select 1 from material_certificate_details rej where rej.ba_number = i.ba_number
          and rej.line_item = i.line_item::text and rej.gr_rejected_at is not null)),
    ack as materialized (
      select distinct on (a.interface_id_ref) a.interface_id_ref, a.ack_status
      from oracle_fusion_intinv_005_ack a where a.interface_id_ref in (select id from lines)
      order by a.interface_id_ref, a.processing_date desc nulls last, a.id desc),
    g as materialized (
      select l.sk, count(*) lines,
        count(*) filter (where l.export_status = 'EXPORTED' or k.ack_status is not null) sent,
        count(*) filter (where k.ack_status = 'SUCCESS') ok,
        count(*) filter (where k.ack_status = 'ERROR') err
      from lines l left join ack k on k.interface_id_ref = l.id
      group by l.sk)
    select v, s, d, p, count(*) n, sum(a)::bigint a from (
      select ${VENDOR_BY_SYSTEM_KEY('f.sk')} v, f.d d, sm.project_type::text p, f.a a,
        case
          when g.sk is not null then ${FUNNEL_STATUS}
          when coalesce(gr.mat_lines, 0) = 0 then 'Blocked: No material line'
          when not coalesce(gr.green_ok, false) then 'Blocked: GREEN not Fully Approved'
          else 'Generating'
        end s
      from fa f
      left join green gr on gr.sk = f.sk
      left join g on g.sk = f.sk
      left join sitelist_mt sm on sm.system_key = f.sk) x group by 1,2,3,4`,

  // Page 2 GI: PATP/BAUT approved, including punchlist, plus INTINV-006 send gates.
  page2Gi: `with acc as materialized (
      select distinct on (la.system_key)
        la.system_key sk, ${VENDOR_BY_SYSTEM_KEY('la.system_key')} v,
        ${DT('coalesce(la.update_time, la.create_time)')} d
      from list_acceptance la
      where la.acceptance_category in ('PATP', 'BAUT')
        and ${ACCEPTED_SQL('la')}
        and la.system_key is not null and la.system_key <> ''
        and ${IN_SK('la.system_key')}
      order by la.system_key, coalesce(la.update_time, la.create_time) desc nulls last),
    sk as materialized (
      select distinct on (p.system_key) p.system_key, p.transaction_id
      from mapping_systemkey_po p
      where p.system_key in (select sk from acc) and p.transaction_id is not null
      order by p.system_key, p.update_time desc nulls last, p.transaction_id desc),
    gi_sent as materialized (
      select distinct i.system_key sk
      from oracle_fusion_intinv_006_interface i
      where coalesce(i.export_status,'') <> 'GATE_FILTERED'
        and i.system_key in (select sk from acc)),
    line as materialized (
      select a.sk, p.po, p.material_line_item li, p.mps_id, p.status_id, p.quanty_mapping, p.quantity_gr,
        ${SVC_SQL('p')} as is_svc,
        exists (
          select 1 from transaction_po tp
          where tp.po_number = p.po and tp.line_subline = p.material_line_item
            and tp.po_type ilike 'ZOPX%') as is_opex,
        (
          (
            not exists (
              select 1 from oracle_fusion_intinv_007_interface i007
              where i007.po::text = p.po::text and i007.mps_id = p.mps_id::text)
            and not exists (
              select 1 from transaction_po tp
              where tp.po_number = p.po and tp.line_subline::text = p.material_line_item::text
                and tp.wbs_element like 'Bulk.%')
          )
          or exists (
            select 1 from oracle_fusion_intinv_007_interface i007
            where i007.po::text = p.po::text and i007.mps_id = p.mps_id::text
              and i007.ack_status = 'SUCCESS')
        ) as xfer_ok,
        (
          p.status_id = 8
          or (
            ${QTY_SQL('p.quantity_gr', NUM_RE)} is not null
            and ${QTY_SQL('p.quanty_mapping', NUM_RE)} is not null
            and ${QTY_SQL('p.quantity_gr', NUM_RE)} >= ${QTY_SQL('p.quanty_mapping', NUM_RE)}
          )
        ) as qty_ok
      from acc a
      join sk on sk.system_key = a.sk
      join mapping_systemkey_po p on p.system_key = a.sk and p.transaction_id = sk.transaction_id
      where ${IN_PO('p.po')}
        and not ${ZERO_QTY_SQL('p.quanty_mapping')}
        and (p.status_id is null or p.status_id not in (16, 17))),
    gate as materialized (
      select sk,
        bool_or(not is_svc and not is_opex and status_id in (7, 8) and xfer_ok and qty_ok) as eligible,
        bool_or(not is_svc) as has_mat,
        bool_or(not is_svc and not is_opex and status_id in (7, 8)) as mps_ready,
        bool_or(not is_svc and not is_opex and status_id in (7, 8) and not xfer_ok) as wait_xfer,
        bool_or(not is_svc and not is_opex and status_id in (7, 8) and xfer_ok and not qty_ok) as qty_short
      from line group by sk),
    val as materialized (
      select a.sk,
        coalesce(sum(case when not ${SVC_SQL('p')} and p.quanty_mapping ~ ${NUM_RE}
          then p.quanty_mapping::numeric * tp.np end), 0) a
      from acc a
      join sk on sk.system_key = a.sk
      join mapping_systemkey_po p on p.system_key = a.sk and p.transaction_id = sk.transaction_id
      left join lateral (
        select t.net_price::numeric np from transaction_po t
        where t.po_number = p.po and t.line_subline = p.material_line_item
          and upper(trim(coalesce(t.currency,''))) = 'IDR' and t.net_price ~ ${NUM_RE}
        order by t.created_at desc, t.id desc limit 1) tp on true
      group by a.sk),
    gi_i as materialized (
      select i.id, i.system_key sk from oracle_fusion_intinv_006_interface i
      where coalesce(i.export_status,'') <> 'GATE_FILTERED' and i.system_key in (select sk from acc)),
    gi_ack as materialized (
      select distinct on (a.interface_id_ref) a.interface_id_ref, a.ack_status
      from oracle_fusion_intinv_006_ack a where a.interface_id_ref in (select id from gi_i)
      order by a.interface_id_ref, a.processing_date desc nulls last, a.id desc),
    g as materialized (
      select i.sk, count(*) lines,
        count(*) filter (where k.ack_status = 'ERROR') err,
        count(*) filter (where k.ack_status = 'SUCCESS') ok
      from gi_i i left join gi_ack k on k.interface_id_ref = i.id group by i.sk)
    select v, s, d, p, count(*) n, sum(a)::bigint a from (
      select coalesce(a.v, ${VENDOR_BY_SYSTEM_KEY('a.sk')}) v, a.d d, sm.project_type::text p, coalesce(val.a, 0) a,
        case
          when g.sk is not null then ${FUNNEL_STATUS}
          when coalesce(gate.eligible, false) or gs.sk is not null then 'Generating'
          when not coalesce(gate.has_mat, false) then 'Blocked: No material line'
          when not coalesce(gate.mps_ready, false) then 'Blocked: MPS not ready for GI'
          when coalesce(gate.wait_xfer, false) then 'Blocked: Waiting Site Transfer'
          when coalesce(gate.qty_short, false) then 'Blocked: GI quantity not enough'
          else 'Blocked: GI gate not open'
        end s
      from acc a
      left join gate on gate.sk = a.sk
      left join gi_sent gs on gs.sk = a.sk
      left join g on g.sk = a.sk
      left join val on val.sk = a.sk
      left join sitelist_mt sm on sm.system_key = a.sk) x group by 1,2,3,4`,

  // PATP: di pg = 1 query monolit (need CTE sekali). Di DBX default di-skip (lihat SKIP_PATP_ON_DBX).
  ...PATP_QUERIES,

  // CAC: 1 system key = 1. Status = prioritas workflow lintas semua BA
  // (completed > in_progress > rejected > none). Rp dari BA preferensi (rank sama).
  // Funnel GR/FA: basis SK Fully Approved; match interface ke semua BA completed milik SK.
  // Rp = realisation Appendix 2 SERVICE lines only (PMIS service rule); material excluded.
  // SK tanpa line service tetap dihitung (n) dengan a = 0.
  cacAll: `with scoped_ba as materialized (
      select ba from (
        select x.ba_number ba,
          bool_or(${IN_PO('x.po_number')}) has_in,
          bool_or(x.po_number is not null and x.po_number not in (select po from scope_po)) has_out
        from acceptance_certificate_detail x group by 1) t
      where has_in and not has_out),
    ba_sk_all as materialized (
      select distinct d.system_key sk, h.ba_number ba, nullif(h.vendor_code,'') v,
        coalesce(h.updated_at, h.created_at) ts
      from acceptance_certificate_detail d
      join scoped_ba s on s.ba = d.ba_number
      join acceptance_certificate_header h on h.ba_number = d.ba_number
      where d.system_key is not null and d.system_key <> ''),
    wf as materialized (
      select distinct on (w.entity_id) w.entity_id ba, w.status wf
      from workflow_instances w
      where w.entity_type = 'acceptance_certificates' and w.entity_id in (select ba from ba_sk_all)
      order by w.entity_id, w.version desc, w.id desc),
    sk_status as materialized (
      select b.sk, max(b.v) v, ${DT('max(b.ts)')} d,
        case when bool_or(w.wf = 'completed') then 'completed'
             when bool_or(w.wf = 'in_progress') then 'in_progress'
             when bool_or(w.wf = 'rejected') then 'rejected'
             else null end wf
      from ba_sk_all b left join wf w on w.ba = b.ba
      group by b.sk),
    preferred as materialized (
      select distinct on (b.sk) b.sk, b.ba
      from ba_sk_all b left join wf w on w.ba = b.ba
      order by b.sk,
        case w.wf when 'completed' then 0 when 'in_progress' then 1 when 'rejected' then 2 else 3 end,
        b.ts desc nulls last, b.ba desc),
    det as materialized (
      select d.id, p.sk, d.mapping_id, d.po_number, d.line_item, d.network_header
      from preferred p
      join acceptance_certificate_detail d on d.ba_number = p.ba and d.system_key = p.sk),
    mp as materialized (
      select d.id, m.quanty_mapping, m.po, m.material_line_item
      from det d join mapping_systemkey_po m on m.id = d.mapping_id
        where d.mapping_id is not null and ${PAGE1_SVC('m')}
      union all
      select * from (
        select distinct on (d.id) d.id, m.quanty_mapping, m.po, m.material_line_item
        from det d
        join mapping_systemkey_po m on m.po = d.po_number and m.material_line_item = d.line_item
          and m.system_key = d.sk and m.network_header is not distinct from d.network_header
          where d.mapping_id is null and ${PAGE1_SVC('m')}
        order by d.id, m.id desc) f),
    tp as materialized (
      select distinct on (t.po_number, t.line_subline) t.po_number, t.line_subline, t.net_price
      from transaction_po t
      join (select distinct po, material_line_item from mp) k
        on k.po = t.po_number and k.material_line_item = t.line_subline
      where upper(trim(coalesce(t.currency,''))) = 'IDR'
      order by t.po_number, t.line_subline, t.created_at desc, t.id desc),
    sk_val as materialized (
      select d.sk, coalesce(sum(
          case when mp.quanty_mapping ~ ${NUM_RE} then mp.quanty_mapping::numeric end
          * case when tp.net_price ~ ${NUM_RE} then tp.net_price::numeric end), 0)::bigint a
      from det d
      join mp on mp.id = d.id
      join tp on tp.po_number = mp.po and tp.line_subline = mp.material_line_item
      group by d.sk),
    latest_cac as materialized (
      select s.sk, s.v, s.d, sm.project_type::text p, coalesce(sv.a, 0) a, s.wf
      from sk_status s
      left join sk_val sv on sv.sk = s.sk
      left join sitelist_mt sm on sm.system_key = s.sk),
    b as materialized (select sk, v, d, p, a from latest_cac where wf = 'completed'),
    ba_done as materialized (
      select distinct bsa.ba
      from ba_sk_all bsa
      join wf on wf.ba = bsa.ba and wf.wf = 'completed'
      where bsa.sk in (select sk from b)),
    ba_sk as materialized (
      select distinct d.ba_number ba, d.system_key sk from acceptance_certificate_detail d
      where d.ba_number in (select ba from ba_done) and d.system_key is not null and d.system_key <> ''),
    ba_po as materialized (
      select distinct d.ba_number ba, d.po_number po from acceptance_certificate_detail d
      where d.ba_number in (select ba from ba_done) and d.po_number is not null),
    ba_patp as materialized (
      select distinct bs.ba, la.acceptance_number an from ba_sk bs
      join list_acceptance la on la.system_key = bs.sk and la.acceptance_category = 'PATP'),
    gr_i as materialized (
      select i.id, nullif(trim(i.system_key),'') sk, i.po_numbers po, i.acceptance_number an, i.ba_reference br
      from oracle_fusion_intinv_005_interface i
      where coalesce(i.file_type,'') ilike 'service%' and coalesce(i.export_status,'') <> 'GATE_FILTERED'),
    gr_match as materialized (
      select distinct i.id, bp.ba, i.an
      from gr_i i join ba_sk bs on bs.sk = i.sk join ba_po bp on bp.ba = bs.ba and bp.po = i.po
      union
      select distinct i.id, p.ba, i.an from gr_i i join ba_patp p on i.an = p.an
      union
      select distinct i.id, p.ba, i.an from gr_i i join ba_patp p on i.br = p.an
      union
      select distinct i.id, bd.ba, i.an from gr_i i join ba_done bd on i.an = bd.ba where i.sk is null
      union
      select distinct i.id, bd.ba, i.an from gr_i i join ba_done bd on i.br = bd.ba where i.sk is null),
    ${grServiceAckCteSql('select id from gr_match', 'gr_ack')},
    gr_agg as materialized (
      select bs.sk, count(distinct g.id) lines,
        count(distinct g.id) filter (where k.ack_status = 'ERROR') err,
        count(distinct g.id) filter (where k.ack_status = 'SUCCESS') ok
      from gr_match g
      join ba_sk bs on bs.ba = g.ba
      left join gr_ack k on k.interface_id_ref = g.id
      group by bs.sk),
    gr_an as materialized (select distinct ba, an from gr_match where an is not null),
    fa_i as materialized (
      select i.id, i.po_number po, i.receipt_number rn,
        regexp_replace(regexp_replace(i.receipt_number, '_[0-9]+$', ''), '_v[0-9]+[.][0-9]+$', '') rs
      from oracle_fusion_intppm_002_interface i
      where coalesce(i.export_status,'') <> 'GATE_FILTERED'
        and i.po_number in (select po from ba_po)),
    fa_match as materialized (
      select distinct f.id, g.ba
      from fa_i f
      join ba_po bp on bp.po = f.po
      join gr_an g on g.ba = bp.ba and (f.rn = g.an or f.rs = g.an)),
    fa_ack as materialized (
      select distinct on (a.interface_id_ref) a.interface_id_ref, a.ack_status
      from oracle_fusion_intppm_002_ack a where a.interface_id_ref in (select id from fa_match)
      order by a.interface_id_ref, a.processing_date desc nulls last, a.id desc),
    fa_agg as materialized (
      select bs.sk, count(distinct f.id) lines,
        count(distinct f.id) filter (where k.ack_status = 'ERROR') err,
        count(distinct f.id) filter (where k.ack_status = 'SUCCESS') ok
      from fa_match f
      join ba_sk bs on bs.ba = f.ba
      left join fa_ack k on k.interface_id_ref = f.id
      group by bs.sk)
    select 'cac' k, v, s, d, p, count(*) n, sum(a)::bigint a from (
      select v, ${WF_LABEL} s, d, p, a from latest_cac) x group by 2,3,4,5
    union all select 'cacGr' k, v, s, d, p, count(*) n, sum(a)::bigint a from (
      select b.v, b.d, b.p, b.a, ${FUNNEL_STATUS} s
      from b left join gr_agg g on g.sk = b.sk) y group by 2,3,4,5
    union all select 'cacFa' k, v, s, d, p, count(*) n, sum(a)::bigint a from (
      select b.v, b.d, b.p, b.a, ${FUNNEL_STATUS} s
      from b left join fa_agg g on g.sk = b.sk) z group by 2,3,4,5`,

  // Page 2 fusionFa + fusionGr: 1 query (CTE universe PATP∪CAC sekali).
  // Data identik query terpisah sebelumnya — hemat ~1× PATP_BASE + CAC di full run.
  fusionAll: `${PATP_BASE_CTE(USE_PG)},
    patp_b as materialized (select sk, v, d from latest_patp where st like 'Acceptance Fully Approved%'),
    scoped_ba as materialized (
      select ba from (
        select x.ba_number ba,
          bool_or(${IN_PO('x.po_number')}) has_in,
          bool_or(x.po_number is not null and x.po_number not in (select po from scope_po)) has_out
        from acceptance_certificate_detail x group by 1) t
      where has_in and not has_out),
    ba_sk_all as materialized (
      select distinct d.system_key sk, h.ba_number ba, nullif(h.vendor_code,'') v,
        coalesce(h.updated_at, h.created_at) ts
      from acceptance_certificate_detail d
      join scoped_ba s on s.ba = d.ba_number
      join acceptance_certificate_header h on h.ba_number = d.ba_number
      where d.system_key is not null and d.system_key <> ''),
    wf as materialized (
      select distinct on (w.entity_id) w.entity_id ba, w.status wf
      from workflow_instances w
      where w.entity_type = 'acceptance_certificates' and w.entity_id in (select ba from ba_sk_all)
      order by w.entity_id, w.version desc, w.id desc),
    cac_b as materialized (
      select b.sk, max(b.v) v, ${DT('max(b.ts)')} d
      from ba_sk_all b left join wf w on w.ba = b.ba
      group by b.sk
      having bool_or(w.wf = 'completed')),
    u as materialized (
      select x.sk, max(x.v) v, max(x.d) d, max(sm.project_type)::text p from (
        select sk, v, d from patp_b
        union all
        select sk, v, d from cac_b) x
      left join sitelist_mt sm on sm.system_key = x.sk
      group by x.sk),
    mps_val as materialized (
      select sk.system_key sk,
        coalesce(sum(case when ${IS_SVC('p')} and p.quanty_mapping ~ ${NUM_RE} then p.quanty_mapping::numeric * tp.np end), 0) a_svc,
        coalesce(sum(case when p.quanty_mapping ~ ${NUM_RE} then p.quanty_mapping::numeric * tp.np end), 0) a_all
      from sk
      join u on u.sk = sk.system_key
      join mapping_systemkey_po p on p.system_key = sk.system_key and p.transaction_id = sk.transaction_id
      left join lateral (select t.net_price::numeric np from transaction_po t
        where t.po_number = p.po and t.line_subline = p.material_line_item
          and upper(trim(coalesce(t.currency,''))) = 'IDR' and t.net_price ~ ${NUM_RE}
        order by t.created_at desc, t.id desc limit 1) tp on true
      group by sk.system_key
      union all
      select p.system_key sk,
        coalesce(sum(case when ${IS_SVC('p')} and p.quanty_mapping ~ ${NUM_RE} then p.quanty_mapping::numeric * tp.np end), 0),
        coalesce(sum(case when p.quanty_mapping ~ ${NUM_RE} then p.quanty_mapping::numeric * tp.np end), 0)
      from mapping_systemkey_po p
      join u on u.sk = p.system_key
      left join lateral (select t.net_price::numeric np from transaction_po t
        where t.po_number = p.po and t.line_subline = p.material_line_item
          and upper(trim(coalesce(t.currency,''))) = 'IDR' and t.net_price ~ ${NUM_RE}
        order by t.created_at desc, t.id desc limit 1) tp on true
      where p.status_id in (1,2) and ${IN_PO('p.po')}
        and not exists (select 1 from sk where sk.system_key = p.system_key)
      group by p.system_key),
    patp_an as materialized (
      select distinct la.system_key sk, la.acceptance_number an
      from list_acceptance la
      where la.acceptance_number like 'PATP-%'
        and la.status like 'Acceptance Fully Approved%'
        and la.system_key in (select sk from patp_b)),
    ba_done as materialized (
      select distinct bsa.ba
      from ba_sk_all bsa
      join wf on wf.ba = bsa.ba and wf.wf = 'completed'
      where bsa.sk in (select sk from cac_b)),
    ba_sk as materialized (
      select distinct d.ba_number ba, d.system_key sk from acceptance_certificate_detail d
      where d.ba_number in (select ba from ba_done) and d.system_key is not null and d.system_key <> ''),
    ba_po as materialized (
      select distinct d.ba_number ba, d.po_number po from acceptance_certificate_detail d
      where d.ba_number in (select ba from ba_done) and d.po_number is not null),
    ba_patp as materialized (
      select distinct bs.ba, la.acceptance_number an from ba_sk bs
      join list_acceptance la on la.system_key = bs.sk and la.acceptance_category = 'PATP'),
    gr_i as materialized (
      select i.id, nullif(trim(i.system_key),'') sk, i.po_numbers po, i.acceptance_number an, i.ba_reference br
      from oracle_fusion_intinv_005_interface i
      where coalesce(i.file_type,'') ilike 'service%' and coalesce(i.export_status,'') <> 'GATE_FILTERED'),
    -- PATP: gr_i dipakai ulang; OR / regexp diganti UNION equality join (hasil sama).
    gr_patp as materialized (
      select i.id, ba.sk from patp_an ba join gr_i i on i.an = ba.an
      union
      select i.id, ba.sk from patp_an ba join gr_i i on i.br = ba.an),
    fa_psrc as materialized (
      select i.id, i.receipt_number rn, regexp_replace(i.receipt_number, '_[0-9]+$', '') rs
      from oracle_fusion_intppm_002_interface i
      where i.receipt_number like 'PATP-%' and coalesce(i.export_status,'') <> 'GATE_FILTERED'),
    fa_patp as materialized (
      select f.id, ba.sk from patp_an ba join fa_psrc f on f.rn = ba.an
      union
      select f.id, ba.sk from patp_an ba join fa_psrc f on f.rs = ba.an),
    gr_match as materialized (
      select distinct i.id, bp.ba, i.an
      from gr_i i join ba_sk bs on bs.sk = i.sk join ba_po bp on bp.ba = bs.ba and bp.po = i.po
      union
      select distinct i.id, p.ba, i.an from gr_i i join ba_patp p on i.an = p.an
      union
      select distinct i.id, p.ba, i.an from gr_i i join ba_patp p on i.br = p.an
      union
      select distinct i.id, bd.ba, i.an from gr_i i join ba_done bd on i.an = bd.ba where i.sk is null
      union
      select distinct i.id, bd.ba, i.an from gr_i i join ba_done bd on i.br = bd.ba where i.sk is null),
    gr_cac as materialized (
      select distinct g.id, bs.sk
      from gr_match g
      join ba_sk bs on bs.ba = g.ba),
    fa_i as materialized (
      select i.id, i.po_number po, i.receipt_number rn,
        regexp_replace(regexp_replace(i.receipt_number, '_[0-9]+$', ''), '_v[0-9]+[.][0-9]+$', '') rs
      from oracle_fusion_intppm_002_interface i
      where coalesce(i.export_status,'') <> 'GATE_FILTERED'
        and i.po_number in (select po from ba_po)),
    fa_cac as materialized (
      select distinct f.id, bs.sk
      from fa_i f
      join ba_po bp on bp.po = f.po
      join gr_match g on g.ba = bp.ba and (f.rn = g.an or f.rs = g.an)
      join ba_sk bs on bs.ba = g.ba),
    gr_all as materialized (
      select id, sk from gr_patp
      union
      select id, sk from gr_cac),
    fa_all as materialized (
      select id, sk from fa_patp
      union
      select id, sk from fa_cac),
    ${grServiceAckCteSql('select id from gr_all', 'gr_ack')},
    fa_ack as materialized (
      select distinct on (a.interface_id_ref) a.interface_id_ref, a.ack_status
      from oracle_fusion_intppm_002_ack a where a.interface_id_ref in (select id from fa_all)
      order by a.interface_id_ref, a.processing_date desc nulls last, a.id desc),
    g_gr as materialized (
      select f.sk, count(distinct f.id) lines,
        count(distinct f.id) filter (where k.ack_status = 'ERROR') err,
        count(distinct f.id) filter (where k.ack_status = 'SUCCESS') ok
      from gr_all f
      left join gr_ack k on k.interface_id_ref = f.id
      group by f.sk),
    g_fa as materialized (
      select f.sk, count(distinct f.id) lines,
        count(distinct f.id) filter (where k.ack_status = 'ERROR') err,
        count(distinct f.id) filter (where k.ack_status = 'SUCCESS') ok
      from fa_all f
      left join fa_ack k on k.interface_id_ref = f.id
      group by f.sk),
    u_line as materialized (
      select u.sk,
        bool_or(${IS_SVC('p')}) has_svc,
        bool_or(not ${IS_SVC('p')}) has_mat
      from u
      join sk on sk.system_key = u.sk
      join mapping_systemkey_po p on p.system_key = sk.system_key and p.transaction_id = sk.transaction_id
      group by u.sk),
    gi_ok as materialized (
      select distinct i.system_key sk
      from oracle_fusion_intinv_006_interface i
      join u on u.sk = i.system_key
      where coalesce(i.export_status,'') <> 'GATE_FILTERED'
        and exists (
          select 1 from oracle_fusion_intinv_006_ack a
          where a.interface_id_ref = i.id and a.ack_status = 'SUCCESS')),
    gr_ready as materialized (
      select u.sk,
        case
          when g.sk is not null then null
          when not coalesce(l.has_svc, false) then 'Blocked: No service line'
          when not coalesce(l.has_mat, false) and c.sk is null then 'Blocked: Awaiting CAC'
          else null
        end block
      from u
      left join u_line l on l.sk = u.sk
      left join g_gr g on g.sk = u.sk
      left join cac_b c on c.sk = u.sk),
    fa_ready as materialized (
      select u.sk,
        case
          when g.sk is not null then null
          when coalesce(l.has_mat, false) and gi.sk is null then 'Blocked: Awaiting GI'
          when coalesce(l.has_svc, false) and (gr.sk is null or gr.ok < gr.lines or gr.err > 0) then 'Blocked: Awaiting GR Service'
          when not coalesce(l.has_mat, false) and not coalesce(l.has_svc, false) then 'Blocked: No asset line'
          else null
        end block
      from u
      left join u_line l on l.sk = u.sk
      left join g_fa g on g.sk = u.sk
      left join gi_ok gi on gi.sk = u.sk
      left join g_gr gr on gr.sk = u.sk),
    -- Not Sent GR Service: satu alasan per system key (prioritas scheduler).
    ns as materialized (
      select u.sk, u.v, u.d, u.p, coalesce(mv.a_svc, 0) a
      from u
      left join mps_val mv on mv.sk = u.sk
      join gr_ready r on r.sk = u.sk and r.block is null
      where not exists (select 1 from g_gr g where g.sk = u.sk)),
    ns_line as materialized (
      select ns.sk,
        bool_or(${IS_SVC('p')}) has_svc,
        bool_or(not ${IS_SVC('p')}) has_mat,
        bool_or(p.po is not null and p.po not in (select po from scope_po)) has_out_po
      from ns
      join sk on sk.system_key = ns.sk
      join mapping_systemkey_po p on p.system_key = sk.system_key and p.transaction_id = sk.transaction_id
      group by ns.sk
      union all
      select ns.sk,
        bool_or(${IS_SVC('p')}),
        bool_or(not ${IS_SVC('p')}),
        bool_or(p.po is not null and p.po not in (select po from scope_po))
      from ns
      join mapping_systemkey_po p on p.system_key = ns.sk
      where not exists (select 1 from sk where sk.system_key = ns.sk)
        and p.status_id in (1,2) and ${IN_PO('p.po')}
      group by ns.sk),
    ns_mps_fa as materialized (
      select distinct on (sk.system_key) sk.system_key sk,
        coalesce(ms.name = 'MPS Fully Approved', false) mps_fa
      from sk
      join ns on ns.sk = sk.system_key
      join mps_transaction t on t.mps_transaction_id = sk.transaction_id
      left join mps_status ms on ms.id = t.status_approval
      order by sk.system_key, t.id desc),
    ns_gi_ok as materialized (
      select distinct i.system_key sk
      from oracle_fusion_intinv_006_interface i
      join ns on ns.sk = i.system_key
      where coalesce(i.export_status,'') <> 'GATE_FILTERED'
        and exists (
          select 1 from oracle_fusion_intinv_006_ack a
          where a.interface_id_ref = i.id and a.ack_status = 'SUCCESS')),
    ns_reason as materialized (
      select ns.sk, ns.v, ns.d, ns.p, ns.a,
        case
          when coalesce(l.has_out_po, false) then 'Non-Fusion PO'
          when exists (select 1 from sk where sk.system_key = ns.sk)
            and not coalesce(mf.mps_fa, false) then 'MPS not Fully Approved'
          when coalesce(l.has_mat, false)
            and not exists (select 1 from patp_b p where p.sk = ns.sk)
            and not exists (select 1 from cac_b c where c.sk = ns.sk)
            then 'Missing send gate'
          else 'Other / not yet exported'
        end s
      from ns
      left join ns_line l on l.sk = ns.sk
      left join ns_mps_fa mf on mf.sk = ns.sk)
    select 'fusionGr' k, v, s, d, p, count(*) n, sum(a)::bigint a from (
      select u.v, u.d, u.p, coalesce(mv.a_svc, 0) a,
        case
          when r.block is not null then r.block
          when g.sk is not null then ${FUNNEL_STATUS}
          when exists (
            select 1 from oracle_fusion_intinv_005_interface gi
            where ${GATE_FAIL_SQL('gi', { serviceHold: true })}
              and coalesce(gi.file_type, '') ilike 'service%'
              and (
                nullif(trim(gi.system_key), '') = u.sk
                or gi.acceptance_number in (select an from patp_an where sk = u.sk)
                or gi.ba_reference in (select an from patp_an where sk = u.sk)
              )
          ) then 'Generate Failure'
          else ${FUNNEL_STATUS}
        end s
      from u
      left join mps_val mv on mv.sk = u.sk
      left join g_gr g on g.sk = u.sk
      left join gr_ready r on r.sk = u.sk) x group by 2,3,4,5
    union all select 'fusionFa' k, v, s, d, p, count(*) n, sum(a)::bigint a from (
      select u.v, u.d, u.p, coalesce(mv.a_all, 0) a,
        case
          when r.block is not null then r.block
          when g.sk is not null then ${FUNNEL_STATUS}
          when exists (
            select 1 from oracle_fusion_intppm_002_interface gi
            join patp_an ba on ba.sk = u.sk
            where ${GATE_FAIL_SQL('gi')}
              and (gi.receipt_number = ba.an or gi.receipt_number like ba.an || '\\_%')
          ) then 'Generate Failure'
          else ${FUNNEL_STATUS}
        end s
      from u
      left join mps_val mv on mv.sk = u.sk
      left join g_fa g on g.sk = u.sk
      left join fa_ready r on r.sk = u.sk) y group by 2,3,4,5
    union all select 'fusionGrNotSent' k, v, s, d, p, count(*) n, sum(a)::bigint a from (
      select v, s, d, p, a from ns_reason) z group by 2,3,4,5`,

  // 1 system key = 1 hitungan; status approval SK pada endorsement TERBARU.
  endorsement: `with e as materialized (
      select distinct on (system_key)
        system_key sk, endorse_number, nullif(vendor_code,'') v,
        ${DT('coalesce(updated_at, created_at)')} d
      from endorsements
      where system_key is not null and system_key <> ''
        and (${IN_PO('po_number')} or ${IN_SK('system_key')})
      order by system_key, coalesce(updated_at, created_at) desc nulls last, endorse_number desc),
    l as materialized (
      select distinct on (e.sk) e.sk, e.v, e.d, h.approval_value
      from e
      left join endorsement_history_approval h on h.system_key = e.sk
      order by e.sk, h.created_at desc nulls last, h.id desc)
    select l.v,
      case when l.approval_value in ('ENDORSE_APPROVED', 'WAITING_REVOKE', 'WAITING_REVOKE_AVP', 'WAITING_REVOKE_VP') then 'Fully Approved'
           when l.approval_value = 'REJECTED' then 'Rejected'
           when l.approval_value = 'REVOKED' then 'Revoked'
           else 'Waiting Approval' end s,
      l.d, sm.project_type::text p, count(*) n
    from l left join sitelist_mt sm on sm.system_key = l.sk group by 1,2,3,4`,

  caf: `with ${CAF_SCOPE_CTE} select nullif(d.vendor_code,'') v, coalesce(cs.label, 'Status ' || d.status) s, ${DT('coalesce(d.modified_date, d.created_date)')} dt, sc.p, count(distinct d.caf_no) n
    from caf_detail d join scope_caf sc on sc.caf_no = d.caf_no left join caf_status cs on cs.status_id = d.status
    group by 1,2,3,4`,

  // Backlog CAF menunggu implementasi. d = modified terakhir per CAF supaya filter tanggal ikut berlaku.
  cafAction: `with ${CAF_SCOPE_CTE} select v, s, d, p, count(*) n from (
      select nullif(cd.vendor_code,'') v, 'Approve Waiting Implementation' s, ${DT('max(coalesce(cd.modified_date, cd.created_date))')} d, sc.p
      from caf_detail cd join scope_caf sc on sc.caf_no = cd.caf_no where cd.status = 12 group by cd.caf_no, 1, 4) x group by 1,2,3,4`,

  cr: `select v, s, dt, p, count(*) n from (
      select ${VENDOR_BY_SYSTEM_KEY('d.sk')} v, d.dt, sm.project_type::text p,
        coalesce(nullif(btrim(cr.cr_status), ''), 'Unknown') s
      from (select c.cr_number, max(c.system_key) sk,
              ${DT('max(c.created_date)')} dt
            from cr_document c where c.cr_type = 'Relocation' and ${IN_PO('c.po_number')} group by c.cr_number) d
      left join change_request cr on cr.cr_number = d.cr_number
      left join sitelist_mt sm on sm.system_key = d.sk) x group by 1,2,3,4`,

  // Page 2 MPS Approved (+ ACK outcomes): netgear_mps_approved_rows + upload file_name.
  // Backfill (file_name ilike 'backfill%') BUKAN Sent — status "Backfill (no ACK expected)".
  // ACK rollup hanya dari line non-backfill. Ada normal+backfill → pakai normal.
  // netgearMpsApprovedAck = subset Success/Waiting/Error (derived di Node).
  ...(() => {
    const base = `tx as materialized (select p.transaction_id, max(p.update_time) ut from mapping_systemkey_po p
          where ${IN_PO('p.po')} and p.transaction_id is not null group by 1),
      okx as materialized (select tx.transaction_id, tx.ut from tx where not exists (select 1 from mapping_systemkey_po q
          where q.transaction_id = tx.transaction_id and q.po is not null and q.po not in (select po from scope_po))),
      m as (select t.mps_transaction_id, max(nullif(t.vendor_code,'')) vc,
          ${DT('greatest(max(t.created_date), max(okx.ut))')} d
        from mps_transaction t join okx on okx.transaction_id = t.mps_transaction_id group by 1),
      b as (select distinct on (t.mps_transaction_id) t.mps_transaction_id, t.status_approval
        from mps_transaction t join m using (mps_transaction_id) order by t.mps_transaction_id, t.id desc),
      sk as materialized (select distinct on (p.system_key) p.system_key, p.transaction_id
        from mapping_systemkey_po p join okx on okx.transaction_id = p.transaction_id
        where p.system_key is not null and p.system_key <> ''
        order by p.system_key, p.update_time desc nulls last, p.transaction_id desc),
      fa as materialized (
        select sk.system_key sk, m.vc v, m.d d
        from sk join b on b.mps_transaction_id = sk.transaction_id
        join m on m.mps_transaction_id = sk.transaction_id
        left join mps_status ms on ms.id = b.status_approval
        where coalesce(ms.name, 'Status ' || b.status_approval) = 'MPS Fully Approved'
          and exists (select 1 from mapping_systemkey_po p
            where p.system_key = sk.system_key and p.transaction_id = sk.transaction_id
              and p.quanty_mapping ~ ${NUM_RE})),
      line as materialized (
        select f.sk, p.transaction_id, p.po, p.material_line_item li, p.status_id
        from fa f
        join sk on sk.system_key = f.sk
        join mapping_systemkey_po p on p.system_key = f.sk and p.transaction_id = sk.transaction_id
        where not ${ZERO_QTY_SQL('p.quanty_mapping')}),
      -- Join lewat indeks (transaction_id, po, material_line_item). Scan system_key di 1.9 juta baris timeout.
      latest as materialized (
        select distinct on (l.sk, coalesce(l.transaction_id,''), coalesce(l.po,''), coalesce(l.li,''))
          l.sk, l.transaction_id, l.po, l.li, r.ack_status, r.upload_log_id,
          r.superseded_at,
          (coalesce(u.file_name,'') ilike 'backfill%') as is_backfill
        from line l
        join netgear_mps_approved_rows r
          on r.system_key = l.sk
         and r.transaction_id = l.transaction_id
         and r.po = l.po
         and r.material_line_item = l.li
        left join netgear_upload_logs u on u.id = r.upload_log_id
        order by l.sk, coalesce(l.transaction_id,''), coalesce(l.po,''), coalesce(l.li,''),
          r.exported_at desc nulls last, r.id desc),
      failed as materialized (
        select distinct upload_log_id, transaction_id
        from netgear_mps_approved_rows
        where ack_status = 'false'),
      standing as materialized (
        select l.* from latest l
        where l.superseded_at is null
          and not exists (
            select 1 from failed f
            where f.upload_log_id = l.upload_log_id
              and f.transaction_id = l.transaction_id)),
      line_st as materialized (
        select l.sk,
          (l.status_id = 7 or s.sk is not null or e.sk is not null) as eligible,
          (s.sk is not null and not s.is_backfill) as sent,
          (s.sk is not null and s.is_backfill) as backfill,
          lower(coalesce(s.ack_status, e.ack_status, '')) as ack,
          (e.sk is not null and lower(coalesce(e.ack_status,'')) in ('false','f','0','error')) as last_err
        from line l
        left join standing s on s.sk = l.sk and s.transaction_id = l.transaction_id
          and s.po = l.po and s.li = l.li
        left join latest e on e.sk = l.sk and e.transaction_id = l.transaction_id
          and e.po = l.po and e.li = l.li),
      agg as materialized (
        select sk,
          count(*) filter (where eligible) elig,
          count(*) filter (where eligible and sent) sent,
          count(*) filter (where eligible and sent and ack in ('true','t','1','success')) ok,
          count(*) filter (where eligible and (last_err or ack in ('false','f','0','error'))) err,
          count(*) filter (where backfill) bf
        from line_st group by sk),
      st as materialized (
        select f.v, f.d, f.sk,
          case
            when coalesce(a.elig, 0) = 0 then 'Blocked: No sendable line'
            when a.sent = a.elig and a.err > 0 and a.ok > 0 then 'Partial ACK'
            when a.sent = a.elig and a.err > 0 then 'ACK Error'
            when a.sent = a.elig and a.ok = a.sent then 'ACK Success'
            when a.sent = a.elig then 'Waiting ACK'
            when a.sent > 0 then 'Partial Sent'
            when a.err > 0 then 'ACK Error'
            when coalesce(a.bf, 0) > 0 then 'Backfill (no ACK expected)'
            else 'Not Sent'
          end s
        from fa f
        left join agg a on a.sk = f.sk)`
    return {
      netgearMpsApproved: `with ${base}
    select st.v, st.s, st.d, sm.project_type::text p, count(*) n
    from st left join sitelist_mt sm on sm.system_key = st.sk group by 1,2,3,4`,
    }
  })(),

  netgearTaggingMos: NETGEAR_TAGGING_WITH_MPS_ACK('MOS'),
  netgearTaggingGreen: NETGEAR_TAGGING_WITH_MPS_ACK('GREEN'),

  // Dibangun dinamis di main(): hanya vendor yang dipakai (DBX memotong sel >200 karakter, jadi jangan string_agg).
}

// ---------- Guard read-only ----------
const WRITE_RE = /\b(insert|update|delete|drop|truncate|alter|create|grant|revoke|copy|call|do)\b/i
function assertReadOnly(sql) {
  if (!/^\s*(select|with)\b/i.test(sql)) throw new Error('Hanya SELECT/WITH yang diizinkan')
  if (WRITE_RE.test(sql)) throw new Error('Keyword non-read terdeteksi')
}

// ---------- Runner: pg (pool + paralel untuk query independen) ----------
async function makePgRunner() {
  const { default: pg } = await import('pg')
  // Pool kecil. connectionTimeout >= heavy statement timeout (antrian slot = connect time).
  const poolSize = Math.min(6, Math.max(2, Number(process.env.SANITATION_PG_POOL) || 6))
  const pool = new pg.Pool({
    connectionString: process.env.PMIS_DATABASE_URL,
    max: poolSize,
    connectionTimeoutMillis: HEAVY_TIMEOUT_MS,
    idleTimeoutMillis: 60_000,
    allowExitOnIdle: true,
  })
  pool.on('error', (err) => {
    if (VERBOSE) console.error('[sanitation] pool error:', err.message)
  })
  return {
    parallel: true,
    /** Temp-table collectors (Site Transfer A+B) need a writable session. */
    supportsTemp: true,
    /** Satu connect dulu — DB mati gagal 1× timeout, bukan N query × timeout. */
    async ping() {
      const client = await pool.connect()
      client.release()
    },
    /**
     * Dedicated client for multi-step collectors (temp tables). Not read-only.
     * @param {(client: import('pg').PoolClient) => Promise<T>} fn
     * @param {{ timeoutMs?: number }} [opts]
     * @template T
     */
    async withClient(fn, opts = {}) {
      const timeoutMs = Math.max(1, Number(opts.timeoutMs) || QUERY_TIMEOUT_MS)
      const client = await pool.connect()
      const onErr = (err) => {
        if (VERBOSE) console.error('[sanitation] client error:', err.message)
      }
      client.on('error', onErr)
      try {
        await client.query(`set statement_timeout = ${timeoutMs}`)
        await client.query('set lock_timeout = 2000')
        await client.query("set work_mem = '256MB'")
        await client.query('set jit = off')
        return await fn(client)
      } finally {
        client.removeListener('error', onErr)
        client.release()
      }
    },
    /** @param {string} sql @param {{ timeoutMs?: number }} [opts] */
    async rows(sql, opts = {}) {
      const timeoutMs = Math.max(1, Number(opts.timeoutMs) || QUERY_TIMEOUT_MS)
      const client = await pool.connect()
      const onErr = (err) => {
        if (VERBOSE) console.error('[sanitation] client error:', err.message)
      }
      client.on('error', onErr)
      try {
        await client.query(`set statement_timeout = ${timeoutMs}`)
        await client.query('set lock_timeout = 2000')
        await client.query('begin read only')
        await client.query("set local work_mem = '256MB'")
        await client.query('set local jit = off')
        const res = await client.query(sql)
        await client.query('rollback').catch(() => {})
        return res.rows
      } finally {
        client.removeListener('error', onErr)
        client.release()
      }
    },
    async close() {
      await pool.end()
    },
  }
}

/** Jalankan job dengan batas concurrency (hindari N query berat paralel ke DB yang sama). */
async function runWithConcurrency(fns, limit) {
  const n = Math.max(1, Math.min(limit, fns.length || 1))
  let i = 0
  await Promise.all(Array.from({ length: n }, async () => {
    while (i < fns.length) {
      const idx = i++
      await fns[idx]()
    }
  }))
}

// ---------- Runner: DBX (stdio JSON-RPC) ----------
async function makeDbxRunner() {
  const p = spawn(DBX_PATH, [], { stdio: ['pipe', 'pipe', 'ignore'] })
  let buf = ''
  const waiters = []
  p.stdout.on('data', (d) => {
    buf += d.toString('utf8')
    let i
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim()
      buf = buf.slice(i + 1)
      if (line && waiters.length) waiters.shift()(line)
    }
  })
  const recv = () =>
    new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error('DBX timeout')), QUERY_TIMEOUT_MS)
      waiters.push((l) => { clearTimeout(t); res(l) })
    })
  const send = (o) => p.stdin.write(JSON.stringify(o) + '\n')
  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'sanitation', version: '1' } } })
  await recv()
  send({ jsonrpc: '2.0', method: 'notifications/initialized' })
  let id = 2
  const PAGE = 100 // DBX membatasi hasil 100 baris per query -> paginasi
  async function page(sql) {
    send({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name: 'dbx_execute_query', arguments: { connection_name: DBX_CONNECTION, database: PMIS_DB, sql } } })
    const msg = JSON.parse(await recv())
    if (msg.error) throw new Error(`DBX error: ${msg.error.message}`)
    const text = msg.result?.content?.[0]?.text || ''
    if (msg.result?.isError) throw new Error(`DBX query error: ${text.slice(0, 300)}`)
    const lines = text.split('\n').filter((l) => l.startsWith('|'))
    if (lines.length < 2) return []
    const cols = lines[0].split('|').slice(1, -1).map((s) => s.trim())
    return lines.slice(2).map((l) => {
      const vals = l.split('|').slice(1, -1).map((s) => s.trim())
      return Object.fromEntries(cols.map((c, i) => [c, vals[i] === 'NULL' ? null : vals[i]]))
    })
  }
  return {
    parallel: false,
    async rows(sql) {
      if (process.env.SANITATION_COUNT) { // debug: total + jumlah baris tanpa paginasi (ukur waktu server saja)
        const g = sql.includes("'patpGi' k")
        return await page(`select ${g ? 'k,' : ''} sum(n) n, count(*) r from (${sql}) q ${g ? 'group by k' : ''}`)
      }
      const all = []
      for (let off = 0; ; off += PAGE) {
        const part = await page(`select * from (${sql}) q order by q::text limit ${PAGE} offset ${off}`)
        all.push(...part)
        if (part.length < PAGE) return all
        if (off > 50_000) throw new Error('Terlalu banyak baris (paginasi DBX)')
      }
    },
    async close() { p.kill() },
  }
}

// ---------- Normalisasi status + tone ----------
function normalizeStatus(raw) {
  let s = String(raw ?? '').replace(/[\u2013\u2014]/g, '-').replace(/\s+/g, ' ').trim()
  if (!s) return 'Unknown'
  s = s.replace(/\s*-\s*/g, ' - ')
  s = s.replace(/^Waiting for Approval (VP|AVP|SVP|Staff)\b.*$/i, 'Waiting for Approval - $1')
  s = s.replace(/^Waiting Paralel Approval.*$/i, 'Waiting Parallel Approval')
  s = s.replace(/^Waiting for Approval - (VP|AVP|SVP|Staff)\b.*$/i, 'Waiting for Approval - $1')
  s = s.replace(/^Waiting for Approval - Staff\b.*$/i, 'Waiting for Approval - Staff')
  s = s.replace(/\s+:\s*$/, '')
  return s
}
function toneOf(label) {
  const l = label.toLowerCase()
  // Anomaly rows first — labels may contain "ACK Success" as negated text.
  if (/^anomaly:/.test(l) && /ack error|without mps export/.test(l)) return 'bad'
  if (/^anomaly:/.test(l)) return 'wait'
  if (/reject|cancel|dropped|ack error|^error$|generate failure/.test(l)) return 'bad'
  if (/fully approved|fully implemented|fully gr|fully gi|ready to mos|tagging mos|^approved|ack success|gr selesai di sap|has bf on master tracker/.test(l)) return 'ok'
  if (/^backfill\b/.test(l)) return 'neutral'
  // Partial ACK before generic "ack success" ok-match is avoided by checking partial first via "partial|waiting|..."
  if (/^blocked:|partial sent|partial ack|partial success|waiting|progress|draft|reserved|ready|await|pending|no workflow|not sent|generating|not approved|\bneed\b/.test(l)) return 'wait'
  return 'neutral'
}

const n = (v) => Number(v ?? 0) || 0
function toRows(rows, { normalize = true } = {}) {
  const agg = new Map()
  for (const r of rows) {
    const v = r.v || UNKNOWN_VENDOR
    const s = normalize ? normalizeStatus(r.s) : r.s
    const d = r.d || r.dt || null
    const p = r.p ? String(r.p) : UNKNOWN_PT
    const key = `${v}\u0000${s}\u0000${d}\u0000${p}`
    const cur = agg.get(key) || { v, s, d, p, t: toneOf(s), n: 0, x: 0, a: 0, hasA: false, ao: 0, au: 0, hasSplit: false }
    cur.n += n(r.n)
    cur.x += n(r.x)
    if (r.a !== undefined) { cur.a += n(r.a); cur.hasA = true }
    if ((r.s === 'Partial ACK' || r.s === 'Partial Success') && (r.ao !== undefined || r.au !== undefined)) {
      cur.ao += n(r.ao)
      cur.au += n(r.au)
      cur.hasSplit = true
    }
    agg.set(key, cur)
  }
  return [...agg.values()].map((r) => {
    const o = r.x ? { v: r.v, s: r.s, d: r.d, p: r.p, t: r.t, n: r.n, x: r.x } : { v: r.v, s: r.s, d: r.d, p: r.p, t: r.t, n: r.n }
    if (r.hasA) o.a = r.a
    if (r.hasSplit) {
      o.ao = Math.round(r.ao)
      // Keep the two parts equal to the displayed Partial ACK value after rounding.
      o.au = r.hasA ? Math.round(r.a) - o.ao : Math.round(r.au)
    }
    return o
  })
}

function toErrorRows(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return []
  const agg = new Map()
  for (const r of rows) {
    const v = r.v || UNKNOWN_VENDOR
    const s = normalizeErrorLabel(r.s)
    const ss = r.ss ? String(r.ss) : undefined
    const d = r.d || r.dt || null
    const p = r.p ? String(r.p) : UNKNOWN_PT
    const key = `${v}\u0000${ss ?? ''}\u0000${s}\u0000${d}\u0000${p}`
    const cur = agg.get(key) || { v, s, d, p, t: 'bad', n: 0, ...(ss ? { ss } : {}) }
    cur.n += n(r.n)
    agg.set(key, cur)
  }
  return [...agg.values()]
}

function hasTun0() {
  try { return execSync('ip -br addr show tun0', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().includes('tun0') } catch { return false }
}

async function writeSnapshot(payload) {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!url || !key) throw new Error('NEXT_PUBLIC_SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY belum tersedia')
  const res = await fetch(`${url}/rest/v1/sanitation_report_snapshots?on_conflict=id`, {
    method: 'POST',
    headers: { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify([{ id: 'latest', generated_at: payload.generatedAt, payload }]),
    signal: AbortSignal.timeout(QUERY_TIMEOUT_MS),
  })
  if (!res.ok) throw new Error(`Supabase write gagal: HTTP ${res.status}`)
}

/** Baca snapshot latest dari Supabase (untuk inherit modul bila query gagal/di-skip). */
async function readLatestSnapshot() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!url || !key) return null
  const res = await fetch(`${url}/rest/v1/sanitation_report_snapshots?id=eq.latest&select=payload`, {
    headers: { apikey: key, Authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(60_000),
  })
  if (!res.ok) return null
  const rows = await res.json()
  return rows?.[0]?.payload || null
}

async function main() {
  if (REQUIRE_VPN && !hasTun0()) {
    console.log('[sanitation] VPN tun0 tidak aktif - dilewati, snapshot lama dipertahankan')
    return
  }
  const started = Date.now()
  const runner = process.env.PMIS_DATABASE_URL ? await makePgRunner() : await makeDbxRunner()
  if (VERBOSE) {
    const mode = process.env.PMIS_DATABASE_URL ? 'pg' : 'dbx'
    const host = process.env.PMIS_DATABASE_URL?.replace(/^.*@/, '').replace(/\/.*$/, '') || DBX_CONNECTION
    console.error(`[sanitation] runner=${mode} host=${host}`)
  }
  const timings = {}
  const raw = {}
  const failed = []
  try {
    if (typeof runner.ping === 'function') await runner.ping()
    if (SKIP_PATP_ON_DBX) console.error('[sanitation] DBX: skip patpAll/patpFunnel (timeout 60s) — inherit snapshot lama; paksa: SANITATION_FORCE_PATP=1')
    // Alias: fusionFa/Gr → fusionAll; ACK Netgear → query Sent (ACK di-derive di Node).
    const onlySet = ONLY
      ? new Set(ONLY.flatMap((n) => {
          if (n === 'fusionFa' || n === 'fusionGr') return ['fusionAll']
          if (n === 'netgearMpsApprovedAck') return ['netgearMpsApproved']
          return [n]
        }))
      : null
    // Query berat: timeout longgar. Wave 1 = ringan (cepat paralel), wave 2 = berat (aman).
    const HEAVY = new Set([
      'patpAll', 'patpFunnel', 'cacAll', 'fusionAll', 'baseline', 'endorsement', 'siteTransfer',
      'patpScopeVal', 'netgearTaggingMos', 'netgearTaggingGreen', 'netgearMpsApproved',
      'page2MatcGr', 'page2Gi',
    ])
    // Perkiraan durasi menurun (dari log nyata) untuk urutan start job berat.
    const HEAVY_ORDER = ['siteTransfer', 'fusionAll', 'page2Gi', 'page2MatcGr', 'patpFunnel', 'patpAll', 'netgearTaggingGreen', 'cacAll', 'netgearMpsApproved', 'netgearTaggingMos', 'baseline', 'endorsement']
    // PG full run: patpScope sudah di patpAll — skip patpScopeVal agar tidak dobel PATP_BASE.
    const skipScopeVal = USE_PG && !onlySet
    const lightLimit = Math.max(1, Number(process.env.SANITATION_PG_CONCURRENCY) || 4)
    const heavyLimit = Math.max(1, Number(process.env.SANITATION_PG_HEAVY_CONCURRENCY) || 3)
    const PG_SHARED_MODULES = new Set([
      'mps', 'mpsReserved', 'mpsMaterial', 'baseline', 'matc', 'matcGr',
      'patpAll', 'patpFunnel', 'cacAll', 'fusionAll',
    ])
    const usePgPipeline = Boolean(
      USE_PG && !onlySet && !SCOPE_LIMIT && runner.supportsTemp && typeof runner.withClient === 'function',
    )
    if (VERBOSE && runner.parallel) {
      console.error(
        `[sanitation] pg light=${lightLimit} heavy=${heavyLimit}, heavy timeout=${HEAVY_TIMEOUT_MS}ms${usePgPipeline ? ' (shared temp pipeline)' : ''}`,
      )
    }
    const lightJobs = []
    const heavyJobs = []
    for (const [name, rawSql] of Object.entries(Q)) {
      if (usePgPipeline && PG_SHARED_MODULES.has(name)) continue
      if (onlySet && !onlySet.has(name)) {
        raw[name] = []
        timings[name] = 0
        continue
      }
      if (skipScopeVal && name === 'patpScopeVal') {
        raw[name] = []
        timings[name] = 0
        if (VERBOSE) console.error('[sanitation] patpScopeVal: skip (sudah di patpAll)')
        continue
      }
      if (SKIP_PATP_ON_DBX && (name === 'patpAll' || name === 'patpFunnel')) {
          raw[name] = []
          timings[name] = 0
          failed.push(name)
          if (VERBOSE) console.error(`[sanitation] ${name}: skip (DBX)`)
        continue
      }
      const timeoutMs = HEAVY.has(name) ? HEAVY_TIMEOUT_MS : QUERY_TIMEOUT_MS
      const job = async () => {
        const t = Date.now()
        try {
          if (name === 'siteTransfer' && runner.supportsTemp && typeof runner.withClient === 'function') {
            // Filter A+B via temp tables (CTE tunggal terlalu lambat).
            raw[name] = await runner.withClient(
              (client) => collectSiteTransferRows(client, {
                migSkCte: MIG_SK_CTE,
                scopePoSql: SCOPE_PO_SQL,
                numRe: NUM_RE,
                deadStatus: ST_DEAD,
                lineKey: ST_LINE_KEY,
                moveQty: ST_MOVE_QTY,
                projectOf: ST_PROJECT_OF,
                dt: DT,
                inPo: IN_PO,
                log: VERBOSE ? (msg) => console.error(`[sanitation] ${msg}`) : undefined,
                onErrorRows: (errRows) => { raw.siteTransferErrors = errRows },
              }),
              { timeoutMs },
            )
          } else if (name === 'page2MatcGr' && runner.supportsTemp && typeof runner.withClient === 'function') {
            raw[name] = await runner.withClient(
              (client) => collectPage2MatcGrRows(client, {
                scopePoSql: SCOPE_PO_SQL,
                numRe: NUM_RE,
                isSvc: IS_SVC,
                greenSvc: SVC_SQL,
                zeroQtySql: ZERO_QTY_SQL('p.quanty_mapping'),
                dt: DT,
                log: VERBOSE ? (msg) => console.error(`[sanitation] ${msg}`) : undefined,
                onErrorRows: (errRows) => { raw.page2MatcGrErrors = errRows },
              }),
              { timeoutMs },
            )
          } else if (name === 'page2Gi' && runner.supportsTemp && typeof runner.withClient === 'function') {
            raw[name] = await runner.withClient(
              (client) => collectPage2GiRows(client, {
                scopePoSql: SCOPE_PO_SQL,
                numRe: NUM_RE,
                isSvc: SVC_SQL,
                zeroQtySql: ZERO_QTY_SQL('p.quanty_mapping'),
                qtySql: (col) => QTY_SQL(col, NUM_RE),
                acceptedSql: ACCEPTED_SQL('la'),
                funnelStatus: FUNNEL_STATUS,
                dt: DT,
                log: VERBOSE ? (msg) => console.error(`[sanitation] ${msg}`) : undefined,
                onErrorRows: (errRows) => { raw.page2GiErrors = errRows },
              }),
              { timeoutMs },
            )
          } else if (name === 'fusionAll' && runner.supportsTemp && typeof runner.withClient === 'function') {
            raw[name] = await runner.withClient(
              (client) => collectFusionAllRows(client, {
                scopePoSql: SCOPE_PO_SQL,
                numRe: NUM_RE,
                isSvc: IS_SVC,
                dt: DT,
                funnelStatus: FUNNEL_STATUS,
                log: VERBOSE ? (msg) => console.error(`[sanitation] ${msg}`) : undefined,
                onErrorRows: (errRows) => { raw.fusionAllErrors = errRows },
              }),
              { timeoutMs },
            )
          } else if (name === 'netgearMpsApproved' && runner.supportsTemp && typeof runner.withClient === 'function') {
            raw[name] = await runner.withClient(
              (client) => collectNetgearMpsApprovedRows(client, {
                scopePoSql: SCOPE_PO_SQL,
                numRe: NUM_RE,
                zeroQtySql: ZERO_QTY_SQL('p.quanty_mapping'),
                dt: DT,
                log: VERBOSE ? (msg) => console.error(`[sanitation] ${msg}`) : undefined,
                onErrorRows: (errRows) => { raw.netgearMpsApprovedErrors = errRows },
              }),
              { timeoutMs },
            )
          } else {
            const sql = withScope(rawSql)
            assertReadOnly(sql)
            raw[name] = await runner.rows(sql, { timeoutMs })
          }
          timings[name] = Date.now() - t
          if (VERBOSE) console.error(`[sanitation] ${name}: ${process.env.SANITATION_COUNT ? JSON.stringify(raw[name]) : raw[name].length + ' baris'}, ${timings[name]} ms`)
        } catch (e) {
          timings[name] = Date.now() - t
          failed.push(name)
          raw[name] = []
          console.error(`[sanitation] ${name}: GAGAL (${timings[name]} ms) — ${e.message}`)
        }
      }
      ;(HEAVY.has(name) ? heavyJobs : lightJobs).push({ name, job })
    }
    // Terlama dulu (LPT) → makespan terpendek dengan slot heavy terbatas.
    const heavyRank = (n) => { const i = HEAVY_ORDER.indexOf(n); return i < 0 ? HEAVY_ORDER.length : i }
    heavyJobs.sort((a, b) => heavyRank(a.name) - heavyRank(b.name))
    if (runner.parallel) {
      const sharedTrack = usePgPipeline
        ? (async () => {
            try {
              await runner.withClient(
                (client) => collectPgSharedPipeline(client, {
                  dt: DT,
                  numRe: NUM_RE,
                  isSvc: IS_SVC,
                  page1Svc: PAGE1_SVC,
                  wfLabel: WF_LABEL,
                  wfLatest: WF_LATEST,
                  vendorBySk: VENDOR_BY_SYSTEM_KEY,
                  baScope: BA_SCOPE,
                  funnelStatus: FUNNEL_STATUS,
                  raw,
                  timings,
                  log: VERBOSE ? (msg) => console.error(`[sanitation] ${msg}`) : undefined,
                }),
                { timeoutMs: HEAVY_TIMEOUT_MS },
              )
            } catch (e) {
              for (const m of PG_SHARED_MODULES) {
                if (!raw[m]) { failed.push(m); raw[m] = [] }
              }
              console.error(`[sanitation] pg_pipeline: GAGAL — ${e.message}`)
            }
          })()
        : null
      // Ringan, berat, dan shared temp pipeline jalan bersamaan.
      await Promise.all([
        sharedTrack,
        lightJobs.length ? runWithConcurrency(lightJobs.map((j) => j.job), usePgPipeline ? Math.min(3, lightLimit) : lightLimit) : null,
        heavyJobs.length ? runWithConcurrency(heavyJobs.map((j) => j.job), heavyLimit) : null,
      ])
    } else {
      for (const { job } of lightJobs) await job()
      for (const { job } of heavyJobs) await job()
    }
    if (DRY && process.env.SANITATION_DUMP_RAW) {
      writeFileSync(process.env.SANITATION_DUMP_RAW, JSON.stringify(raw))
    }
    // ACK = subset Sent (tanpa query kedua; data identik filter status).
    if ((!onlySet || onlySet.has('netgearMpsApproved') || onlySet.has('netgearMpsApprovedAck'))
      && Array.isArray(raw.netgearMpsApproved) && raw.netgearMpsApproved.length) {
      const tAck = Date.now()
      raw.netgearMpsApprovedAck = raw.netgearMpsApproved.filter((r) =>
        r.s === 'ACK Success' || r.s === 'Waiting ACK' || r.s === 'ACK Error' || r.s === 'Partial ACK')
      timings.netgearMpsApprovedAck = Date.now() - tAck
      if (VERBOSE) console.error(`[sanitation] netgearMpsApprovedAck: ${raw.netgearMpsApprovedAck.length} baris (derived), ${timings.netgearMpsApprovedAck} ms`)
    } else if (!raw.netgearMpsApprovedAck) {
      raw.netgearMpsApprovedAck = []
    }
    const codes = [...new Set(Object.values(raw).flat().map((r) => r.v).filter(Boolean))]
    const t0 = Date.now()
    const vendorSql = codes.length
      ? `select code, trim(name) as vname from master_vendor where code in (${codes.map((c) => `'${String(c).replace(/'/g, "''")}'`).join(',')})`
      : null
    if (vendorSql) assertReadOnly(vendorSql)
    const ptSql = 'select id::text as id, trim(name) as name from master_project_type_code'
    assertReadOnly(ptSql)
    const [vendorsRes, ptRes] = await Promise.all([
      (async () => {
    try {
          return vendorSql ? await runner.rows(vendorSql) : []
    } catch (e) {
      console.error(`[sanitation] vendors: GAGAL — ${e.message}`)
          return []
        }
      })(),
      (async () => {
        try {
          return await runner.rows(ptSql)
        } catch (e) {
          console.error(`[sanitation] projectTypes: GAGAL — ${e.message}`)
          return []
        }
      })(),
    ])
    raw.vendors = vendorsRes
    raw.projectTypes = ptRes
    timings.vendors = Date.now() - t0
  } finally {
    await runner.close()
  }
  if (USE_PG && failed.length && !ONLY) throw new Error(`Query gagal; snapshot lama dipertahankan: ${failed.join(', ')}`)

  const part = (k) => [...(raw.patpAll || []), ...(raw.patpFunnel || [])].filter((r) => r.k === k)
  const cacPart = (k) => (raw.cacAll || []).filter((r) => r.k === k)
  const fusionPart = (k) => (raw.fusionAll || []).filter((r) => r.k === k)
  // a_svc dihitung sekali di query mps/mpsReserved (hindari query mpsService terpisah ~4 mnt di DBX).
  const mpsRaw = raw.mps || []
  const mpsResRaw = raw.mpsReserved || []
  const dropSvc = (rows) => rows.map(({ a_svc, ...r }) => r)
  const asService = (rows) => rows.map(({ a, a_svc, ...r }) => ({ ...r, a: a_svc }))
  const modules = {
    baseline: toRows(raw.baseline),
    mps: toRows(dropSvc(mpsRaw)),
    mpsReserved: toRows(dropSvc(mpsResRaw), { normalize: false }),
    mpsMaterial: toRows(raw.mpsMaterial),
    siteTransfer: toRows(raw.siteTransfer),
    mpsService: toRows([...asService(mpsRaw), ...asService(mpsResRaw)], { normalize: false }),
    matc: toRows(raw.matc),
    matcGr: toRows(raw.matcGr),
    page2MatcGr: toRows(raw.page2MatcGr),
    page2Gi: toRows(raw.page2Gi),
    fatp: toRows(part('fatp').map(({ a, ...r }) => r)),
    fatpScope: toRows(part('fatpScope').map(({ a, ...r }) => r), { normalize: false }),
    patp: toRows(part('patp')),
    // Of-Y Rp = valuasi MPS/PO (semua line IDR) untuk universe patp_need.
    // Di DBX patpAll sering di-skip → pakai query ringan patpScopeVal.
    patpScope: toRows(part('patpScope').length ? part('patpScope') : (raw.patpScopeVal || []), { normalize: false }),
    patpGi: toRows(part('patpGi')),
    patpGr: toRows(part('patpGr')),
    patpFa: toRows(part('patpFa')),
    cac: toRows(cacPart('cac')),
    cacGr: toRows(cacPart('cacGr')),
    cacFa: toRows(cacPart('cacFa')),
    // Page 2 Fixed Asset / GR Service = PATP ∪ CAC (dari fusionAll; fallback nama lama).
    fusionFa: toRows(fusionPart('fusionFa').length ? fusionPart('fusionFa') : (raw.fusionFa || [])),
    fusionGr: toRows(fusionPart('fusionGr').length ? fusionPart('fusionGr') : (raw.fusionGr || [])),
    fusionGrNotSent: toRows(fusionPart('fusionGrNotSent')),
    endorsement: toRows(raw.endorsement),
    caf: toRows(raw.caf),
    crRelocation: toRows(raw.cr),
    cafAction: toRows(raw.cafAction, { normalize: false }),
    // Page 2 — Netgear interface legs (Fusion legs reuse siteTransfer/matcGr/patpGi/patpGr/patpFa above).
    netgearMpsApproved: toRows(raw.netgearMpsApproved),
    netgearMpsApprovedAck: toRows(raw.netgearMpsApprovedAck),
    netgearTaggingMos: toRows(raw.netgearTaggingMos, { normalize: false }),
    netgearTaggingGreen: toRows(raw.netgearTaggingGreen),
    // Error message breakdowns for ACK Error / Partial ACK drilldowns.
    netgearMpsApprovedErrors: toErrorRows(raw.netgearMpsApprovedErrors),
    page2MatcGrErrors: toErrorRows(raw.page2MatcGrErrors),
    siteTransferErrors: toErrorRows(raw.siteTransferErrors),
    page2GiErrors: toErrorRows(raw.page2GiErrors),
    fusionGrErrors: toErrorRows((raw.fusionAllErrors || []).filter((r) => r.k === 'fusionGrErrors')),
    fusionFaErrors: toErrorRows((raw.fusionAllErrors || []).filter((r) => r.k === 'fusionFaErrors')),
  }

  // Inherit modul kosong dari snapshot sebelumnya (query timeout DBX / SANITATION_ONLY).
  if (failed.length || ONLY) {
    const prev = await readLatestSnapshot()
    if (prev?.modules) {
      let inherited = 0
      for (const [k, rows] of Object.entries(prev.modules)) {
        if ((!modules[k] || modules[k].length === 0) && Array.isArray(rows) && rows.length > 0) {
          modules[k] = rows
          inherited++
          console.error(`[sanitation] inherit ${k} dari snapshot sebelumnya (${rows.length} baris)`)
        }
      }
      if (inherited) console.error(`[sanitation] ${inherited} modul di-inherit; gagal/skip: ${(failed.length ? failed : ONLY).join(',')}`)
    } else if (failed.length) {
      console.error(`[sanitation] peringatan: ${failed.join(',')} gagal dan tidak ada snapshot lama untuk di-inherit`)
    }
  }

  const nameByCode = new Map(raw.vendors.filter((r) => r.vname).map((r) => [r.code, r.vname]))
  const usedCodes = new Set(Object.values(modules).flat().map((r) => r.v))
  let vendors = [...usedCodes]
    .map((code) => ({ code, name: code === UNKNOWN_VENDOR ? 'Unknown vendor' : nameByCode.get(code) || code }))
    .sort((a, b) => a.name.localeCompare(b.name))
  if (nameByCode.size === 0) {
    const prev = await readLatestSnapshot()
    if (prev?.vendors?.length) {
      const prevMap = new Map(prev.vendors.map((v) => [v.code, v.name]))
      vendors = [...usedCodes]
        .map((code) => ({ code, name: code === UNKNOWN_VENDOR ? 'Unknown vendor' : prevMap.get(code) || code }))
        .sort((a, b) => a.name.localeCompare(b.name))
      console.error('[sanitation] inherit vendors dari snapshot sebelumnya')
    } else {
      throw new Error('master_vendor kosong / gagal dibaca')
    }
  }

  const ptNameById = new Map((raw.projectTypes || []).filter((r) => r.name).map((r) => [String(r.id), r.name]))
  const usedPts = new Set(Object.values(modules).flat().map((r) => r.p).filter(Boolean))
  const projectTypes = [...usedPts]
    .map((id) => ({ id, name: id === UNKNOWN_PT ? 'Unknown' : ptNameById.get(id) || id }))
    .sort((a, b) => (a.id === UNKNOWN_PT ? 1 : b.id === UNKNOWN_PT ? -1 : a.name.localeCompare(b.name)))

  const earliest = Object.values(modules).flat().map((r) => r.d).filter(Boolean).sort()[0] || null
  const payload = {
    version: 3,
    generatedAt: new Date().toISOString(),
    since: earliest,
    scope: 'sap-fusion,fusion',
    dailyDays: BUCKET_DAYS,
    durationMs: Date.now() - started,
    timings,
    failedQueries: failed.length ? failed : undefined,
    vendors,
    projectTypes,
    modules,
  }

  const totals = Object.fromEntries(
    Object.entries(modules).map(([k, rows]) => [k, rows.reduce((s, r) => s + r.n, 0)]),
  )
  const unknownShare = Object.fromEntries(
    ['matc', 'crRelocation', 'mps', 'baseline', 'caf', 'fatp', 'patp', 'cac', 'endorsement'].map((k) => {
      const tot = totals[k] || 1
      const unk = modules[k].filter((r) => r.v === UNKNOWN_VENDOR).reduce((s, r) => s + r.n, 0)
      return [k, `${((1 - unk / tot) * 100).toFixed(1)}%`]
    }),
  )

  const amounts = Object.fromEntries(
    Object.entries(modules)
      .map(([k, rows]) => [k, rows.reduce((s, r) => s + (r.a || 0), 0)])
      .filter(([, a]) => a > 0),
  )
  if (DRY) {
    console.log(JSON.stringify({ totals, amounts, vendorCoverage: unknownShare, vendors: vendors.length, timings, durationMs: payload.durationMs, bytes: JSON.stringify(payload).length }, null, 2))
  } else {
    await writeSnapshot(payload)
    console.log(`[sanitation] snapshot v3 ditulis (${payload.durationMs} ms, ${JSON.stringify(payload).length} bytes)`)
  }
}

main().catch((e) => {
  console.error('[sanitation] GAGAL:', e.message)
  process.exit(1)
})
