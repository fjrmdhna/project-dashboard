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
export async function collectPgSharedPipeline(client, opts) {
  const {
    dt,
    numRe,
    isSvc,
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

  // 1. Foundation tables (shared across almost every module)
  await exec('pg_base', async () => {
    await client.query(`
      create temp table t_scope_po as
      select distinct po_number po from transaction_po
      where sync_source in ('sap-fusion','fusion') and po_number is not null;
      create index on t_scope_po (po);

      create temp table t_tp_idr as
      select distinct on (t.po_number, t.line_subline)
        t.po_number po, t.line_subline li, t.net_price::numeric np
      from transaction_po t
      where t.po_number in (select po from t_scope_po)
        and upper(trim(coalesce(t.currency,''))) = 'IDR'
        and t.net_price ~ ${numRe}
      order by t.po_number, t.line_subline, t.created_at desc, t.id desc;
      create index on t_tp_idr (po, li);

      create temp table t_tx as
      select p.transaction_id, max(p.update_time) ut
      from mapping_systemkey_po p
      where p.po in (select po from t_scope_po) and p.transaction_id is not null
      group by 1;
      create index on t_tx (transaction_id);

      create temp table t_okx as
      select tx.transaction_id, tx.ut
      from t_tx tx
      where not exists (
        select 1 from mapping_systemkey_po q
        where q.transaction_id = tx.transaction_id
          and q.po is not null
          and q.po not in (select po from t_scope_po)
      );
      create index on t_okx (transaction_id);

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
    `)
  })

  // 2. MPS + MPS Reserved + MPS Material (single pass)
  await exec('mps_prep', async () => {
    await client.query(`
      create temp table t_mps_val as
      select sk.system_key, sk.transaction_id,
        count(*) filter (where p.quanty_mapping ~ ${numRe}) n_num,
        count(*) filter (where not ${isSvc('p')}) nm,
        sum(case when p.quanty_mapping ~ ${numRe} then p.quanty_mapping::numeric * tp.np end) a,
        sum(case when ${isSvc('p')} and p.quanty_mapping ~ ${numRe} then p.quanty_mapping::numeric * tp.np end) a_svc,
        sum(case when not ${isSvc('p')} and p.quanty_mapping ~ ${numRe} then p.quanty_mapping::numeric * tp.np end) a_mat
      from t_sk sk
      join mapping_systemkey_po p on p.system_key = sk.system_key and p.transaction_id = sk.transaction_id
      left join t_tp_idr tp on tp.po = p.po and tp.li = p.material_line_item
      group by 1,2;
      create index on t_mps_val (system_key);
      create index on t_mps_val (transaction_id);

      create temp table t_mps_res as
      select p.system_key sk,
        max(nullif(p.vendor_code,'')) v,
        ${dt('max(coalesce(p.update_time, p.create_time))')} d,
        count(*) filter (where not ${isSvc('p')}) nm,
        sum(case when p.quanty_mapping ~ ${numRe} then p.quanty_mapping::numeric * tp.np end) a,
        sum(case when ${isSvc('p')} and p.quanty_mapping ~ ${numRe} then p.quanty_mapping::numeric * tp.np end) a_svc,
        sum(case when not ${isSvc('p')} and p.quanty_mapping ~ ${numRe} then p.quanty_mapping::numeric * tp.np end) a_mat
      from mapping_systemkey_po p
      left join t_tp_idr tp on tp.po = p.po and tp.li = p.material_line_item
      where p.status_id in (1,2)
        and p.po in (select po from t_scope_po)
        and p.system_key is not null and p.system_key <> ''
        and not exists (select 1 from t_txsk where t_txsk.system_key = p.system_key)
      group by p.system_key;
      create index on t_mps_res (sk);
    `)
  })

  await exec('mps', async () => {
    const { rows } = await client.query(`
      select m.vc v, coalesce(ms.name, 'Status ' || b.status_approval) s, m.d d,
        sm.project_type::text p, count(*) n,
        coalesce(sum(v.a), 0)::bigint a, coalesce(sum(v.a_svc), 0)::bigint a_svc
      from t_mps_val v
      join t_mps_b b on b.mps_transaction_id = v.transaction_id
      join t_mps_m m on m.mps_transaction_id = v.transaction_id
      left join mps_status ms on ms.id = b.status_approval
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
      select m.vc v, coalesce(ms.name, 'Status ' || b.status_approval) s, m.d d,
        sm.project_type::text p, count(*) n, coalesce(sum(v.a_mat), 0)::bigint a
      from t_mps_val v
      join t_mps_b b on b.mps_transaction_id = v.transaction_id
      join t_mps_m m on m.mps_transaction_id = v.transaction_id
      left join mps_status ms on ms.id = b.status_approval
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
            row_number() over (partition by k.v order by coalesce(b.update_time, b.create_time) desc nulls last, b.baseline_id desc) rn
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
      select z.sk, z.d, coalesce(v.a_mat, 0) a, z.wf
      from z
      join t_mps_val v on v.system_key = z.sk
      where v.nm > 0;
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
    // Status 1.a + Rp per BA-line bucket. Steps are separate statements so each
    // gets a fresh statement_timeout budget and emits its own timing.
    const baScopeSql = baScope('material_certificate_details', 'mc.ba_number')
      .replace(/in \(select po from scope_po\)/g, 'in (select po from t_scope_po)')
      .replace(/not in \(select po from scope_po\)/g, 'not in (select po from t_scope_po)')
    const step = async (label, sql) => {
      const t0 = Date.now()
      const res = await client.query(sql)
      log(`matcGr/${label}: ${Date.now() - t0} ms`)
      return res
    }

    // --- status path (shape of the old ~16s query + Partial ACK) ---
    await step('fa', `
      create temp table t_mgr_fa as select sk, d from t_matc_sk where wf = 'completed';
      create index on t_mgr_fa (sk)`)

    await step('fa_ba', `
      create temp table t_mgr_fa_ba as
      select distinct b.ba, b.sk from (
        select mc.ba_number ba, dd.system_key sk
        from material_certificates mc
        join material_certificate_details dd on dd.ba_number = mc.ba_number
        where ${baScopeSql}
          and dd.system_key is not null and dd.system_key <> ''
        group by mc.ba_number, dd.system_key) b
      where b.sk in (select sk from t_mgr_fa)
        and ${wfLatest('material_certificates', 'b.ba')} = 'completed';
      create index on t_mgr_fa_ba (ba);
      create index on t_mgr_fa_ba (sk, ba)`)

    // Keep line grain here (ba+li) so amount step can reuse it; status aggregate
    // still matches the old SK rollup with Partial ACK (1.a).
    await step('iface', `
      create temp table t_mgr_iface as
      select fb.sk, i.id, i.ba_number ba, btrim(i.line_item::text) li, i.export_status
      from oracle_fusion_intinv_005_interface i
      join t_mgr_fa_ba fb on fb.ba = i.ba_number
      where coalesce(i.file_type,'') not ilike 'service%'
        and coalesce(i.file_type,'') not ilike '%reversal%'
        and coalesce(i.export_status,'') <> 'GATE_FILTERED'
        and not exists (
          select 1 from material_certificate_details rej
          where rej.ba_number = i.ba_number
            and rej.line_item = i.line_item::text
            and rej.gr_rejected_at is not null);
      create index on t_mgr_iface (id);
      create index on t_mgr_iface (ba, sk, li)`)

    await step('ack', `
      create temp table t_mgr_ack as
      select distinct on (a.interface_id_ref) a.interface_id_ref, a.ack_status
      from oracle_fusion_intinv_005_ack a
      where a.interface_id_ref in (select id from t_mgr_iface)
      order by a.interface_id_ref, a.processing_date desc nulls last, a.id desc;
      create index on t_mgr_ack (interface_id_ref)`)

    await step('line_st', `
      create temp table t_mgr_line_st as
      select l.sk, l.id, l.ba, l.li,
        case
          when k.ack_status = 'SUCCESS' then 'ACK Success'
          when k.ack_status = 'ERROR' then 'ACK Error'
          when l.export_status = 'EXPORTED' or k.ack_status is not null then 'Waiting ACK'
          else 'Not Sent'
        end ls
      from t_mgr_iface l
      left join t_mgr_ack k on k.interface_id_ref = l.id;
      create index on t_mgr_line_st (sk);
      create index on t_mgr_line_st (ba, sk, li)`)

    await step('sk_st', `
      create temp table t_mgr_sk_st as
      select f.sk, f.d,
        case
          when g.sk is null then 'Not Sent'
          when g.ok = g.lines and g.lines > 0 then 'ACK Success'
          when g.ok > 0 then 'Partial ACK'
          when g.err > 0 then 'ACK Error'
          when g.sent > 0 then 'Waiting ACK'
          else 'Not Sent'
        end s
      from t_mgr_fa f
      left join (
        select sk, count(*) as lines,
          count(*) filter (where ls <> 'Not Sent') sent,
          count(*) filter (where ls = 'ACK Success') ok,
          count(*) filter (where ls = 'ACK Error') err
        from t_mgr_line_st group by sk
      ) g on g.sk = f.sk;
      create index on t_mgr_sk_st (sk);
      create index on t_mgr_sk_st (s, sk)`)

    // --- Rp: only (sk,po,li) buckets each SK status actually needs ---
    await step('need', `
      create temp table t_mgr_need as
      select s.sk,
        case
          when s.s in ('ACK Success', 'Partial ACK') then 'ACK Success'
          when s.s = 'Waiting ACK' then 'Waiting ACK'
          when s.s = 'ACK Error' then 'ACK Error'
          else 'Not Sent'
        end need_ls
      from t_mgr_sk_st s;
      create index on t_mgr_need (sk, need_ls)`)

    await step('ba_lines', `
      create temp table t_mgr_ba_lines as
      select distinct dd.system_key sk, dd.ba_number ba, dd.po_number po, btrim(dd.line_item) li
      from material_certificate_details dd
      join t_mgr_fa_ba fb on fb.ba = dd.ba_number and fb.sk = dd.system_key
      where dd.gr_rejected_at is null
        and dd.po_number is not null and nullif(btrim(dd.line_item), '') is not null;
      create index on t_mgr_ba_lines (ba, sk, li);
      create index on t_mgr_ba_lines (sk, po, li)`)

    await step('ba_line_st', `
      create temp table t_mgr_ba_line_st as
      select b.sk, b.po, b.li,
        case coalesce(min(case ls.ls
            when 'ACK Error' then 1
            when 'Waiting ACK' then 2
            when 'ACK Success' then 3
            else 4 end), 4)
          when 1 then 'ACK Error'
          when 2 then 'Waiting ACK'
          when 3 then 'ACK Success'
          else 'Not Sent'
        end ls
      from t_mgr_ba_lines b
      left join t_mgr_line_st ls on ls.ba = b.ba and ls.sk = b.sk and ls.li = b.li
      group by b.sk, b.po, b.li;
      create index on t_mgr_ba_line_st (sk, ls);
      create index on t_mgr_ba_line_st (sk, po, li)`)

    await step('val_lines', `
      create temp table t_mgr_val_lines as
      select b.sk, b.po, b.li, b.ls
      from t_mgr_ba_line_st b
      join t_mgr_need n on n.sk = b.sk and n.need_ls = b.ls;
      create index on t_mgr_val_lines (sk, po, li)`)

    // Join MPS qty×IDR only for the trimmed need-set (reuse t_sk + t_tp_idr).
    await step('mps_li', `
      create temp table t_mgr_mps_li as
      select p.system_key sk, p.po, btrim(p.material_line_item) li,
        sum(case when p.quanty_mapping ~ ${numRe} then p.quanty_mapping::numeric * tp.np end) a
      from (
        select distinct sk, po, li from t_mgr_val_lines
      ) need
      join t_sk sk on sk.system_key = need.sk
      join mapping_systemkey_po p
        on p.system_key = need.sk
       and p.transaction_id = sk.transaction_id
       and p.po = need.po
       and btrim(p.material_line_item) = need.li
       and not ${isSvc('p')}
      left join t_tp_idr tp on tp.po = p.po and tp.li = p.material_line_item
      group by p.system_key, p.po, btrim(p.material_line_item);
      create index on t_mgr_mps_li (sk, po, li)`)

    await step('amounts', `
      create temp table t_mgr_amt as
      select v.sk, v.ls, coalesce(sum(m.a), 0) a
      from t_mgr_val_lines v
      left join t_mgr_mps_li m on m.sk = v.sk and m.po = v.po and m.li = v.li
      group by v.sk, v.ls;
      create index on t_mgr_amt (sk, ls)`)

    const agg = await step('aggregate', `
      select ${vendorBySk('x.sk')} v, x.s, x.d, sm.project_type::text p, count(*) n, sum(x.a)::bigint a
      from (
        select s.sk, s.s, s.d, coalesce(a.a, 0) a
        from t_mgr_sk_st s
        left join t_mgr_amt a on a.sk = s.sk
      ) x
      left join sitelist_mt sm on sm.system_key = x.sk
      group by 1,2,3,4`)
    return agg.rows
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

      create temp table t_patp_need_all as
      with la_sc as materialized (
        select distinct on (la.system_key) la.system_key, btrim(la.scope_category) as scope_category
        from list_acceptance la
        where la.system_key in (select sk from t_patp_mps_sk) and coalesce(btrim(la.scope_category), '') <> ''
        order by la.system_key, la.create_time desc nulls last),
      sm_pt as materialized (
        select sm.system_key, sm.project_type
        from sitelist_mt sm
        where sm.system_key in (select sk from t_patp_mps_sk)),
      mt_sc as materialized (
        select sm.system_key, nullif(btrim(sm.content_column -> 0 ->> 'scope_category'), '') as scope_category
        from sitelist_mt sm
        where sm.system_key in (select sk from t_patp_mps_sk except select system_key from la_sc)
          and nullif(btrim(sm.content_column -> 0 ->> 'scope_category'), '') is not null),
      mptc_n as materialized (select id, btrim(name) as nm from master_project_type_code),
      msa_n as materialized (select btrim(project_type) pt, btrim(scope_category) sc, fatp, patp from master_scope_acceptance)
      select m.sk, m.v, m.d, max(sm.project_type)::text p,
        bool_or(coalesce(msa.fatp, false)) need_fatp,
        bool_or(coalesce(msa.patp, false)) need_patp
      from t_patp_mps_sk m
      join sm_pt sm on sm.system_key = m.sk
      left join mptc_n mptc on mptc.id = sm.project_type
      left join la_sc on la_sc.system_key = m.sk
      left join mt_sc on mt_sc.system_key = m.sk
      left join msa_n msa
        on msa.pt = mptc.nm
       and msa.sc = coalesce(la_sc.scope_category, mt_sc.scope_category)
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
        select sk.system_key sk,
          sum(case when p.quanty_mapping ~ ${numRe} then p.quanty_mapping::numeric * tp.np end) a
        from t_sk sk
        join t_patp_need n on n.sk = sk.system_key
        join mapping_systemkey_po p on p.system_key = sk.system_key and p.transaction_id = sk.transaction_id
        left join t_tp_idr tp on tp.po = p.po and tp.li = p.material_line_item
        group by sk.system_key),
      scope_res as materialized (
        select p.system_key sk,
          sum(case when p.quanty_mapping ~ ${numRe} then p.quanty_mapping::numeric * tp.np end) a
        from mapping_systemkey_po p
        join t_patp_need n on n.sk = p.system_key
        left join t_tp_idr tp on tp.po = p.po and tp.li = p.material_line_item
        where p.status_id in (1,2) and p.po in (select po from t_scope_po)
          and not exists (select 1 from t_txsk where t_txsk.system_key = p.system_key)
        group by p.system_key),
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
      tp_pv as materialized (
        select distinct on (t.po_number, t.line_subline)
          t.po_number, t.line_subline, t.net_price, t.currency
        from transaction_po t
        where t.po_number in (select distinct po_number from l)
        order by t.po_number, t.line_subline, t.created_at desc, t.id desc),
      pv as materialized (
        select lp.sk, sum(
            case when l.mapping_po_sk_quantity ~ ${numRe} then least(l.mapping_po_sk_quantity::numeric,
                  case when mp.quanty_mapping::text ~ ${numRe} then mp.quanty_mapping::numeric else l.mapping_po_sk_quantity::numeric end) end
            * case when tp.net_price ~ ${numRe} then tp.net_price::numeric end) a
        from t_latest_patp lp
        join l on l.acceptance_number = lp.an
        left join mp on mp.po = l.po_number and mp.material_line_item = l.line_item and mp.system_key = lp.sk
        join tp_pv tp on tp.po_number = l.po_number and tp.line_subline = l.line_item
        where upper(trim(coalesce(tp.currency,''))) = 'IDR'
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
        select distinct on (a.interface_id_ref) a.interface_id_ref, a.ack_status
        from oracle_fusion_intinv_005_ack a where a.interface_id_ref in (select id from t_patp_gr_i)
        order by a.interface_id_ref, a.processing_date desc nulls last, a.id desc),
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
        select b.v, b.d, b.p, coalesce(mv.a_mat, 0) a, ${funnelStatus} s
        from t_patp_b b left join mps_funnel_val mv on mv.sk = b.sk left join gi_agg g on g.sk = b.sk) x group by 2,3,4,5
      union all select 'patpGr' k, v, s, d, p, count(*) n, sum(a)::bigint a from (
        select b.v, b.d, b.p, coalesce(mv.a_svc, 0) a, ${funnelStatus} s
        from t_patp_b b left join mps_funnel_val mv on mv.sk = b.sk left join gr_agg g on g.sk = b.sk) x group by 2,3,4,5
      union all select 'patpFa' k, v, s, d, p, count(*) n, sum(a)::bigint a from (
        select b.v, b.d, b.p, coalesce(mv.a_all, 0) a, ${funnelStatus} s
        from t_patp_b b left join mps_funnel_val mv on mv.sk = b.sk left join fl g on g.sk = b.sk) x group by 2,3,4,5
    `)
    return rows
  })

  // 6. CAC All (persists t_cac_b, t_cac_gr_match, t_cac_fa_match, t_cac_ba_sk for fusionAll)
  await exec('cacAll', async () => {
    await client.query(`
      create temp table t_cac_scoped_ba as
      select ba from (
        select x.ba_number ba,
          bool_or(x.po_number in (select po from t_scope_po)) has_in,
          bool_or(x.po_number is not null and x.po_number not in (select po from t_scope_po)) has_out
        from acceptance_certificate_detail x group by 1) t
      where has_in and not has_out;
      create index on t_cac_scoped_ba (ba);

      create temp table t_cac_ba_sk_all as
      select distinct d.system_key sk, h.ba_number ba, nullif(h.vendor_code,'') v,
        coalesce(h.updated_at, h.created_at) ts
      from acceptance_certificate_detail d
      join t_cac_scoped_ba s on s.ba = d.ba_number
      join acceptance_certificate_header h on h.ba_number = d.ba_number
      where d.system_key is not null and d.system_key <> '';
      create index on t_cac_ba_sk_all (ba);
      create index on t_cac_ba_sk_all (sk);

      create temp table t_cac_wf as
      select distinct on (w.entity_id) w.entity_id ba, w.status wf
      from workflow_instances w
      where w.entity_type = 'acceptance_certificates' and w.entity_id in (select ba from t_cac_ba_sk_all)
      order by w.entity_id, w.version desc, w.id desc;
      create index on t_cac_wf (ba);

      create temp table t_cac_latest as
      with sk_status as materialized (
        select b.sk, max(b.v) v, ${dt('max(b.ts)')} d,
          case when bool_or(w.wf = 'completed') then 'completed'
               when bool_or(w.wf = 'in_progress') then 'in_progress'
               when bool_or(w.wf = 'rejected') then 'rejected'
               else null end wf
        from t_cac_ba_sk_all b left join t_cac_wf w on w.ba = b.ba
        group by b.sk),
      preferred as materialized (
        select distinct on (b.sk) b.sk, b.ba
        from t_cac_ba_sk_all b left join t_cac_wf w on w.ba = b.ba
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
        where d.mapping_id is not null and ${isSvc('m')}
        union all
        select * from (
          select distinct on (d.id) d.id, m.quanty_mapping, m.po, m.material_line_item
          from det d
          join mapping_systemkey_po m on m.po = d.po_number and m.material_line_item = d.line_item
            and m.system_key = d.sk and m.network_header is not distinct from d.network_header
          where d.mapping_id is null and ${isSvc('m')}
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
            case when mp.quanty_mapping ~ ${numRe} then mp.quanty_mapping::numeric end
            * case when tp.net_price ~ ${numRe} then tp.net_price::numeric end), 0)::bigint a
        from det d
        join mp on mp.id = d.id
        join tp on tp.po_number = mp.po and tp.line_subline = mp.material_line_item
        group by d.sk)
      select s.sk, s.v, s.d, sm.project_type::text p, coalesce(sv.a, 0) a, s.wf
      from sk_status s
      left join sk_val sv on sv.sk = s.sk
      left join sitelist_mt sm on sm.system_key = s.sk;

      create temp table t_cac_b as select sk, v, d, p, a from t_cac_latest where wf = 'completed';
      create index on t_cac_b (sk);

      create temp table t_cac_ba_done as
      select distinct bsa.ba
      from t_cac_ba_sk_all bsa
      join t_cac_wf wf on wf.ba = bsa.ba and wf.wf = 'completed'
      where bsa.sk in (select sk from t_cac_b);
      create index on t_cac_ba_done (ba);

      create temp table t_cac_ba_sk as
      select distinct d.ba_number ba, d.system_key sk from acceptance_certificate_detail d
      where d.ba_number in (select ba from t_cac_ba_done) and d.system_key is not null and d.system_key <> '';
      create index on t_cac_ba_sk (ba);
      create index on t_cac_ba_sk (sk);

      create temp table t_cac_ba_po as
      select distinct d.ba_number ba, d.po_number po from acceptance_certificate_detail d
      where d.ba_number in (select ba from t_cac_ba_done) and d.po_number is not null;
      create index on t_cac_ba_po (ba);
      create index on t_cac_ba_po (po);

      create temp table t_cac_gr_match as
      with ba_patp as materialized (
        select distinct bs.ba, la.acceptance_number an from t_cac_ba_sk bs
        join list_acceptance la on la.system_key = bs.sk and la.acceptance_category = 'PATP'),
      gr_i as materialized (
        select i.id, nullif(trim(i.system_key),'') sk, i.po_numbers po, i.acceptance_number an, i.ba_reference br
        from oracle_fusion_intinv_005_interface i
        where coalesce(i.file_type,'') ilike 'service%' and coalesce(i.export_status,'') <> 'GATE_FILTERED')
      select distinct i.id, bp.ba, i.an
      from gr_i i join t_cac_ba_sk bs on bs.sk = i.sk join t_cac_ba_po bp on bp.ba = bs.ba and bp.po = i.po
      union
      select distinct i.id, p.ba, i.an from gr_i i join ba_patp p on i.an = p.an
      union
      select distinct i.id, p.ba, i.an from gr_i i join ba_patp p on i.br = p.an
      union
      select distinct i.id, bd.ba, i.an from gr_i i join t_cac_ba_done bd on i.an = bd.ba where i.sk is null
      union
      select distinct i.id, bd.ba, i.an from gr_i i join t_cac_ba_done bd on i.br = bd.ba where i.sk is null;
      create index on t_cac_gr_match (id);
      create index on t_cac_gr_match (ba);

      create temp table t_cac_fa_match as
      with gr_an as materialized (select distinct ba, an from t_cac_gr_match where an is not null),
      fa_i as materialized (
        select i.id, i.po_number po, i.receipt_number rn,
          regexp_replace(regexp_replace(i.receipt_number, '_[0-9]+$', ''), '_v[0-9]+[.][0-9]+$', '') rs
        from oracle_fusion_intppm_002_interface i
        where coalesce(i.export_status,'') <> 'GATE_FILTERED'
          and i.po_number in (select po from t_cac_ba_po))
      select distinct f.id, g.ba
      from fa_i f
      join t_cac_ba_po bp on bp.po = f.po
      join gr_an g on g.ba = bp.ba and (f.rn = g.an or f.rs = g.an);
      create index on t_cac_fa_match (id);
      create index on t_cac_fa_match (ba);
    `)
    const { rows } = await client.query(`
      with gr_ack as materialized (
        select distinct on (a.interface_id_ref) a.interface_id_ref, a.ack_status
        from oracle_fusion_intinv_005_ack a where a.interface_id_ref in (select id from t_cac_gr_match)
        order by a.interface_id_ref, a.processing_date desc nulls last, a.id desc),
      gr_agg as materialized (
        select bs.sk, count(distinct g.id) lines,
          count(distinct g.id) filter (where k.ack_status = 'ERROR') err,
          count(distinct g.id) filter (where k.ack_status = 'SUCCESS') ok
        from t_cac_gr_match g
        join t_cac_ba_sk bs on bs.ba = g.ba
        left join gr_ack k on k.interface_id_ref = g.id
        group by bs.sk),
      fa_ack as materialized (
        select distinct on (a.interface_id_ref) a.interface_id_ref, a.ack_status
        from oracle_fusion_intppm_002_ack a where a.interface_id_ref in (select id from t_cac_fa_match)
        order by a.interface_id_ref, a.processing_date desc nulls last, a.id desc),
      fa_agg as materialized (
        select bs.sk, count(distinct f.id) lines,
          count(distinct f.id) filter (where k.ack_status = 'ERROR') err,
          count(distinct f.id) filter (where k.ack_status = 'SUCCESS') ok
        from t_cac_fa_match f
        join t_cac_ba_sk bs on bs.ba = f.ba
        left join fa_ack k on k.interface_id_ref = f.id
        group by bs.sk)
      select 'cac' k, v, s, d, p, count(*) n, sum(a)::bigint a from (
        select v, ${wfLabel} s, d, p, a from t_cac_latest) x group by 2,3,4,5
      union all select 'cacGr' k, v, s, d, p, count(*) n, sum(a)::bigint a from (
        select b.v, b.d, b.p, b.a, ${funnelStatus} s
        from t_cac_b b left join gr_agg g on g.sk = b.sk) y group by 2,3,4,5
      union all select 'cacFa' k, v, s, d, p, count(*) n, sum(a)::bigint a from (
        select b.v, b.d, b.p, b.a, ${funnelStatus} s
        from t_cac_b b left join fa_agg g on g.sk = b.sk) z group by 2,3,4,5
    `)
    return rows
  })

  // 7. Fusion All (reuses PATP + CAC temp tables — zero duplicate scans)
  await exec('fusionAll', async () => {
    const { rows } = await client.query(`
      with u as materialized (
        select x.sk, max(x.v) v, max(x.d) d, max(sm.project_type)::text p from (
          select sk, v, d from t_patp_b
          union all
          select sk, v, d from t_cac_b) x
        left join sitelist_mt sm on sm.system_key = x.sk
        group by x.sk),
      mps_val as materialized (
        select sk.system_key sk,
          coalesce(sum(case when ${isSvc('p')} and p.quanty_mapping ~ ${numRe} then p.quanty_mapping::numeric * tp.np end), 0) a_svc,
          coalesce(sum(case when p.quanty_mapping ~ ${numRe} then p.quanty_mapping::numeric * tp.np end), 0) a_all
        from t_sk sk
        join u on u.sk = sk.system_key
        join mapping_systemkey_po p on p.system_key = sk.system_key and p.transaction_id = sk.transaction_id
        left join t_tp_idr tp on tp.po = p.po and tp.li = p.material_line_item
        group by sk.system_key
        union all
        select p.system_key sk,
          coalesce(sum(case when ${isSvc('p')} and p.quanty_mapping ~ ${numRe} then p.quanty_mapping::numeric * tp.np end), 0),
          coalesce(sum(case when p.quanty_mapping ~ ${numRe} then p.quanty_mapping::numeric * tp.np end), 0)
        from mapping_systemkey_po p
        join u on u.sk = p.system_key
        left join t_tp_idr tp on tp.po = p.po and tp.li = p.material_line_item
        where p.status_id in (1,2) and p.po in (select po from t_scope_po)
          and not exists (select 1 from t_sk sk where sk.system_key = p.system_key)
        group by p.system_key),
      gr_cac as materialized (
        select distinct g.id, bs.sk
        from t_cac_gr_match g
        join t_cac_ba_sk bs on bs.ba = g.ba),
      fa_cac as materialized (
        select distinct f.id, bs.sk
        from t_cac_fa_match f
        join t_cac_ba_sk bs on bs.ba = f.ba),
      gr_all as materialized (
        select id, sk from t_patp_gr_i
        union
        select id, sk from gr_cac),
      fa_all as materialized (
        select id, sk from t_patp_fa
        union
        select id, sk from fa_cac),
      gr_ack as materialized (
        select distinct on (a.interface_id_ref) a.interface_id_ref, a.ack_status
        from oracle_fusion_intinv_005_ack a where a.interface_id_ref in (select id from gr_all)
        order by a.interface_id_ref, a.processing_date desc nulls last, a.id desc),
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
      ns as materialized (
        select u.sk, u.v, u.d, u.p, coalesce(mv.a_svc, 0) a
        from u
        left join mps_val mv on mv.sk = u.sk
        where not exists (select 1 from g_gr g where g.sk = u.sk)),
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
            when not coalesce(l.has_svc, false) then 'No service line'
            when coalesce(l.has_out_po, false) then 'Non-Fusion PO'
            when exists (select 1 from t_sk sk where sk.system_key = ns.sk)
              and not coalesce(mf.mps_fa, false) then 'MPS not Fully Approved'
            when not coalesce(l.has_mat, false)
              and not exists (select 1 from t_cac_b c where c.sk = ns.sk)
              then 'Awaiting CAC (service-only)'
            when coalesce(l.has_mat, false)
              and not exists (select 1 from t_patp_b p where p.sk = ns.sk)
              and not exists (select 1 from ns_gi_ok g where g.sk = ns.sk)
              then 'Missing send gate'
            else 'Other / not yet exported'
          end s
        from ns
        left join ns_line l on l.sk = ns.sk
        left join ns_mps_fa mf on mf.sk = ns.sk)
      select 'fusionGr' k, v, s, d, p, count(*) n, sum(a)::bigint a from (
        select u.v, u.d, u.p, coalesce(mv.a_svc, 0) a, ${funnelStatus} s
        from u
        left join mps_val mv on mv.sk = u.sk
        left join g_gr g on g.sk = u.sk) x group by 2,3,4,5
      union all select 'fusionFa' k, v, s, d, p, count(*) n, sum(a)::bigint a from (
        select u.v, u.d, u.p, coalesce(mv.a_all, 0) a, ${funnelStatus} s
        from u
        left join mps_val mv on mv.sk = u.sk
        left join g_fa g on g.sk = u.sk) y group by 2,3,4,5
      union all select 'fusionGrNotSent' k, v, s, d, p, count(*) n, sum(a)::bigint a from (
        select v, s, d, p, a from ns_reason) z group by 2,3,4,5
    `)
    return rows
  })

  // 8. Netgear runs in parallel via heavyJobs in sanitation-snapshot.mjs so it does not add to Track 1 wall-clock time.
}
