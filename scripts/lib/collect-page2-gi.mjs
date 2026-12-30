/**
 * Page 2 GI Material via temp tables.
 * Same gates as the standalone page2Gi query. Line checks use joins, not one subquery per line.
 *
 * @param {import('pg').PoolClient} client
 * @param {{
 *   scopePoSql: string,
 *   numRe: string,
 *   isSvc: (alias: string) => string,
 *   zeroQtySql: string,
 *   qtySql: (col: string) => string,
 *   acceptedSql: string,
 *   funnelStatus: string,
 *   dt: (expr: string) => string,
 *   log?: (msg: string) => void,
 * }} opts
 */
import { normalizeErrorSql } from './error-normalize.mjs'
import { GATE_FAIL_SQL } from './fusion-pmis.mjs'

export async function collectPage2GiRows(client, opts) {
  const { scopePoSql, numRe, isSvc, zeroQtySql, qtySql, acceptedSql, funnelStatus, dt, log = () => {}, onErrorRows } = opts
  const t0 = Date.now()
  const step = async (name, fn) => {
    const t = Date.now()
    await fn()
    log(`page2Gi/${name}: ${Date.now() - t} ms`)
  }

  await step('prep', async () => {
    await client.query(`
      drop table if exists gi_scope_po;
      drop table if exists gi_scope_sk;
      drop table if exists gi_price;
      drop table if exists gi_acc;
      drop table if exists gi_sk;
      drop table if exists gi_line;
      drop table if exists gi_gate;
      drop table if exists gi_val;
      drop table if exists gi_g;
      drop table if exists gi_fail;
      drop table if exists gi_sent;

      create temp table gi_scope_po as
      select po from (${scopePoSql}) s(po);
      create index on gi_scope_po (po);

      create temp table gi_scope_sk as
      select distinct system_key sk
      from mapping_systemkey_po
      where po in (select po from gi_scope_po) and system_key is not null;
      create index on gi_scope_sk (sk);

      create temp table gi_price as
      select distinct on (t.po_number, t.line_subline)
        t.po_number po, t.line_subline li, t.net_price::numeric np
      from transaction_po t
      where t.po_number in (select po from gi_scope_po)
        and upper(trim(coalesce(t.currency, ''))) = 'IDR'
        and t.net_price ~ ${numRe}
      order by t.po_number, t.line_subline, t.created_at desc, t.id desc;
      create index on gi_price (po, li);
    `)
  })

  await step('lines', async () => {
    await client.query(`
      create temp table gi_acc as
      select distinct on (la.system_key)
        la.system_key sk,
        ${dt('coalesce(la.update_time, la.create_time)')} d
      from list_acceptance la
      where la.acceptance_category in ('PATP', 'BAUT')
        and ${acceptedSql}
        and la.system_key is not null and la.system_key <> ''
        and la.system_key in (select sk from gi_scope_sk)
      order by la.system_key, coalesce(la.update_time, la.create_time) desc nulls last;
      create index on gi_acc (sk);

      create temp table gi_vendor as
      select system_key sk, max(nullif(vendor_code, '')) v
      from mapping_systemkey_po
      where system_key in (select sk from gi_acc)
      group by system_key;
      create index on gi_vendor (sk);

      create temp table gi_sk as
      select distinct on (p.system_key) p.system_key, p.transaction_id
      from mapping_systemkey_po p
      where p.system_key in (select sk from gi_acc) and p.transaction_id is not null
      order by p.system_key, p.update_time desc nulls last, p.transaction_id desc;
      create index on gi_sk (system_key);

      create temp table gi_opex as
      select distinct tp.po_number po, tp.line_subline li
      from transaction_po tp
      where tp.po_number in (select po from gi_scope_po)
        and tp.po_type ilike 'ZOPX%';
      create index on gi_opex (po, li);

      create temp table gi_bulk as
      select distinct tp.po_number po, tp.line_subline::text li
      from transaction_po tp
      where tp.po_number in (select po from gi_scope_po)
        and tp.wbs_element like 'Bulk.%';
      create index on gi_bulk (po, li);

      create temp table gi_xfer as
      select i.po::text po, i.mps_id, bool_or(i.ack_status = 'SUCCESS') ack_ok
      from oracle_fusion_intinv_007_interface i
      where i.po::text in (select po from gi_scope_po)
      group by i.po::text, i.mps_id;
      create index on gi_xfer (po, mps_id);

      create temp table gi_line as
      select a.sk, p.status_id,
        ${isSvc('p')} as is_svc,
        (ox.po is not null) as is_opex,
        (
          ((xf.po is null) and bk.po is null)
          or coalesce(xf.ack_ok, false)
        ) as xfer_ok,
        (
          p.status_id = 8
          or (
            ${qtySql('p.quantity_gr')} is not null
            and ${qtySql('p.quanty_mapping')} is not null
            and ${qtySql('p.quantity_gr')} >= ${qtySql('p.quanty_mapping')}
          )
        ) as qty_ok
      from gi_acc a
      join gi_sk sk on sk.system_key = a.sk
      join mapping_systemkey_po p on p.system_key = a.sk and p.transaction_id = sk.transaction_id
      left join gi_opex ox on ox.po = p.po and ox.li = p.material_line_item
      left join gi_bulk bk on bk.po = p.po and bk.li = p.material_line_item::text
      left join gi_xfer xf on xf.po = p.po::text and xf.mps_id = p.mps_id::text
      where p.po in (select po from gi_scope_po)
        and not ${zeroQtySql}
        and (p.status_id is null or p.status_id not in (16, 17));
      create index on gi_line (sk);

      create temp table gi_gate as
      select sk,
        bool_or(not is_svc and not is_opex and status_id in (7, 8) and xfer_ok and qty_ok) as eligible,
        bool_or(not is_svc) as has_mat,
        bool_or(not is_svc and not is_opex and status_id in (7, 8)) as mps_ready,
        bool_or(not is_svc and not is_opex and status_id in (7, 8) and not xfer_ok) as wait_xfer,
        bool_or(not is_svc and not is_opex and status_id in (7, 8) and xfer_ok and not qty_ok) as qty_short
      from gi_line
      group by sk;
      create index on gi_gate (sk);

      create temp table gi_val as
      select a.sk,
        coalesce(sum(case when not ${isSvc('p')} and p.quanty_mapping ~ ${numRe}
          then p.quanty_mapping::numeric * pr.np end), 0) a
      from gi_acc a
      join gi_sk sk on sk.system_key = a.sk
      join mapping_systemkey_po p on p.system_key = a.sk and p.transaction_id = sk.transaction_id
      left join gi_price pr on pr.po = p.po and pr.li = p.material_line_item
      group by a.sk;
      create index on gi_val (sk);

      create temp table gi_sent as
      select distinct i.system_key sk
      from oracle_fusion_intinv_006_interface i
      where coalesce(i.export_status, '') <> 'GATE_FILTERED'
        and i.system_key in (select sk from gi_acc);
      create index on gi_sent (sk);

      create temp table gi_g as
      select i.system_key sk, count(*) lines,
        count(*) filter (where k.ack_status = 'ERROR') err,
        count(*) filter (where k.ack_status = 'SUCCESS') ok
      from oracle_fusion_intinv_006_interface i
      left join (
        select distinct on (a.interface_id_ref) a.interface_id_ref, a.ack_status
        from oracle_fusion_intinv_006_ack a
        where a.interface_id_ref in (
          select id from oracle_fusion_intinv_006_interface
          where coalesce(export_status, '') <> 'GATE_FILTERED'
            and system_key in (select sk from gi_acc)
        )
        order by a.interface_id_ref, a.processing_date desc nulls last, a.id desc
      ) k on k.interface_id_ref = i.id
      where coalesce(i.export_status, '') <> 'GATE_FILTERED'
        and i.system_key in (select sk from gi_acc)
      group by i.system_key;
      create index on gi_g (sk);

      create temp table gi_fail as
      select distinct coalesce(nullif(trim(i.system_key), ''), nullif(trim(i.mps_id), '')) sk
      from oracle_fusion_intinv_006_interface i
      where ${GATE_FAIL_SQL('i')}
        and coalesce(nullif(trim(i.system_key), ''), nullif(trim(i.mps_id), '')) in (select sk from gi_acc);
      create index on gi_fail (sk);

      -- Quantity belonging to the system key for each PO line.
      create temp table gi_map as
      select p.system_key sk, p.po, p.material_line_item li,
        max(case when p.quanty_mapping ~ ${numRe} then p.quanty_mapping::numeric end) qty,
        bool_or(${isSvc('p')}) svc
      from mapping_systemkey_po p
      join gi_sk sk on sk.system_key = p.system_key and sk.transaction_id = p.transaction_id
      where p.po in (select po from gi_scope_po)
      group by p.system_key, p.po, p.material_line_item;
      create index on gi_map (sk, po, li);

      create temp table gi_doc as
      select distinct la.system_key sk, la.acceptance_number an, la.acceptance_category cat
      from list_acceptance la
      join gi_acc a on a.sk = la.system_key
      where la.acceptance_category in ('PATP', 'BAUT', 'FATP');
      create index on gi_doc (an);

      create temp table gi_src_raw as
      select d.sk, d.cat, m.po_number po, nullif(trim(m.line_item), '') li,
        case when m.mapping_po_sk_quantity::text ~ ${numRe} then m.mapping_po_sk_quantity::numeric end acc_qty
      from gi_doc d
      join material_acceptance m on m.acceptance_number = d.an
      where coalesce(m.kategori, 'po') = 'po'
        and coalesce(m.deletion_indicator, '') in ('', 'N', 'n', '0')
        and m.po_number is not null
      union all
      select d.sk, d.cat, s.po_number, nullif(trim(s.line_item), ''),
        case when s.mapping_po_sk_quantity::text ~ ${numRe} then s.mapping_po_sk_quantity::numeric end
      from gi_doc d
      join service_powo_acceptance s on s.acceptance_number = d.an
      where coalesce(s.deletion_indicator, '') in ('', 'N', 'n', '0')
        and s.po_number is not null and btrim(s.po_number) <> '';
      create index on gi_src_raw (sk, po, li);

      -- PATP/BAUT material lines. FATP is used only when PATP/BAUT has no material line.
      create temp table gi_src_mat as
      select r.sk, r.po, r.li, r.acc_qty, r.cat, m.qty map_qty
      from gi_src_raw r
      join gi_map m on m.sk = r.sk and m.po = r.po and m.li = r.li
      where not m.svc;
      create index on gi_src_mat (sk);

      create temp table gi_src_patp as
      select distinct sk from gi_src_mat where cat in ('PATP', 'BAUT');
      create index on gi_src_patp (sk);

      create temp table gi_src as
      select distinct on (r.sk, r.po, r.li)
        r.sk, r.po, r.li,
        case
          when r.acc_qty is null then r.map_qty
          when r.map_qty is not null and r.acc_qty > r.map_qty then r.map_qty
          else r.acc_qty
        end qty
      from gi_src_mat r
      where r.cat in ('PATP', 'BAUT')
         or not exists (select 1 from gi_src_patp p where p.sk = r.sk)
      order by r.sk, r.po, r.li, case when r.cat in ('PATP', 'BAUT') then 0 else 1 end, (r.acc_qty is null);
      create index on gi_src (sk);

      create temp table gi_iface as
      select distinct on (i.system_key, i.po, i.material_line_item)
        i.id, i.system_key sk, i.po, nullif(trim(i.material_line_item), '') li,
        case
          when i.quantity_gi::text !~ ${numRe} then m.qty
          when m.qty is not null and i.quantity_gi::numeric > m.qty then m.qty
          when i.quantity_gi::text ~ ${numRe} then i.quantity_gi::numeric
        end qty,
        k.ack_status,
        k.error_message
      from oracle_fusion_intinv_006_interface i
      left join gi_map m on m.sk = i.system_key and m.po = i.po and m.li = i.material_line_item
      left join (
        select distinct on (a.interface_id_ref) a.interface_id_ref, a.ack_status, a.error_message
        from oracle_fusion_intinv_006_ack a
        where a.interface_id_ref in (
          select id from oracle_fusion_intinv_006_interface
          where coalesce(export_status, '') <> 'GATE_FILTERED'
            and system_key in (select sk from gi_acc)
        )
        order by a.interface_id_ref, a.processing_date desc nulls last, a.id desc
      ) k on k.interface_id_ref = i.id
      where coalesce(i.export_status, '') <> 'GATE_FILTERED'
        and coalesce(i.is_reversal, false) = false
        and i.system_key in (select sk from gi_acc)
      order by i.system_key, i.po, i.material_line_item, i.id desc;
      create index on gi_iface (sk);

      create temp table gi_line_val as
      select a.sk,
        coalesce(src.a, 0) src_a,
        coalesce(sent.sent_a, 0) sent_a,
        coalesce(sent.ok_a, 0) ok_a,
        coalesce(sent.other_a, 0) other_a
      from gi_acc a
      left join (
        select s.sk, sum(s.qty * pr.np) a
        from gi_src s
        left join gi_price pr on pr.po = s.po and pr.li = s.li
        group by s.sk
      ) src on src.sk = a.sk
      left join (
        select i.sk,
          sum(i.qty * pr.np) sent_a,
          sum(i.qty * pr.np) filter (where i.ack_status = 'SUCCESS') ok_a,
          sum(i.qty * pr.np) filter (where i.ack_status is distinct from 'SUCCESS') other_a
        from gi_iface i
        left join gi_price pr on pr.po = i.po and pr.li = i.li
        group by i.sk
      ) sent on sent.sk = a.sk;
      create index on gi_line_val (sk);
    `)
  })

  const { rows } = await client.query(`
    select v, s, d, p, count(*)::int n, coalesce(sum(a), 0)::bigint a,
      coalesce(sum(ao), 0)::bigint ao, coalesce(sum(au), 0)::bigint au
    from (
      select ven.v, a.d, sm.project_type::text p,
        case
          when st.s = 'ACK Success' then coalesce(lv.ok_a, 0)
          when st.s in ('Partial Success', 'Error', 'Waiting ACK') then coalesce(lv.sent_a, 0)
          else coalesce(lv.src_a, 0)
        end a,
        case when st.s = 'Partial Success' then coalesce(lv.ok_a, 0) end ao,
        case when st.s = 'Partial Success' then coalesce(lv.other_a, 0) end au,
        st.s
      from gi_acc a
      left join gi_gate gate on gate.sk = a.sk
      left join gi_sent gs on gs.sk = a.sk
      left join gi_g g on g.sk = a.sk
      left join gi_fail gf on gf.sk = a.sk
      left join gi_line_val lv on lv.sk = a.sk
      left join gi_vendor ven on ven.sk = a.sk
      left join sitelist_mt sm on sm.system_key = a.sk
      cross join lateral (
        select case
          when g.sk is not null then ${funnelStatus}
          when gf.sk is not null then 'Generate Failure'
          when coalesce(gate.eligible, false) or gs.sk is not null then 'Generating'
          when not coalesce(gate.has_mat, false) then 'Blocked: No material line'
          when not coalesce(gate.mps_ready, false) then 'Blocked: MPS not ready for GI'
          when coalesce(gate.wait_xfer, false) then 'Blocked: Waiting Site Transfer'
          when coalesce(gate.qty_short, false) then 'Blocked: GI quantity not enough'
          else 'Blocked: GI gate not open'
        end s
      ) st
    ) x group by 1, 2, 3, 4
  `)
  if (typeof onErrorRows === 'function') {
    const tErr = Date.now()
    const { rows: errRows } = await client.query(`
      with sk_st as (
        select a.sk, ven.v, a.d, sm.project_type::text p,
          case
            when g.sk is not null then ${funnelStatus}
            else null
          end ss
        from gi_acc a
        left join gi_g g on g.sk = a.sk
        left join gi_vendor ven on ven.sk = a.sk
        left join sitelist_mt sm on sm.system_key = a.sk
      ),
      sk_err as (
        select distinct ss.sk, ss.v, ss.ss, ss.d, ss.p,
          ${normalizeErrorSql('i.error_message')} as s
        from sk_st ss
        join gi_iface i on i.sk = ss.sk
        where ss.ss in ('Error', 'Partial Success')
          and i.ack_status = 'ERROR'
      )
      select v, ss, s, d, p, count(*)::int n
      from sk_err
      group by 1, 2, 3, 4, 5
    `)
    onErrorRows(errRows)
    log(`page2Gi/errors: ${Date.now() - tErr} ms, rows=${errRows.length}`)
  }
  log(`page2Gi/total: ${Date.now() - t0} ms, rows=${rows.length}`)
  return rows
}
