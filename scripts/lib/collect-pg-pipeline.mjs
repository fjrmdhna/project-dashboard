/**
 * Shared indexed temp-table pipeline for PostgreSQL (`pg`) full snapshot runs.
 *
 * Eliminates repeated scans across modules:
 *   - Computes scope_po, tp_idr (latest IDR net_price per PO+line), tx, okx, sk, txsk once.
 *   - Computes mps + mpsMaterial + mpsService + mpsReserved in a single pass.
 *   - Shares PATP_BASE + CAC results into patpAll, patpFunnel, cacAll, and fusionAll.
 *   - Shares t_ng_uni across netgearMpsApproved, netgearTaggingMos, and netgearTaggingGreen.
 *
 * Business rules and totals are strictly identical to the standalone CTE queries in
 * scripts/sanitation-snapshot.mjs (which remain intact for DBX / --only / --scope-limit).
 */

/**
 * Run the shared-session PG pipeline and populate `raw` and `timings`.
 * @param {import('pg').PoolClient} client
 * @param {{
 *   dt: (expr: string) => string,
 *   numRe: string,
 *   isSvc: (alias: string) => string,
 *   wfLabel: string,
 *   wfLatest: (type: string, key: string) => string,
 *   vendorBySk: (key: string) => string,
 *   baScope: (table: string, col: string) => string,
 *   funnelStatus: string,
 *   raw: Record<string, any[]>,
 *   timings: Record<string, number>,
 *   log?: (msg: string) => void,
 * }} opts
 */
import { createScopedOkx } from './collect-okx.mjs'
import { prepareFusionLineValues } from './fusion-line-values.mjs'
import { prepareMasterTrackerJson } from './mt-json-cache.mjs'
import { collectCacAll } from './collect-cac-all.mjs'
import { importCacTables, runCacInParallel } from './cac-parallel.mjs'
import { normalizeErrorSql } from './error-normalize.mjs'
import { GATE_FAIL_SQL, grServiceAckTableSql, sapOkTableSql } from './fusion-pmis.mjs'

