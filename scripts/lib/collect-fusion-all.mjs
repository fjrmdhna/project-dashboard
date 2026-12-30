/**
 * Page 2 GR Service + Fixed Asset via temp tables.
 * Same rules as the standalone fusionAll query. Price lookup is one IDR table,
 * not one lateral query per mapping line.
 *
 * @param {import('pg').PoolClient} client
 * @param {{
 *   scopePoSql: string,
 *   numRe: string,
 *   isSvc: (alias: string) => string,
 *   dt: (expr: string) => string,
 *   funnelStatus: string,
 *   log?: (msg: string) => void,
 * }} opts
 */
import { createScopedOkx } from './collect-okx.mjs'
import { prepareFusionLineValues } from './fusion-line-values.mjs'
import { normalizeErrorSql } from './error-normalize.mjs'
import { GATE_FAIL_SQL } from './fusion-pmis.mjs'

export async function collectFusionAllRows(client, opts) {
  const { scopePoSql, numRe, isSvc, dt, funnelStatus, log = () => {}, onErrorRows } = opts
  const t0 = Date.now()
  const step = async (name, fn) => {
    const t = Date.now()
    await fn()
    log(`fusionAll/${name}: ${Date.now() - t} ms`)
  }

  await step('base', async () => {
    await client.query(`
      drop table if exists fx_scope_po;
      drop table if exists fx_price;
      drop table if exists fx_tx;
      drop table if exists fx_okx;
      drop table if exists fx_m;
      drop table if exists fx_sk;
      drop table if exists fx_txsk;
      drop table if exists fx_patp_b;
      drop table if exists fx_cac_b;
      drop table if exists fx_u;
      drop table if exists fx_val;
      drop table if exists fx_gr_all;
      drop table if exists fx_fa_all;
      drop table if exists fx_g_gr;
      drop table if exists fx_g_fa;
      drop table if exists fx_gr_ack;
      drop table if exists fx_fa_ack;

      create temp table fx_scope_po as
      select po from (${scopePoSql}) s(po);
      create index on fx_scope_po (po);
      analyze fx_scope_po;

      create temp table fx_price as
      select distinct on (t.po_number, t.line_subline)
        t.po_number po, t.line_subline li, t.net_price::numeric np
      from transaction_po t
      join fx_scope_po sp on sp.po = t.po_number
      where upper(trim(coalesce(t.currency, ''))) = 'IDR'
        and t.net_price ~ ${numRe}
      order by t.po_number, t.line_subline, t.created_at desc, t.id desc;
      create index on fx_price (po, li);
    `)
    await createScopedOkx(client, { scopeTable: 'fx_scope_po', prefix: 'fx' })
    await client.query(`
      create temp table fx_m as
      select t.mps_transaction_id, max(nullif(t.vendor_code, '')) vc,
        ${dt('greatest(max(t.created_date), max(okx.ut))')} d
      from mps_transaction t
      join fx_okx okx on okx.transaction_id = t.mps_transaction_id
      group by 1;
      create index on fx_m (mps_transaction_id);

      create temp table fx_sk as
      select distinct on (p.system_key) p.system_key, p.transaction_id
      from mapping_systemkey_po p
      join fx_okx okx on okx.transaction_id = p.transaction_id
      where p.system_key is not null and p.system_key <> ''
      order by p.system_key, p.update_time desc nulls last, p.transaction_id desc;
      create index on fx_sk (system_key);

      create temp table fx_txsk as
      select distinct system_key
      from mapping_systemkey_po
      where transaction_id is not null and transaction_id <> '' and system_key is not null;
      create index on fx_txsk (system_key);
    `)
  })

  await step('patp_sk', async () => {
    await client.query(`
      create temp table fx_mps_tx as
      select sk.system_key sk, m.vc v, m.d d
      from fx_sk sk
      join fx_m m on m.mps_transaction_id = sk.transaction_id;
      create index on fx_mps_tx (sk);

      create temp table fx_mps_res as
      select p.system_key sk, max(nullif(p.vendor_code, '')) v,
        ${dt('max(coalesce(p.update_time, p.create_time))')} d
      from mapping_systemkey_po p
      join fx_scope_po sp on sp.po = p.po
      where p.status_id in (1, 2)
        and p.system_key is not null and p.system_key <> ''
        and not exists (select 1 from fx_txsk x where x.system_key = p.system_key)
      group by p.system_key;
      create index on fx_mps_res (sk);

      create temp table fx_mps_sk as
      select sk, v, d from fx_mps_tx
      union all
      select sk, v, d from fx_mps_res;
      create index on fx_mps_sk (sk);
      analyze fx_mps_sk;
    `)
  })

  await step('patp_la', async () => {
    await client.query(`
      create temp table fx_la_sc as
      select distinct on (la.system_key) la.system_key, btrim(la.scope_category) as scope_category
      from list_acceptance la
      join fx_mps_sk m on m.sk = la.system_key
      where coalesce(btrim(la.scope_category), '') <> ''
      order by la.system_key, la.create_time desc nulls last;
      create index on fx_la_sc (system_key);
      analyze fx_la_sc;
    `)
  })

  await step('patp_site', async () => {
    await client.query(`
      create temp table fx_sm_pt as
      select sm.system_key, sm.project_type
      from fx_mps_sk m
      join sitelist_mt sm on sm.system_key = m.sk;
      create index on fx_sm_pt (system_key);
      analyze fx_sm_pt;
    `)
  })

  await step('patp_mt', async () => {
    await client.query(`
      -- JSON scope is only the fallback when list_acceptance has no scope category.
      create temp table fx_need_mt as
      select m.sk
      from fx_mps_sk m
      where not exists (select 1 from fx_la_sc la where la.system_key = m.sk);
      create index on fx_need_mt (sk);
      analyze fx_need_mt;

      create temp table fx_mt_sc as
      select sm.system_key, nullif(btrim(sm.content_column -> 0 ->> 'scope_category'), '') as scope_category
      from fx_need_mt m
      join sitelist_mt sm on sm.system_key = m.sk
      where nullif(btrim(sm.content_column -> 0 ->> 'scope_category'), '') is not null;
      create index on fx_mt_sc (system_key);
    `)
  })

  await step('patp_need', async () => {
    await client.query(`
      create temp table fx_mptc as
      select id, btrim(name) as nm from master_project_type_code;
      create temp table fx_msa as
      select btrim(project_type) pt, btrim(scope_category) sc, patp from master_scope_acceptance;
      create index on fx_mptc (id);
      create index on fx_msa (pt, sc);

      create temp table fx_patp_need as
      select m.sk, m.v, m.d, max(sm.project_type)::text p
      from fx_mps_sk m
      join fx_sm_pt sm on sm.system_key = m.sk
      left join fx_mptc mptc on mptc.id = sm.project_type
      left join fx_la_sc la_sc on la_sc.system_key = m.sk
      left join fx_mt_sc mt_sc on mt_sc.system_key = m.sk
      left join fx_msa msa
        on msa.pt = mptc.nm
       and msa.sc = coalesce(la_sc.scope_category, mt_sc.scope_category)
      group by m.sk, m.v, m.d
      having bool_or(coalesce(msa.patp, false));
      create index on fx_patp_need (sk);
      analyze fx_patp_need;
    `)
  })

  await step('patp', async () => {
    await client.query(`
      create temp table fx_patp_latest as
      select distinct on (la.system_key)
        la.system_key sk, la.acceptance_number an, n.v, n.d, n.p, la.status st
      from list_acceptance la
      join fx_patp_need n on n.sk = la.system_key
      where la.acceptance_number like 'PATP-%'
      order by la.system_key, coalesce(la.update_time, la.create_time) desc nulls last, la.acceptance_number desc;
      create index on fx_patp_latest (sk);

      -- Any Fully Approved PATP wins, even when a newer PATP row is not Fully Approved.
      create temp table fx_patp_fa as
      select distinct on (la.system_key)
        la.system_key sk, la.acceptance_number an, la.status st
      from list_acceptance la
      join fx_patp_latest p on p.sk = la.system_key
      where la.acceptance_number like 'PATP-%'
        and la.status like 'Acceptance Fully Approved%'
      order by la.system_key, coalesce(la.update_time, la.create_time) desc nulls last, la.acceptance_number desc;
      create index on fx_patp_fa (sk);

      create temp table fx_latest_patp as
      select p.sk, coalesce(fa.an, p.an) an, p.v, p.d, p.p, coalesce(fa.st, p.st) st
      from fx_patp_latest p
      left join fx_patp_fa fa on fa.sk = p.sk;
      create index on fx_latest_patp (sk);

      create temp table fx_patp_b as
      select sk, v, d from fx_latest_patp where st like 'Acceptance Fully Approved%';
      create index on fx_patp_b (sk);
    `)
  })

  await step('cac', async () => {
    await client.query(`
      create temp table fx_ba_in as
      select distinct d.ba_number ba
      from acceptance_certificate_detail d
      join fx_scope_po sp on sp.po = d.po_number;
      create index on fx_ba_in (ba);

      create temp table fx_scoped_ba as
      select i.ba
      from fx_ba_in i
      where not exists (
        select 1
        from acceptance_certificate_detail d
        where d.ba_number = i.ba
          and d.po_number is not null
          and not exists (select 1 from fx_scope_po sp where sp.po = d.po_number)
      );
      create index on fx_scoped_ba (ba);

      create temp table fx_ba_sk_all as
      select distinct d.system_key sk, h.ba_number ba, nullif(h.vendor_code, '') v,
        coalesce(h.updated_at, h.created_at) ts
      from acceptance_certificate_detail d
      join fx_scoped_ba s on s.ba = d.ba_number
      join acceptance_certificate_header h on h.ba_number = d.ba_number
      where d.system_key is not null and d.system_key <> '';
      create index on fx_ba_sk_all (ba);
      create index on fx_ba_sk_all (sk);

      create temp table fx_wf as
      select distinct on (w.entity_id) w.entity_id ba, w.status wf
      from workflow_instances w
      where w.entity_type = 'acceptance_certificates'
        and w.entity_id in (select ba from fx_ba_sk_all)
      order by w.entity_id, w.version desc, w.id desc;
      create index on fx_wf (ba);

      create temp table fx_cac_b as
      select b.sk, max(b.v) v, ${dt('max(b.ts)')} d
      from fx_ba_sk_all b
      left join fx_wf w on w.ba = b.ba
      group by b.sk
      having bool_or(w.wf = 'completed');
      create index on fx_cac_b (sk);

      create temp table fx_u as
      select x.sk, max(x.v) v, max(x.d) d, max(sm.project_type)::text p
      from (
        select sk, v, d from fx_patp_b
        union all
        select sk, v, d from fx_cac_b
      ) x
      left join sitelist_mt sm on sm.system_key = x.sk
      group by x.sk;
      create index on fx_u (sk);
    `)
  })

  await step('match', async () => {
    await client.query(`
      create temp table fx_val as
      select sk.system_key sk,
        coalesce(sum(case when ${isSvc('p')} and p.quanty_mapping ~ ${numRe} then p.quanty_mapping::numeric * pr.np end), 0) a_svc,
        coalesce(sum(case when p.quanty_mapping ~ ${numRe} then p.quanty_mapping::numeric * pr.np end), 0) a_all
      from fx_sk sk
      join fx_u u on u.sk = sk.system_key
      join mapping_systemkey_po p on p.system_key = sk.system_key and p.transaction_id = sk.transaction_id
      left join fx_price pr on pr.po = p.po and pr.li = p.material_line_item
      group by sk.system_key
      union all
      select p.system_key sk,
        coalesce(sum(case when ${isSvc('p')} and p.quanty_mapping ~ ${numRe} then p.quanty_mapping::numeric * pr.np end), 0),
        coalesce(sum(case when p.quanty_mapping ~ ${numRe} then p.quanty_mapping::numeric * pr.np end), 0)
      from mapping_systemkey_po p
      join fx_u u on u.sk = p.system_key
      left join fx_price pr on pr.po = p.po and pr.li = p.material_line_item
      where p.status_id in (1, 2) and p.po in (select po from fx_scope_po)
        and not exists (select 1 from fx_sk sk where sk.system_key = p.system_key)
      group by p.system_key;
      create index on fx_val (sk);

      create temp table fx_patp_an as
      select distinct la.system_key sk, la.acceptance_number an
      from list_acceptance la
      where la.acceptance_number like 'PATP-%'
        and la.status like 'Acceptance Fully Approved%'
        and la.system_key in (select sk from fx_patp_b);
      create index on fx_patp_an (an);

      create temp table fx_ba_done as
      select distinct bsa.ba
      from fx_ba_sk_all bsa
      join fx_wf w on w.ba = bsa.ba and w.wf = 'completed'
      where bsa.sk in (select sk from fx_cac_b);
      create index on fx_ba_done (ba);

      create temp table fx_ba_sk as
      select distinct d.ba_number ba, d.system_key sk
      from acceptance_certificate_detail d
      where d.ba_number in (select ba from fx_ba_done)
        and d.system_key is not null and d.system_key <> '';
      create index on fx_ba_sk (ba);
      create index on fx_ba_sk (sk);

      create temp table fx_ba_po as
      select distinct d.ba_number ba, d.po_number po
      from acceptance_certificate_detail d
      where d.ba_number in (select ba from fx_ba_done) and d.po_number is not null;
      create index on fx_ba_po (ba);
      create index on fx_ba_po (po);

      create temp table fx_ba_patp as
      select distinct bs.ba, la.acceptance_number an
      from fx_ba_sk bs
      join list_acceptance la on la.system_key = bs.sk and la.acceptance_category = 'PATP';
      create index on fx_ba_patp (an);

      create temp table fx_gr_i as
      select i.id, nullif(trim(i.system_key), '') sk, i.po_numbers po, i.acceptance_number an, i.ba_reference br
      from oracle_fusion_intinv_005_interface i
      where coalesce(i.file_type, '') ilike 'service%'
        and coalesce(i.export_status, '') <> 'GATE_FILTERED';
      create index on fx_gr_i (an);
      create index on fx_gr_i (br);
      create index on fx_gr_i (sk);

      create temp table fx_gr_patp as
      select i.id, ba.sk from fx_patp_an ba join fx_gr_i i on i.an = ba.an
      union
      select i.id, ba.sk from fx_patp_an ba join fx_gr_i i on i.br = ba.an;
      create index on fx_gr_patp (id);

      create temp table fx_gr_match as
      select distinct i.id, bp.ba, i.an
      from fx_gr_i i
      join fx_ba_sk bs on bs.sk = i.sk
      join fx_ba_po bp on bp.ba = bs.ba and bp.po = i.po
      union
      select distinct i.id, p.ba, i.an from fx_gr_i i join fx_ba_patp p on i.an = p.an
      union
      select distinct i.id, p.ba, i.an from fx_gr_i i join fx_ba_patp p on i.br = p.an
      union
      select distinct i.id, bd.ba, i.an from fx_gr_i i join fx_ba_done bd on i.an = bd.ba where i.sk is null
      union
      select distinct i.id, bd.ba, i.an from fx_gr_i i join fx_ba_done bd on i.br = bd.ba where i.sk is null;
      create index on fx_gr_match (ba);

      create temp table fx_gr_cac as
      select distinct g.id, bs.sk
      from fx_gr_match g
      join fx_ba_sk bs on bs.ba = g.ba;
      create index on fx_gr_cac (id);

      create temp table fx_fa_psrc as
      select i.id, i.receipt_number rn, regexp_replace(i.receipt_number, '_[0-9]+$', '') rs
      from oracle_fusion_intppm_002_interface i
      where i.receipt_number like 'PATP-%'
        and coalesce(i.export_status, '') <> 'GATE_FILTERED';
      create index on fx_fa_psrc (rn);
      create index on fx_fa_psrc (rs);

      create temp table fx_fa_patp as
      select f.id, ba.sk from fx_patp_an ba join fx_fa_psrc f on f.rn = ba.an
      union
      select f.id, ba.sk from fx_patp_an ba join fx_fa_psrc f on f.rs = ba.an;

      create temp table fx_fa_i as
      select i.id, i.po_number po, i.receipt_number rn,
        regexp_replace(regexp_replace(i.receipt_number, '_[0-9]+$', ''), '_v[0-9]+[.][0-9]+$', '') rs
      from oracle_fusion_intppm_002_interface i
      where coalesce(i.export_status, '') <> 'GATE_FILTERED'
        and i.po_number in (select po from fx_ba_po);
      create index on fx_fa_i (po);

      create temp table fx_fa_cac as
      select distinct f.id, bs.sk
      from fx_fa_i f
      join fx_ba_po bp on bp.po = f.po
      join fx_gr_match g on g.ba = bp.ba and (f.rn = g.an or f.rs = g.an)
      join fx_ba_sk bs on bs.ba = g.ba;

      create temp table fx_gr_all as
      select id, sk from fx_gr_patp
      union
      select id, sk from fx_gr_cac;
      create index on fx_gr_all (id);
      create index on fx_gr_all (sk);

      create temp table fx_fa_all as
      select id, sk from fx_fa_patp
      union
      select id, sk from fx_fa_cac;
      create index on fx_fa_all (id);
      create index on fx_fa_all (sk);

    `)
    await prepareFusionLineValues(client, {
      numRe,
      isSvc,
      universe: 'fx_u',
      skTable: 'fx_sk',
      priceTable: 'fx_price',
      scopeTable: 'fx_scope_po',
      patpTable: 'fx_patp_b',
      cacTable: 'fx_cac_b',
      cacDoneTable: 'fx_ba_done',
      grAll: 'fx_gr_all',
      faAll: 'fx_fa_all',
    })
    await client.query(`
      create temp table fx_gr_ack as
      select interface_id_ref, ack_status, error_message from fl_gr_ack;
      create index on fx_gr_ack (interface_id_ref);

      create temp table fx_sap_ok as
      select po, li from fl_sap_ok;
      create index on fx_sap_ok (po, li);

      create temp table fx_gr_sap as
      select id from fl_gr_sap;
      create index on fx_gr_sap (id);

      create temp table fx_svc_line as
      select distinct u.sk, p.po, p.material_line_item::text li
      from fx_u u
      join fx_sk sk on sk.system_key = u.sk
      join mapping_systemkey_po p on p.system_key = sk.system_key and p.transaction_id = sk.transaction_id
      where ${isSvc('p')};
      create index on fx_svc_line (sk);

      create temp table fx_sap_done as
      select l.sk
      from fx_svc_line l
      left join fx_sap_ok s on s.po = l.po and s.li = l.li
      group by l.sk
      having bool_and(s.po is not null);
      create index on fx_sap_done (sk);

      create temp table fx_gr_fail as
      select distinct sk from (
        select nullif(trim(i.system_key), '') sk
        from oracle_fusion_intinv_005_interface i
        where ${GATE_FAIL_SQL('i', { serviceHold: true })}
          and coalesce(i.file_type, '') ilike 'service%'
          and nullif(trim(i.system_key), '') in (select sk from fx_u)
        union
        select ba.sk
        from fx_patp_an ba
        join oracle_fusion_intinv_005_interface i
          on i.acceptance_number = ba.an or i.ba_reference = ba.an
        where ${GATE_FAIL_SQL('i', { serviceHold: true })}
          and coalesce(i.file_type, '') ilike 'service%'
        union
        select bs.sk
        from fx_ba_sk bs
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
        from fx_patp_an ba
        join oracle_fusion_intppm_002_interface i
          on i.receipt_number = ba.an
          or i.receipt_number like ba.an || '\\_%'
        where ${GATE_FAIL_SQL('i')}
        union
        select bs.sk
        from fx_ba_sk bs
        join oracle_fusion_intppm_002_interface i
          on i.receipt_number = bs.ba
          or i.receipt_number like bs.ba || '\\_%'
        where ${GATE_FAIL_SQL('i')}
      ) x;
      create index on fx_fa_fail (sk);

      create temp table fx_g_gr as
      select f.sk, count(distinct f.id) lines,
        count(distinct f.id) filter (where k.ack_status = 'ERROR') err,
        count(distinct f.id) filter (where k.ack_status = 'SUCCESS') ok
      from fl_gr_owned f
      left join fx_gr_sap sap on sap.id = f.id
      left join fx_gr_ack k on k.interface_id_ref = f.id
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
  })

  const { rows } = await client.query(`
    with u_line as (
      select u.sk,
        bool_or(${isSvc('p')}) has_svc,
        bool_or(not ${isSvc('p')}) has_mat
      from fx_u u
      join fx_sk sk on sk.system_key = u.sk
      join mapping_systemkey_po p on p.system_key = sk.system_key and p.transaction_id = sk.transaction_id
      group by u.sk
    ),
    gi_ok as (
      select distinct i.system_key sk
      from oracle_fusion_intinv_006_interface i
      join fx_u u on u.sk = i.system_key
      where coalesce(i.export_status, '') <> 'GATE_FILTERED'
        and exists (
          select 1 from oracle_fusion_intinv_006_ack a
          where a.interface_id_ref = i.id and a.ack_status = 'SUCCESS')
    ),
    gr_ready as (
      select u.sk,
        case
          when g.sk is not null then null
          when not coalesce(l.has_svc, false) then 'Blocked: No service line'
          when not coalesce(l.has_mat, false) and c.sk is null then 'Blocked: Awaiting CAC'
          else null
        end block
      from fx_u u
      left join u_line l on l.sk = u.sk
      left join fx_g_gr g on g.sk = u.sk
      left join fx_cac_b c on c.sk = u.sk
    ),
    fa_ready as (
      select u.sk,
        case
          when g.sk is not null then null
          when coalesce(l.has_mat, false) and gi.sk is null then 'Blocked: Awaiting GI'
          when coalesce(l.has_svc, false) and sd.sk is null and (gr.sk is null or gr.ok < gr.lines or gr.err > 0) then 'Blocked: Awaiting GR Service'
          when not coalesce(l.has_mat, false) and not coalesce(l.has_svc, false) then 'Blocked: No asset line'
          else null
        end block
      from fx_u u
      left join u_line l on l.sk = u.sk
      left join fx_g_fa g on g.sk = u.sk
      left join gi_ok gi on gi.sk = u.sk
      left join fx_g_gr gr on gr.sk = u.sk
      left join fx_sap_done sd on sd.sk = u.sk
    ),
    ns as (
      select u.sk, u.v, u.d, u.p, coalesce(lv.svc_src_a, 0) a
      from fx_u u
      left join fl_val lv on lv.sk = u.sk
      join gr_ready r on r.sk = u.sk and r.block is null
      where not exists (select 1 from fx_g_gr g where g.sk = u.sk)
        and not exists (select 1 from fx_sap_done sd where sd.sk = u.sk)
    ),
    ns_line as (
      select ns.sk,
        bool_or(${isSvc('p')}) has_svc,
        bool_or(not ${isSvc('p')}) has_mat,
        bool_or(p.po is not null and p.po not in (select po from fx_scope_po)) has_out_po
      from ns
      join fx_sk sk on sk.system_key = ns.sk
      join mapping_systemkey_po p on p.system_key = sk.system_key and p.transaction_id = sk.transaction_id
      group by ns.sk
      union all
      select ns.sk,
        bool_or(${isSvc('p')}),
        bool_or(not ${isSvc('p')}),
        bool_or(p.po is not null and p.po not in (select po from fx_scope_po))
      from ns
      join mapping_systemkey_po p on p.system_key = ns.sk
      where not exists (select 1 from fx_sk sk where sk.system_key = ns.sk)
        and p.status_id in (1, 2) and p.po in (select po from fx_scope_po)
      group by ns.sk
    ),
    ns_mps_fa as (
      select distinct on (sk.system_key) sk.system_key sk,
        coalesce(ms.name = 'MPS Fully Approved', false) mps_fa
      from fx_sk sk
      join ns on ns.sk = sk.system_key
      join mps_transaction t on t.mps_transaction_id = sk.transaction_id
      left join mps_status ms on ms.id = t.status_approval
      order by sk.system_key, t.id desc
    ),
    ns_reason as (
      select ns.sk, ns.v, ns.d, ns.p, ns.a,
        case
          when coalesce(l.has_out_po, false) then 'Non-Fusion PO'
          when exists (select 1 from fx_sk sk where sk.system_key = ns.sk)
            and not coalesce(mf.mps_fa, false) then 'MPS not Fully Approved'
          when coalesce(l.has_mat, false)
            and not exists (select 1 from fx_patp_b p where p.sk = ns.sk)
            and not exists (select 1 from fx_cac_b c where c.sk = ns.sk)
            then 'Missing send gate'
          else 'Other / not yet exported'
        end s
      from ns
      left join ns_line l on l.sk = ns.sk
      left join ns_mps_fa mf on mf.sk = ns.sk
    )
    select 'fusionGr' k, v, s, d, p, count(*)::int n, coalesce(sum(a), 0)::bigint a,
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
      from fx_u u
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
      ) st
    ) x group by 2, 3, 4, 5
    union all
    select 'fusionFa' k, v, s, d, p, count(*)::int n, coalesce(sum(a), 0)::bigint a,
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
      from fx_u u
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
      ) st
    ) y group by 2, 3, 4, 5
    union all
    select 'fusionGrNotSent' k, v, s, d, p, count(*)::int n, coalesce(sum(a), 0)::bigint a,
      0::bigint ao, 0::bigint au
    from (
      select v, s, d, p, a from ns_reason
    ) z group by 2, 3, 4, 5
  `)
  if (typeof onErrorRows === 'function') {
    const tErr = Date.now()
    const { rows: grErrRows } = await client.query(`
      with gr_err_keys as (
        select u.sk, u.v, u.d, u.p, (${funnelStatus}) as ss
        from fx_u u
        join fx_g_gr g on g.sk = u.sk
        where (${funnelStatus}) in ('Error', 'Partial Success')
      ),
      sk_err as (
        select distinct ek.sk, ek.v, ek.ss, ek.d, ek.p,
          ${normalizeErrorSql('la.error_message')} as s
        from gr_err_keys ek
        join fl_gr_owned f on f.sk = ek.sk
        join fx_gr_ack la on la.interface_id_ref = f.id
        where la.ack_status = 'ERROR'
      )
      select 'fusionGrErrors' as k, v, ss, s, d, p, count(*)::int as n
      from sk_err
      group by 2, 3, 4, 5, 6
    `)
    const { rows: faErrRows } = await client.query(`
      with fa_err_keys as (
        select u.sk, u.v, u.d, u.p, (${funnelStatus}) as ss
        from fx_u u
        join fx_g_fa g on g.sk = u.sk
        where (${funnelStatus}) in ('Error', 'Partial Success')
      ),
      sk_err as (
        select distinct ek.sk, ek.v, ek.ss, ek.d, ek.p,
          ${normalizeErrorSql('la.error_message')} as s
        from fa_err_keys ek
        join fl_fa_owned f on f.sk = ek.sk
        join fx_fa_ack la on la.interface_id_ref = f.id
        where la.ack_status = 'ERROR'
      )
      select 'fusionFaErrors' as k, v, ss, s, d, p, count(*)::int as n
      from sk_err
      group by 2, 3, 4, 5, 6
    `)
    onErrorRows([...grErrRows, ...faErrRows])
    log(`fusionAll/errors: ${Date.now() - tErr} ms, gr=${grErrRows.length}, fa=${faErrRows.length}`)
  }
  log(`fusionAll/total: ${Date.now() - t0} ms, rows=${rows.length}`)
  return rows
}