export async function collectPgSharedPipeline(client, opts) {
  const {
    dt,
    numRe,
    isSvc,
    page1Svc = isSvc,
    wfLabel,
    wfLatest,
    vendorBySk,
    baScope,
    funnelStatus,
    raw,
    timings,
    log = () => {},
  } = opts

  const exec = async (name, fn) => {
    const t0 = Date.now()
    const res = await fn()
    const ms = Date.now() - t0
    timings[name] = ms
    if (Array.isArray(res)) {
      raw[name] = res
      log(`${name}: ${res.length} baris, ${ms} ms`)
    } else {
      log(`${name}: ${ms} ms`)
    }
  }

  // CAC does not depend on PATP, so it runs on its own connection at the same time.
  const cacParallel = process.env.PMIS_DATABASE_URL && process.env.SANITATION_CAC_PARALLEL !== '0'
    ? runCacInParallel({
        connectionString: process.env.PMIS_DATABASE_URL,
        timeoutMs: 600000,
        numRe,
        opts: { dt, numRe, page1Svc, wfLabel, funnelStatus },
      }).then(
        (result) => ({ ok: true, ...result }),
        (error) => ({ ok: false, error }),
      )
    : null

  // 1. Foundation tables (shared across almost every module)
  await exec('pg_base', async () => {
    await client.query(`
      create temp table t_scope_po as
      select po_number po from transaction_po
      where sync_source = 'fusion' and po_number is not null
      union
      select po_number from transaction_po
      where sync_source = 'sap-fusion' and po_number is not null;
      create index on t_scope_po (po);
      analyze t_scope_po;

      create temp table t_tp_idr as
      select distinct on (t.po_number, t.line_subline)
        t.po_number po, t.line_subline li, t.net_price::numeric np
      from transaction_po t
      join t_scope_po sp on sp.po = t.po_number
      where upper(trim(coalesce(t.currency,''))) = 'IDR'
        and t.net_price ~ ${numRe}
      order by t.po_number, t.line_subline, t.created_at desc, t.id desc;
      create index on t_tp_idr (po, li);
    `)
    await createScopedOkx(client, { scopeTable: 't_scope_po', prefix: 't' })
    await client.query(`
      create temp table t_sk as
      select distinct on (p.system_key) p.system_key, p.transaction_id
      from mapping_systemkey_po p
      join t_okx okx on okx.transaction_id = p.transaction_id
      where p.system_key is not null and p.system_key <> ''
      order by p.system_key, p.update_time desc nulls last, p.transaction_id desc;
      create index on t_sk (system_key, transaction_id);
      create index on t_sk (transaction_id);

      create temp table t_txsk as
      select distinct system_key from mapping_systemkey_po
      where transaction_id is not null and transaction_id <> '' and system_key is not null;
      create index on t_txsk (system_key);

      create temp table t_mps_m as
      select t.mps_transaction_id, max(nullif(t.vendor_code,'')) vc,
        ${dt('greatest(max(t.created_date), max(okx.ut))')} d
      from mps_transaction t
      join t_okx okx on okx.transaction_id = t.mps_transaction_id
      group by 1;
      create index on t_mps_m (mps_transaction_id);

      create temp table t_mps_b as
      select distinct on (t.mps_transaction_id) t.mps_transaction_id, t.status_approval
      from mps_transaction t
      join t_mps_m m using (mps_transaction_id)
      order by t.mps_transaction_id, t.id desc;
      create index on t_mps_b (mps_transaction_id);

      -- Status kartu MPS mengikuti status baris PMIS. Kalau baris satu site beda,
      -- pakai status yang paling awal belum selesai. Dropped/Cancelled tidak ikut.
      create temp table t_mps_st as
      select p.system_key,
        (array_agg(p.status_id order by
          case
            when p.status_id in (12, 13, 14, 15, 31) then 0
            when p.status_id between 3 and 6 then 1
            when p.status_id = 7 then 2
            when p.status_id = 8 then 3
            when p.status_id = 9 then 4
            when p.status_id = 10 then 5
            when p.status_id = 11 then 6
            else 7
          end,
          p.status_id
        ))[1]::int as status_id
      from t_sk sk
      join mapping_systemkey_po p
        on p.system_key = sk.system_key and p.transaction_id = sk.transaction_id
      where coalesce(p.status_id, 0) not in (16, 17)
      group by p.system_key;
      create index on t_mps_st (system_key);
    `)
  })

  // 2. MPS + MPS Reserved + MPS Material (single pass)
  await exec('mps_prep', async () => {
    await client.query(`
      -- Rp counts one mapping row per system key, PO, and line. Repeated rows use the newest id.
      create temp table t_mps_val as
      with src as (
        select sk.system_key, sk.transaction_id, p.quanty_mapping, ${page1Svc('p')} svc, tp.np,
          row_number() over (
            partition by sk.system_key, sk.transaction_id, p.po, p.material_line_item
            order by p.id desc) rn
        from t_sk sk
        join mapping_systemkey_po p on p.system_key = sk.system_key and p.transaction_id = sk.transaction_id
        left join t_tp_idr tp on tp.po = p.po and tp.li = p.material_line_item
      )
      select system_key, transaction_id,
        count(*) filter (where quanty_mapping ~ ${numRe}) n_num,
        count(*) filter (where not svc) nm,
        sum(case when rn = 1 and quanty_mapping ~ ${numRe} then quanty_mapping::numeric * np end) a,
        sum(case when rn = 1 and svc and quanty_mapping ~ ${numRe} then quanty_mapping::numeric * np end) a_svc,
        sum(case when rn = 1 and not svc and quanty_mapping ~ ${numRe} then quanty_mapping::numeric * np end) a_mat
      from src
      group by 1,2;
      create index on t_mps_val (system_key);
      create index on t_mps_val (transaction_id);

      create temp table t_mps_res as
      with src as (
        select p.system_key sk, p.vendor_code, p.update_time, p.create_time, p.quanty_mapping,
          ${page1Svc('p')} svc, tp.np,
          row_number() over (
            partition by p.system_key, p.po, p.material_line_item
            order by p.id desc) rn
        from mapping_systemkey_po p
        left join t_tp_idr tp on tp.po = p.po and tp.li = p.material_line_item
        where p.status_id in (1,2)
          and p.po in (select po from t_scope_po)
          and p.system_key is not null and p.system_key <> ''
          and not exists (select 1 from t_txsk where t_txsk.system_key = p.system_key)
      )
      select sk,
        max(nullif(vendor_code,'')) v,
        ${dt('max(coalesce(update_time, create_time))')} d,
        count(*) filter (where not svc) nm,
        sum(case when rn = 1 and quanty_mapping ~ ${numRe} then quanty_mapping::numeric * np end) a,
        sum(case when rn = 1 and svc and quanty_mapping ~ ${numRe} then quanty_mapping::numeric * np end) a_svc,
        sum(case when rn = 1 and not svc and quanty_mapping ~ ${numRe} then quanty_mapping::numeric * np end) a_mat
      from src
      group by sk;
      create index on t_mps_res (sk);
    `)
  })

  await exec('mps', async () => {
    const { rows } = await client.query(`
      select m.vc v, coalesce(ms.name, 'Status ' || coalesce(st.status_id, b.status_approval)) s, m.d d,
        sm.project_type::text p, count(*) n,
        coalesce(sum(v.a), 0)::bigint a, coalesce(sum(v.a_svc), 0)::bigint a_svc
      from t_mps_val v
      join t_mps_b b on b.mps_transaction_id = v.transaction_id
      join t_mps_m m on m.mps_transaction_id = v.transaction_id
      left join t_mps_st st on st.system_key = v.system_key
      left join mps_status ms on ms.id = coalesce(st.status_id, b.status_approval)
      left join sitelist_mt sm on sm.system_key = v.system_key
      where v.n_num > 0
      group by 1,2,3,4
    `)
    return rows
  })

  await exec('mpsReserved', async () => {
    const { rows } = await client.query(`
      select r.v, 'Reserved/Ready' s, r.d, sm.project_type::text p, count(*) n,
        coalesce(sum(r.a), 0)::bigint a, coalesce(sum(r.a_svc), 0)::bigint a_svc
      from t_mps_res r
      left join sitelist_mt sm on sm.system_key = r.sk
      group by 1,3,4
    `)
    return rows
  })

  await exec('mpsMaterial', async () => {
    const { rows } = await client.query(`
      select m.vc v, coalesce(ms.name, 'Status ' || coalesce(st.status_id, b.status_approval)) s, m.d d,
        sm.project_type::text p, count(*) n, coalesce(sum(v.a_mat), 0)::bigint a
      from t_mps_val v
      join t_mps_b b on b.mps_transaction_id = v.transaction_id
      join t_mps_m m on m.mps_transaction_id = v.transaction_id
      left join t_mps_st st on st.system_key = v.system_key
      left join mps_status ms on ms.id = coalesce(st.status_id, b.status_approval)
      left join sitelist_mt sm on sm.system_key = v.system_key
      where v.nm > 0
      group by 1,2,3,4
      union all
      select r.v, 'Reserved/Ready' s, r.d, sm.project_type::text p, count(*) n,
        coalesce(sum(r.a_mat), 0)::bigint a
      from t_mps_res r
      left join sitelist_mt sm on sm.system_key = r.sk
      where r.nm > 0
      group by 1,3,4
    `)
    return rows
  })

  // 3. Baseline (reuses t_sk / t_scope_po + no_module optimization)
  await exec('baseline', async () => {
    const { rows } = await client.query(`
      with mpssk as materialized (
        select system_key from t_sk
      ),
      from_module as materialized (
        select sk, baseline_id, v, s, d from (
          select k.v as sk, b.baseline_id::text as baseline_id, nullif(b.vendor_code,'')::text v,
            regexp_replace(b.baseline_status, '\\s*:.*$', '')::text s,
            ${dt('coalesce(b.update_time, b.create_time)')} d,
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
              where nullif(btrim(x.po), '') in (select po from t_scope_po))) z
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
          ${dt('max(coalesce(p.update_time, p.create_time))')} as d
        from from_mt_bf bf
        join mapping_systemkey_po p on p.system_key = bf.sk
        group by bf.sk),
      merged as (
        select sk, baseline_id, v, s, d from from_module
        union all
        select sk, baseline_id, v, s, d from mt_only)
      select m.v, m.s, m.d, sm.project_type::text p, count(*) n, count(distinct m.baseline_id) x
      from merged m left join sitelist_mt sm on sm.system_key = m.sk
      group by 1,2,3,4
    `)
    return rows
  })

  // 4. MATC + MATC GR (shared t_matc_sk)
  await exec('matc_prep', async () => {
    const baScopeSql = baScope('material_certificate_details', 'mc.ba_number')
      .replace(/in \(select po from scope_po\)/g, 'in (select po from t_scope_po)')
      .replace(/not in \(select po from scope_po\)/g, 'not in (select po from t_scope_po)')
    await client.query(`
      create temp table t_matc_sk as
      with z as materialized (
        select b.sk, ${dt('max(b.ts)')} d,
          case when bool_or(w.wf = 'completed') then 'completed'
               when bool_or(w.wf = 'in_progress') then 'in_progress'
               when bool_or(w.wf = 'rejected') then 'rejected'
               else null end wf
        from (
          select mc.ba_number, dd.system_key sk,
            max(coalesce(mc.updated_date, mc.created_date)) ts
          from material_certificates mc
          join material_certificate_details dd on dd.ba_number = mc.ba_number
          where ${baScopeSql}
            and dd.system_key is not null and dd.system_key <> ''
          group by mc.ba_number, dd.system_key) b
        left join lateral (select ${wfLatest('material_certificates', 'b.ba_number')} wf) w on true
        group by b.sk)
      , keys as materialized (
        select z.sk, z.d, z.wf, coalesce(v.a_mat, 0) a_map
        from z
        join t_mps_val v on v.system_key = z.sk
        where v.nm > 0
      ),
      -- BA whose workflow matches the status shown for the system key.
      status_ba as materialized (
        select distinct b.ba_number ba, b.sk
        from (
          select mc.ba_number, dd.system_key sk
          from material_certificates mc
          join material_certificate_details dd on dd.ba_number = mc.ba_number
          where ${baScopeSql}
            and dd.system_key is not null and dd.system_key <> ''
          group by mc.ba_number, dd.system_key) b
        join keys k on k.sk = b.sk
        where coalesce(${wfLatest('material_certificates', 'b.ba_number')}, '') = coalesce(k.wf, '')
      ),
      map_qty as materialized (
        select p.system_key sk, p.po, ltrim(p.material_line_item::text, '0') li,
          max(case when p.quanty_mapping ~ ${numRe} then p.quanty_mapping::numeric end) qty
        from mapping_systemkey_po p
        join t_sk sk on sk.system_key = p.system_key and sk.transaction_id = p.transaction_id
        where p.system_key in (select sk from keys)
        group by 1, 2, 3
      ),
      ba_line as materialized (
        select distinct on (d.system_key, d.ba_number, d.po_number, ltrim(d.line_item::text, '0'))
          d.system_key sk, d.ba_number ba, d.po_number po, ltrim(d.line_item::text, '0') li,
          case
            when d.purpose_gr_qty::text !~ ${numRe} then m.qty
            when m.qty is not null and d.purpose_gr_qty::numeric > m.qty then m.qty
            else d.purpose_gr_qty::numeric
          end qty,
          b.ts
        from material_certificate_details d
        join status_ba sb on sb.ba = d.ba_number and sb.sk = d.system_key
        join (
          select mc.ba_number, max(coalesce(mc.updated_date, mc.created_date)) ts
          from material_certificates mc
          where mc.ba_number in (select ba from status_ba)
          group by mc.ba_number
        ) b on b.ba_number = d.ba_number
        left join map_qty m on m.sk = d.system_key and m.po = d.po_number
          and m.li = ltrim(d.line_item::text, '0')
        where d.gr_rejected_at is null
          and d.po_number is not null
        order by d.system_key, d.ba_number, d.po_number, ltrim(d.line_item::text, '0'), d.id desc
      ),
      -- The same PO line on several BAs of one system key is counted once, from the newest BA.
      one_line as materialized (
        select distinct on (sk, po, li) sk, po, li, qty
        from ba_line
        order by sk, po, li, ts desc nulls last, ba desc
      ),
      price as materialized (
        select distinct on (po, ltrim(li::text, '0')) po, ltrim(li::text, '0') li, np
        from t_tp_idr
        order by po, ltrim(li::text, '0')
      ),
      line_val as materialized (
        select l.sk, sum(l.qty * pr.np) a
        from one_line l
        left join price pr on pr.po = l.po and pr.li = l.li
        group by l.sk
      )
      select k.sk, k.d, coalesce(lv.a, 0) a, k.wf, k.a_map
      from keys k
      left join line_val lv on lv.sk = k.sk;
      create index on t_matc_sk (sk);
    `)
  })

  await exec('matc', async () => {
    const { rows } = await client.query(`
      select v, s, d, p, count(*) n, sum(a)::bigint a from (
        select ${vendorBySk('m.sk')} v,
          case m.wf when 'completed' then 'Fully Approved' when 'in_progress' then 'In Progress'
            when 'rejected' then 'Rejected' else 'No Workflow' end s,
          m.d d, sm.project_type::text p, m.a a
        from t_matc_sk m
        left join sitelist_mt sm on sm.system_key = m.sk) x group by 1,2,3,4
    `)
    return rows
  })

  await exec('matcGr', async () => {
    const baScopeSql = baScope('material_certificate_details', 'mc.ba_number')
      .replace(/in \(select po from scope_po\)/g, 'in (select po from t_scope_po)')
      .replace(/not in \(select po from scope_po\)/g, 'not in (select po from t_scope_po)')
    const { rows } = await client.query(`
      with fa as materialized (select sk, d, a_map a from t_matc_sk where wf = 'completed'),
      fa_ba as materialized (
        select distinct b.ba, b.sk from (
          select mc.ba_number ba, dd.system_key sk
          from material_certificates mc
          join material_certificate_details dd on dd.ba_number = mc.ba_number
          where ${baScopeSql}
            and dd.system_key is not null and dd.system_key <> ''
          group by mc.ba_number, dd.system_key) b
        where b.sk in (select sk from fa)
          and ${wfLatest('material_certificates', 'b.ba')} = 'completed'),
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
        group by l.sk),
      fail as materialized (
        select distinct fb.sk
        from oracle_fusion_intinv_005_interface i
        join fa_ba fb on fb.ba = i.ba_number
        where ${GATE_FAIL_SQL('i')}
          and coalesce(i.file_type,'') not ilike 'service%')
      select v, s, d, p, count(*) n, sum(a)::bigint a from (
        select ${vendorBySk('f.sk')} v, f.d d, sm.project_type::text p, f.a a,
          case when g.sk is not null then ${funnelStatus}
               when gf.sk is not null then 'Generate Failure'
               else 'Generating' end s
        from fa f
        left join g on g.sk = f.sk
        left join fail gf on gf.sk = f.sk
        left join sitelist_mt sm on sm.system_key = f.sk) x group by 1,2,3,4
    `)
    return rows
  })

  // 5. PATP Base (computed once, shared by patpAll, patpFunnel, fusionAll)
  await exec('patp_base', async () => {
    await client.query(`
      create temp table t_patp_mps_sk as
      select sk.system_key sk, m.vc v, m.d d
      from t_sk sk join t_mps_m m on m.mps_transaction_id = sk.transaction_id
      union all
      select sk, v, d from t_mps_res;
      create index on t_patp_mps_sk (sk);
    `)
    await prepareMasterTrackerJson(client, {
      keysSql: 'select sk as system_key from t_patp_mps_sk',
      tableName: 't_mt_json',
      log,
    })
    await client.query(`
      create temp table t_patp_need_all as
      with sm_pt as materialized (
        select sm.system_key, sm.project_type
        from sitelist_mt sm
        where sm.system_key in (select sk from t_patp_mps_sk)),
      mt_sc as materialized (
        select j.system_key, j.scope_category
        from t_mt_json j
        where j.system_key in (select sk from t_patp_mps_sk)
          and j.scope_category is not null),
      mptc_n as materialized (select id, btrim(name) as nm from master_project_type_code),
      msa_n as materialized (select btrim(project_type) pt, btrim(scope_category) sc, fatp, patp from master_scope_acceptance)
      select m.sk, m.v, m.d, max(sm.project_type)::text p,
        bool_or(coalesce(msa.fatp, false)) need_fatp,
        bool_or(coalesce(msa.patp, false)) need_patp
      from t_patp_mps_sk m
      join sm_pt sm on sm.system_key = m.sk
      left join mptc_n mptc on mptc.id = sm.project_type
      left join mt_sc on mt_sc.system_key = m.sk
      left join msa_n msa
        on msa.pt = mptc.nm
       and msa.sc = mt_sc.scope_category
      group by m.sk, m.v, m.d;

      create temp table t_fatp_need as select sk, v, d, p from t_patp_need_all where need_fatp;
      create temp table t_patp_need as select sk, v, d, p from t_patp_need_all where need_patp;
      create index on t_fatp_need (sk);
      create index on t_patp_need (sk);

      create temp table t_latest_patp as
      select p.sk, coalesce(fa.an, p.an) an, p.v, p.d, p.p, coalesce(fa.st, p.st) st
      from (
        select distinct on (la.system_key)
          la.system_key sk, la.acceptance_number an, n.v, n.d, n.p, la.status st
        from list_acceptance la
        join t_patp_need n on n.sk = la.system_key
        where la.acceptance_number like 'PATP-%'
        order by la.system_key, coalesce(la.update_time, la.create_time) desc nulls last, la.acceptance_number desc) p
      left join lateral (
        select x.acceptance_number an, x.status st
        from list_acceptance x
        where x.system_key = p.sk and x.acceptance_number like 'PATP-%'
          and x.status like 'Acceptance Fully Approved%'
        order by coalesce(x.update_time, x.create_time) desc nulls last, x.acceptance_number desc
        limit 1) fa on true;
      create index on t_latest_patp (sk);
      create index on t_latest_patp (an);

      create temp table t_latest_fatp as
      select distinct on (la.system_key)
        la.system_key sk, la.acceptance_number an, n.v, n.d, n.p, la.status st
      from list_acceptance la
      join t_fatp_need n on n.sk = la.system_key
      where la.acceptance_number like 'FATP-%'
      order by la.system_key, coalesce(la.update_time, la.create_time) desc nulls last, la.acceptance_number desc;

      create temp table t_patp_b as
      select sk, an, v, d, p, st from t_latest_patp where st like 'Acceptance Fully Approved%';
      create index on t_patp_b (sk);

      create temp table t_patp_b_an as
      select distinct la.system_key sk, la.acceptance_number an
      from list_acceptance la
      where la.acceptance_number like 'PATP-%'
        and la.status like 'Acceptance Fully Approved%'
        and la.system_key in (select sk from t_patp_b);
      create index on t_patp_b_an (an);
      create index on t_patp_b_an (sk);
    `)
  })

  await exec('patpAll', async () => {
    const { rows } = await client.query(`
      with scope_tx as materialized (
        select sk, sum(case when quanty_mapping ~ ${numRe} then quanty_mapping::numeric * np end) a
        from (
          select sk.system_key sk, p.quanty_mapping, tp.np,
            row_number() over (
              partition by sk.system_key, p.po, p.material_line_item
              order by p.id desc) rn
          from t_sk sk
          join t_patp_need n on n.sk = sk.system_key
          join mapping_systemkey_po p on p.system_key = sk.system_key and p.transaction_id = sk.transaction_id
          left join t_tp_idr tp on tp.po = p.po and tp.li = p.material_line_item
        ) x
        where rn = 1
        group by sk),
      scope_res as materialized (
        select sk, sum(case when quanty_mapping ~ ${numRe} then quanty_mapping::numeric * np end) a
        from (
          select p.system_key sk, p.quanty_mapping, tp.np,
            row_number() over (
              partition by p.system_key, p.po, p.material_line_item
              order by p.id desc) rn
          from mapping_systemkey_po p
          join t_patp_need n on n.sk = p.system_key
          left join t_tp_idr tp on tp.po = p.po and tp.li = p.material_line_item
          where p.status_id in (1,2) and p.po in (select po from t_scope_po)
            and not exists (select 1 from t_txsk where t_txsk.system_key = p.system_key)
        ) x
        where rn = 1
        group by sk),
      scope_val as materialized (
        select sk, a from scope_tx
        union all
        select sk, a from scope_res),
      l as materialized (
        select s.acceptance_number, s.po_number, s.line_item, s.mapping_po_sk_quantity
          from service_powo_acceptance s where s.acceptance_number in (select an from t_latest_patp)
        union all
        select m.acceptance_number, m.po_number, m.line_item, m.mapping_po_sk_quantity
          from material_acceptance m where m.acceptance_number in (select an from t_latest_patp)),
      mp as materialized (
        select distinct on (po, material_line_item, system_key) po, material_line_item, system_key, quanty_mapping
        from mapping_systemkey_po where po in (select po_number from l)
        order by po, material_line_item, system_key, id desc),
      -- Latest price per PO line is chosen first. IDR is filtered afterwards so an older
      -- IDR row cannot replace a newer row in another currency.
      -- Filtering here also keeps the join estimate accurate and avoids a slow nested loop.
      tp_latest as materialized (
        select distinct on (t.po_number, t.line_subline)
          t.po_number, t.line_subline, t.net_price, t.currency
        from transaction_po t
        where t.po_number in (select distinct po_number from l)
        order by t.po_number, t.line_subline, t.created_at desc, t.id desc),
      tp_pv as materialized (
        select po_number, line_subline, net_price, currency
        from tp_latest
        where upper(trim(coalesce(currency,''))) = 'IDR'),
      pv as materialized (
        select lp.sk, sum(
            case when l.mapping_po_sk_quantity ~ ${numRe} then least(l.mapping_po_sk_quantity::numeric,
                  case when mp.quanty_mapping::text ~ ${numRe} then mp.quanty_mapping::numeric else l.mapping_po_sk_quantity::numeric end) end
            * case when tp.net_price ~ ${numRe} then tp.net_price::numeric end) a
        from t_latest_patp lp
        join l on l.acceptance_number = lp.an
        join mp on mp.po = l.po_number and mp.material_line_item = l.line_item and mp.system_key = lp.sk
        join tp_pv tp on tp.po_number = l.po_number and tp.line_subline = l.line_item
        where l.po_number in (select po from t_scope_po)
        group by lp.sk)
      select 'patp' k, v, s, d, p, count(*) n, sum(a)::bigint a from (
        select lp.v, lp.st s, lp.d, lp.p, coalesce(pv.a, 0) a
        from t_latest_patp lp left join pv on pv.sk = lp.sk) y group by 2,3,4,5
      union all select 'fatp' k, v, s, d, p, count(*) n, 0::bigint a from (
        select lf.v, lf.st s, lf.d, lf.p from t_latest_fatp lf) z group by 2,3,4,5
      union all select 'fatpScope' k, v, 'Required' s, d, p, count(*) n, 0::bigint a from t_fatp_need group by v, d, p
      union all select 'patpScope' k, v, 'Required' s, d, p, count(*) n, coalesce(sum(a), 0)::bigint a from (
        select n.v, n.d, n.p, coalesce(sv.a, 0) a from t_patp_need n left join scope_val sv on sv.sk = n.sk) z group by v, d, p
    `)
    return rows
  })

  await exec('patpFunnel', async () => {
    // Also persist t_patp_gr_i and t_patp_fa for fusionAll reuse.
    await client.query(`
      create temp table t_patp_gr_src as
      select i.id, i.acceptance_number an, i.ba_reference br
      from oracle_fusion_intinv_005_interface i
      where coalesce(i.file_type,'') ilike 'service%'
        and coalesce(i.export_status,'') <> 'GATE_FILTERED'
        and (
          i.acceptance_number in (select an from t_patp_b_an)
          or i.ba_reference in (select an from t_patp_b_an)
        );

      create temp table t_patp_gr_i as
      select g.id, ba.sk from t_patp_b_an ba join t_patp_gr_src g on g.an = ba.an
      union
      select g.id, ba.sk from t_patp_b_an ba join t_patp_gr_src g on g.br = ba.an;
      create index on t_patp_gr_i (id);
      create index on t_patp_gr_i (sk);

      create temp table t_patp_fa_src as
      select i.id, i.receipt_number rn, regexp_replace(i.receipt_number, '_[0-9]+$', '') rs
      from oracle_fusion_intppm_002_interface i
      where i.receipt_number like 'PATP-%' and coalesce(i.export_status,'') <> 'GATE_FILTERED';

      create temp table t_patp_fa as
      select f.id, ba.sk from t_patp_b_an ba join t_patp_fa_src f on f.rn = ba.an
      union
      select f.id, ba.sk from t_patp_b_an ba join t_patp_fa_src f on f.rs = ba.an;
      create index on t_patp_fa (id);
      create index on t_patp_fa (sk);
    `)
    await client.query(grServiceAckTableSql('t_patp_gr_i', 't_patp_gr_ack'))
    await client.query(sapOkTableSql('t_scope_po', 't_patp_sap_ok'))
    await client.query(`
      create temp table t_patp_gi_fail as
      select distinct coalesce(nullif(trim(i.system_key), ''), nullif(trim(i.mps_id), '')) sk
      from oracle_fusion_intinv_006_interface i
      where ${GATE_FAIL_SQL('i')}
        and coalesce(nullif(trim(i.system_key), ''), nullif(trim(i.mps_id), '')) in (select sk from t_patp_b);
      create index on t_patp_gi_fail (sk);

      create temp table t_patp_gr_fail as
      select distinct ba.sk
      from t_patp_b_an ba
      join oracle_fusion_intinv_005_interface i
        on i.acceptance_number = ba.an or i.ba_reference = ba.an
      where ${GATE_FAIL_SQL('i', { serviceHold: true })}
        and coalesce(i.file_type, '') ilike 'service%';
      create index on t_patp_gr_fail (sk);

      create temp table t_patp_fa_fail as
      select distinct ba.sk
      from t_patp_b_an ba
      join oracle_fusion_intppm_002_interface i
        on i.receipt_number = ba.an or i.receipt_number like ba.an || '\\_%'
      where ${GATE_FAIL_SQL('i')};
      create index on t_patp_fa_fail (sk);

      create temp table t_patp_sap_done as
      select l.sk
      from (
        select distinct b.sk, p.po, p.material_line_item::text li
        from t_patp_b b
        join mapping_systemkey_po p on p.system_key = b.sk
        where ${isSvc('p')}
      ) l
      left join t_patp_sap_ok s on s.po = l.po and s.li = l.li
      group by l.sk
      having bool_and(s.po is not null);
      create index on t_patp_sap_done (sk);
    `)
    const { rows } = await client.query(`
      with mps_funnel_val as materialized (
        select sk.system_key sk,
          coalesce(sum(case when not ${isSvc('p')} and p.quanty_mapping ~ ${numRe} then p.quanty_mapping::numeric * tp.np end), 0) a_mat,
          coalesce(sum(case when ${isSvc('p')} and p.quanty_mapping ~ ${numRe} then p.quanty_mapping::numeric * tp.np end), 0) a_svc,
          coalesce(sum(case when p.quanty_mapping ~ ${numRe} then p.quanty_mapping::numeric * tp.np end), 0) a_all
        from t_sk sk
        join t_patp_b b on b.sk = sk.system_key
        join mapping_systemkey_po p on p.system_key = sk.system_key and p.transaction_id = sk.transaction_id
        left join t_tp_idr tp on tp.po = p.po and tp.li = p.material_line_item
        group by sk.system_key
        union all
        select p.system_key sk,
          coalesce(sum(case when not ${isSvc('p')} and p.quanty_mapping ~ ${numRe} then p.quanty_mapping::numeric * tp.np end), 0),
          coalesce(sum(case when ${isSvc('p')} and p.quanty_mapping ~ ${numRe} then p.quanty_mapping::numeric * tp.np end), 0),
          coalesce(sum(case when p.quanty_mapping ~ ${numRe} then p.quanty_mapping::numeric * tp.np end), 0)
        from mapping_systemkey_po p
        join t_patp_b b on b.sk = p.system_key
        left join t_tp_idr tp on tp.po = p.po and tp.li = p.material_line_item
        where p.status_id in (1,2) and p.po in (select po from t_scope_po)
          and not exists (select 1 from t_sk sk where sk.system_key = p.system_key)
        group by p.system_key),
      gi_i as materialized (
        select i.id, i.system_key sk from oracle_fusion_intinv_006_interface i
        where coalesce(i.export_status,'') <> 'GATE_FILTERED' and i.system_key in (select sk from t_patp_b)),
      gi_ack as materialized (
        select distinct on (a.interface_id_ref) a.interface_id_ref, a.ack_status
        from oracle_fusion_intinv_006_ack a where a.interface_id_ref in (select id from gi_i)
        order by a.interface_id_ref, a.processing_date desc nulls last, a.id desc),
      gi_agg as materialized (
        select i.sk, count(*) lines,
          count(*) filter (where k.ack_status = 'ERROR') err,
          count(*) filter (where k.ack_status = 'SUCCESS') ok
        from gi_i i left join gi_ack k on k.interface_id_ref = i.id group by i.sk),
      gr_ack as materialized (
        select interface_id_ref, ack_status from t_patp_gr_ack),
      gr_agg as materialized (
        select i.sk, count(*) lines,
          count(*) filter (where k.ack_status = 'ERROR') err,
          count(*) filter (where k.ack_status = 'SUCCESS') ok
        from t_patp_gr_i i left join gr_ack k on k.interface_id_ref = i.id group by i.sk),
      fa_ack as materialized (
        select distinct on (a.interface_id_ref) a.interface_id_ref, a.ack_status
        from oracle_fusion_intppm_002_ack a where a.interface_id_ref in (select id from t_patp_fa)
        order by a.interface_id_ref, a.processing_date desc nulls last, a.id desc),
      fl as materialized (
        select f.sk, count(*) lines,
          count(*) filter (where k.ack_status = 'ERROR') err,
          count(*) filter (where k.ack_status = 'SUCCESS') ok
        from t_patp_fa f left join fa_ack k on k.interface_id_ref = f.id group by f.sk)
      select 'patpGi' k, v, s, d, p, count(*) n, sum(a)::bigint a from (
        select b.v, b.d, b.p, coalesce(mv.a_mat, 0) a,
          case when g.sk is not null then ${funnelStatus}
               when gf.sk is not null then 'Generate Failure'
               else ${funnelStatus} end s
        from t_patp_b b
        left join mps_funnel_val mv on mv.sk = b.sk
        left join gi_agg g on g.sk = b.sk
        left join t_patp_gi_fail gf on gf.sk = b.sk) x group by 2,3,4,5
      union all select 'patpGr' k, v, s, d, p, count(*) n, sum(a)::bigint a from (
        select b.v, b.d, b.p, coalesce(mv.a_svc, 0) a,
          case when sd.sk is not null then 'GR selesai di SAP'
               when g.sk is not null then ${funnelStatus}
               when gf.sk is not null then 'Generate Failure'
               else ${funnelStatus} end s
        from t_patp_b b
        left join mps_funnel_val mv on mv.sk = b.sk
        left join gr_agg g on g.sk = b.sk
        left join t_patp_gr_fail gf on gf.sk = b.sk
        left join t_patp_sap_done sd on sd.sk = b.sk) x group by 2,3,4,5
      union all select 'patpFa' k, v, s, d, p, count(*) n, sum(a)::bigint a from (
        select b.v, b.d, b.p, coalesce(mv.a_all, 0) a,
          case when g.sk is not null then ${funnelStatus}
               when gf.sk is not null then 'Generate Failure'
               else ${funnelStatus} end s
        from t_patp_b b
        left join mps_funnel_val mv on mv.sk = b.sk
        left join fl g on g.sk = b.sk
        left join t_patp_fa_fail gf on gf.sk = b.sk) x group by 2,3,4,5
    `)
    return rows
  })

  // 6. CAC All (persists t_cac_b, t_cac_gr_match, t_cac_fa_match, t_cac_ba_sk for fusionAll)
  await exec('cacAll', async () => {
    if (cacParallel) {
      const result = await cacParallel
      if (result.ok) {
        try {
          await importCacTables(client, result.tables)
          return result.rows
        } catch (e) {
          log(`cacAll parallel import failed, running in this session: ${e.message}`)
        }
      } else {
        log(`cacAll parallel failed, running in this session: ${result.error?.message}`)
      }
    }
    await client.query(`
      drop table if exists t_cac_in_ba, t_cac_scoped_ba, t_cac_ba_sk_all, t_cac_wf,
        t_cac_latest, t_cac_b, t_cac_ba_done, t_cac_ba_sk, t_cac_ba_po,
        t_cac_gr_match, t_cac_fa_match;
    `)
    return collectCacAll(client, { dt, numRe, page1Svc, wfLabel, funnelStatus })
  })

  // 7. Fusion All (reuses PATP + CAC temp tables — zero duplicate scans)
  await exec('fusionAll', async () => {
    await client.query(`
      drop table if exists t_fusion_u;
      create temp table t_fusion_u as
      select x.sk, max(x.v) v, max(x.d) d, max(sm.project_type)::text p from (
        select sk, v, d from t_patp_b
        union all
        select sk, v, d from t_cac_b) x
      left join sitelist_mt sm on sm.system_key = x.sk
      group by x.sk;
      create index on t_fusion_u (sk);

      drop table if exists t_fusion_gr_all;
      create temp table t_fusion_gr_all as
      select id, sk from t_patp_gr_i
      union
      select distinct g.id, bs.sk
      from t_cac_gr_match g
      join t_cac_ba_sk bs on bs.ba = g.ba;
      create index on t_fusion_gr_all (id);

      drop table if exists t_fusion_fa_all;
      create temp table t_fusion_fa_all as
      select id, sk from t_patp_fa
      union
      select distinct f.id, bs.sk
      from t_cac_fa_match f
      join t_cac_ba_sk bs on bs.ba = f.ba;
      create index on t_fusion_fa_all (id);
    `)
    await prepareFusionLineValues(client, {
      numRe,
      isSvc,
      universe: 't_fusion_u',
      skTable: 't_sk',
      priceTable: 't_tp_idr',
      scopeTable: 't_scope_po',
      patpTable: 't_patp_b',
      cacTable: 't_cac_b',
      cacDoneTable: 't_cac_ba_done',
      grAll: 't_fusion_gr_all',
      faAll: 't_fusion_fa_all',
    })
    await client.query(`
      create temp table fx_svc_line as
      select distinct u.sk, p.po, p.material_line_item::text li
      from t_fusion_u u
      join t_sk sk on sk.system_key = u.sk
      join mapping_systemkey_po p on p.system_key = sk.system_key and p.transaction_id = sk.transaction_id
      where ${isSvc('p')};
      create index on fx_svc_line (sk);

      create temp table fx_sap_done as
      select l.sk
      from fx_svc_line l
      left join fl_sap_ok s on s.po = l.po and s.li = l.li
      group by l.sk
      having bool_and(s.po is not null);
      create index on fx_sap_done (sk);

      create temp table fx_gr_fail as
      select distinct sk from (
        select nullif(trim(i.system_key), '') sk
        from oracle_fusion_intinv_005_interface i
        where ${GATE_FAIL_SQL('i', { serviceHold: true })}
          and coalesce(i.file_type, '') ilike 'service%'
          and nullif(trim(i.system_key), '') in (select sk from t_fusion_u)
        union
        select ba.sk
        from t_patp_b_an ba
        join oracle_fusion_intinv_005_interface i
          on i.acceptance_number = ba.an or i.ba_reference = ba.an
        where ${GATE_FAIL_SQL('i', { serviceHold: true })}
          and coalesce(i.file_type, '') ilike 'service%'
        union
        select bs.sk
        from t_cac_ba_sk bs
        join oracle_fusion_intinv_005_interface i
          on i.acceptance_number = bs.ba or i.ba_reference = bs.ba or i.ba_number = bs.ba
        where ${GATE_FAIL_SQL('i', { serviceHold: true })}
          and coalesce(i.file_type, '') ilike 'service%'
      ) x
      where sk is not null;
      create index on fx_gr_fail (sk);

      create temp table fx_fa_fail as
      select distinct sk from (
        select ba.sk
        from t_patp_b_an ba
        join oracle_fusion_intppm_002_interface i
          on i.receipt_number = ba.an or i.receipt_number like ba.an || '\\_%'
        where ${GATE_FAIL_SQL('i')}
        union
        select bs.sk
        from t_cac_ba_sk bs
        join oracle_fusion_intppm_002_interface i
          on i.receipt_number = bs.ba or i.receipt_number like bs.ba || '\\_%'
        where ${GATE_FAIL_SQL('i')}
      ) x;
      create index on fx_fa_fail (sk);

      create temp table fx_g_gr as
      select f.sk, count(distinct f.id) lines,
        count(distinct f.id) filter (where k.ack_status = 'ERROR') err,
        count(distinct f.id) filter (where k.ack_status = 'SUCCESS') ok
      from fl_gr_owned f
      left join fl_gr_sap sap on sap.id = f.id
      left join fl_gr_ack k on k.interface_id_ref = f.id
      where sap.id is null
      group by f.sk;
      create index on fx_g_gr (sk);

      create temp table fx_fa_ack as
      select distinct on (a.interface_id_ref) a.interface_id_ref, a.ack_status, a.error_message
      from oracle_fusion_intppm_002_ack a
      where a.interface_id_ref in (select id from fl_fa_owned)
      order by a.interface_id_ref, a.processing_date desc nulls last, a.id desc;
      create index on fx_fa_ack (interface_id_ref);

      create temp table fx_g_fa as
      select f.sk, count(distinct f.id) lines,
        count(distinct f.id) filter (where k.ack_status = 'ERROR') err,
        count(distinct f.id) filter (where k.ack_status = 'SUCCESS') ok
      from fl_fa_owned f
      left join fx_fa_ack k on k.interface_id_ref = f.id
      group by f.sk;
      create index on fx_g_fa (sk);
    `)
    const { rows } = await client.query(`
      with u as materialized (
        select sk, v, d, p from t_fusion_u),
      u_line as materialized (
        select u.sk,
          bool_or(${isSvc('p')}) has_svc,
          bool_or(not ${isSvc('p')}) has_mat
        from u
        join t_sk sk on sk.system_key = u.sk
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
        left join fx_g_gr g on g.sk = u.sk
        left join t_cac_b c on c.sk = u.sk),
      fa_ready as materialized (
        select u.sk,
          case
            when g.sk is not null then null
            when coalesce(l.has_mat, false) and gi.sk is null then 'Blocked: Awaiting GI'
            when coalesce(l.has_svc, false) and sd.sk is null and (gr.sk is null or gr.ok < gr.lines or gr.err > 0) then 'Blocked: Awaiting GR Service'
            when not coalesce(l.has_mat, false) and not coalesce(l.has_svc, false) then 'Blocked: No asset line'
            else null
          end block
        from u
        left join u_line l on l.sk = u.sk
        left join fx_g_fa g on g.sk = u.sk
        left join gi_ok gi on gi.sk = u.sk
        left join fx_g_gr gr on gr.sk = u.sk
        left join fx_sap_done sd on sd.sk = u.sk),
      ns as materialized (
        select u.sk, u.v, u.d, u.p, coalesce(lv.svc_src_a, 0) a
        from u
        left join fl_val lv on lv.sk = u.sk
        join gr_ready r on r.sk = u.sk and r.block is null
        where not exists (select 1 from fx_g_gr g where g.sk = u.sk)
          and not exists (select 1 from fx_sap_done sd where sd.sk = u.sk)),
      ns_line as materialized (
        select ns.sk,
          bool_or(${isSvc('p')}) has_svc,
          bool_or(not ${isSvc('p')}) has_mat,
          bool_or(p.po is not null and p.po not in (select po from t_scope_po)) has_out_po
        from ns
        join t_sk sk on sk.system_key = ns.sk
        join mapping_systemkey_po p on p.system_key = sk.system_key and p.transaction_id = sk.transaction_id
        group by ns.sk
        union all
        select ns.sk,
          bool_or(${isSvc('p')}),
          bool_or(not ${isSvc('p')}),
          bool_or(p.po is not null and p.po not in (select po from t_scope_po))
        from ns
        join mapping_systemkey_po p on p.system_key = ns.sk
        where not exists (select 1 from t_sk sk where sk.system_key = ns.sk)
          and p.status_id in (1,2) and p.po in (select po from t_scope_po)
        group by ns.sk),
      ns_mps_fa as materialized (
        select distinct on (sk.system_key) sk.system_key sk,
          coalesce(ms.name = 'MPS Fully Approved', false) mps_fa
        from t_sk sk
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
            when exists (select 1 from t_sk sk where sk.system_key = ns.sk)
              and not coalesce(mf.mps_fa, false) then 'MPS not Fully Approved'
            when coalesce(l.has_mat, false)
              and not exists (select 1 from t_patp_b p where p.sk = ns.sk)
              and not exists (select 1 from t_cac_b c where c.sk = ns.sk)
              then 'Missing send gate'
            else 'Other / not yet exported'
          end s
        from ns
        left join ns_line l on l.sk = ns.sk
        left join ns_mps_fa mf on mf.sk = ns.sk)
      select 'fusionGr' k, v, s, d, p, null::text ss, count(*) n, coalesce(sum(a), 0)::bigint a,
        coalesce(sum(ao), 0)::bigint ao, coalesce(sum(au), 0)::bigint au
      from (
        select u.v, u.d, u.p,
          case
            when st.s = 'ACK Success' then coalesce(lv.svc_ok_a, 0)
            when st.s = 'GR selesai di SAP' then coalesce(nullif(lv.svc_sent_a, 0), lv.svc_src_a, 0)
            when st.s in ('Partial Success', 'Error', 'Waiting ACK') then coalesce(lv.svc_sent_a, 0)
            else coalesce(lv.svc_src_a, 0)
          end a,
          case when st.s = 'Partial Success' then coalesce(lv.svc_ok_a, 0) end ao,
          case when st.s = 'Partial Success' then coalesce(lv.svc_other_a, 0) end au,
          st.s
        from u
        left join fl_val lv on lv.sk = u.sk
        left join gr_ready r on r.sk = u.sk
        left join fx_g_gr g on g.sk = u.sk
        left join fx_sap_done sd on sd.sk = u.sk
        left join fx_gr_fail gf on gf.sk = u.sk
        cross join lateral (
          select case
            when sd.sk is not null then 'GR selesai di SAP'
            when r.block is not null then r.block
            when g.sk is not null then ${funnelStatus}
            when gf.sk is not null then 'Generate Failure'
            else ${funnelStatus}
          end s
        ) st) x group by 2,3,4,5
      union all select 'fusionFa' k, v, s, d, p, null::text ss, count(*) n, coalesce(sum(a), 0)::bigint a,
        coalesce(sum(ao), 0)::bigint ao, coalesce(sum(au), 0)::bigint au
      from (
        select u.v, u.d, u.p,
          case
            when st.s = 'ACK Success' then coalesce(lv.fa_ok_a, 0)
            when st.s in ('Partial Success', 'Error', 'Waiting ACK') then coalesce(lv.fa_sent_a, 0)
            else coalesce(lv.fa_src_a, 0)
          end a,
          case when st.s = 'Partial Success' then coalesce(lv.fa_ok_a, 0) end ao,
          case when st.s = 'Partial Success' then coalesce(lv.fa_other_a, 0) end au,
          st.s
        from u
        left join fl_val lv on lv.sk = u.sk
        left join fa_ready r on r.sk = u.sk
        left join fx_g_fa g on g.sk = u.sk
        left join fx_fa_fail gf on gf.sk = u.sk
        cross join lateral (
          select case
            when r.block is not null then r.block
            when g.sk is not null then ${funnelStatus}
            when gf.sk is not null then 'Generate Failure'
            else ${funnelStatus}
          end s
        ) st) y group by 2,3,4,5
      union all select 'fusionGrNotSent' k, v, s, d, p, null::text ss, count(*) n, coalesce(sum(a), 0)::bigint a,
        0::bigint ao, 0::bigint au
      from (
        select v, s, d, p, a from ns_reason) z group by 2,3,4,5
      union all select 'fusionGrErrors' k, v, s, d, p, ss, count(*) n, 0::bigint a,
        0::bigint ao, 0::bigint au
      from (
        select distinct u.sk, u.v, (${funnelStatus}) ss, u.d, u.p,
          ${normalizeErrorSql('ak.error_message')} s
        from u
        join fx_g_gr g on g.sk = u.sk
        join fl_gr_owned ga on ga.sk = u.sk
        join fl_gr_ack ak on ak.interface_id_ref = ga.id
        where (${funnelStatus}) in ('Error', 'Partial Success')
          and ak.ack_status = 'ERROR') ge group by 2,3,4,5,6
      union all select 'fusionFaErrors' k, v, s, d, p, ss, count(*) n, 0::bigint a,
        0::bigint ao, 0::bigint au
      from (
        select distinct u.sk, u.v, (${funnelStatus}) ss, u.d, u.p,
          ${normalizeErrorSql('ak.error_message')} s
        from u
        join fx_g_fa g on g.sk = u.sk
        join fl_fa_owned fa on fa.sk = u.sk
        join fx_fa_ack ak on ak.interface_id_ref = fa.id
        where (${funnelStatus}) in ('Error', 'Partial Success')
          and ak.ack_status = 'ERROR') fe group by 2,3,4,5,6
    `)
    raw.fusionAllErrors = rows.filter((r) => r.k === 'fusionGrErrors' || r.k === 'fusionFaErrors')
    return rows.filter((r) => r.k !== 'fusionGrErrors' && r.k !== 'fusionFaErrors')
  })

  // 8. Netgear runs in parallel via heavyJobs in sanitation-snapshot.mjs so it does not add to Track 1 wall-clock time.
}
