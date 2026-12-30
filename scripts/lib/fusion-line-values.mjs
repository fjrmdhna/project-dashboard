/**
 * Line-level Rp values for Page 2 GR Service and Fixed Asset.
 * Values follow the lines on the source document that belong to each system key.
 * Sent keys use the lines that were sent.
 */
import { grServiceAckTableSql, sapOkTableSql } from './fusion-pmis.mjs'

/**
 * @param {import('pg').PoolClient} client
 * @param {{
 *   numRe: string,
 *   isSvc: (alias: string) => string,
 *   universe: string,
 *   skTable: string,
 *   priceTable: string,
 *   scopeTable: string,
 *   patpTable: string,
 *   cacTable: string,
 *   cacDoneTable: string,
 *   grAll: string,
 *   faAll: string,
 * }} opts
 */
export async function prepareFusionLineValues(client, opts) {
  const {
    numRe, isSvc, universe, skTable, priceTable, scopeTable,
    patpTable, cacTable, cacDoneTable, grAll, faAll,
  } = opts

  await client.query(`
    drop table if exists fl_map;
    drop table if exists fl_patp_doc;
    drop table if exists fl_acc_lines;
    drop table if exists fl_svc_src;
    drop table if exists fl_fa_src;
    drop table if exists fl_gr_line;
    drop table if exists fl_fa_line;
    drop table if exists fl_cac_line;
    drop table if exists fl_gr_owned;
    drop table if exists fl_fa_owned;
    drop table if exists fl_val;
    drop table if exists fl_gr_ack;
    drop table if exists fl_gr_ack_raw;
    drop table if exists fl_gr_ack_first;
    drop table if exists fl_sap_ok;
    drop table if exists fl_sap_ok_mv;
    drop table if exists fl_gr_sap;

    create temp table fl_map as
    select p.system_key sk, p.po, p.material_line_item li,
      max(case when p.quanty_mapping ~ ${numRe} then p.quanty_mapping::numeric end) qty,
      bool_or(${isSvc('p')}) svc
    from mapping_systemkey_po p
    join ${skTable} sk on sk.system_key = p.system_key and sk.transaction_id = p.transaction_id
    join ${universe} u on u.sk = p.system_key
    group by p.system_key, p.po, p.material_line_item
    union all
    select p.system_key, p.po, p.material_line_item,
      max(case when p.quanty_mapping ~ ${numRe} then p.quanty_mapping::numeric end),
      bool_or(${isSvc('p')})
    from mapping_systemkey_po p
    join ${universe} u on u.sk = p.system_key
    where p.status_id in (1, 2) and p.po in (select po from ${scopeTable})
      and not exists (select 1 from ${skTable} sk where sk.system_key = p.system_key)
    group by p.system_key, p.po, p.material_line_item;
    create index on fl_map (sk, po, li);

    create temp table fl_patp_doc as
    select distinct on (la.system_key)
      la.system_key sk, la.acceptance_number an
    from list_acceptance la
    join ${patpTable} b on b.sk = la.system_key
    where la.acceptance_number like 'PATP-%'
      and la.status like 'Acceptance Fully Approved%'
    order by la.system_key, coalesce(la.update_time, la.create_time) desc nulls last, la.acceptance_number desc;
    create index on fl_patp_doc (sk);
    create index on fl_patp_doc (an);

    create temp table fl_acc_lines as
    select p.sk, s.po_number po, nullif(trim(s.line_item), '') li,
      case when s.mapping_po_sk_quantity::text ~ ${numRe} then s.mapping_po_sk_quantity::numeric end acc_qty
    from fl_patp_doc p
    join service_powo_acceptance s on s.acceptance_number = p.an
    where coalesce(s.deletion_indicator, '') in ('', 'N', 'n', '0')
      and s.po_number is not null and btrim(s.po_number) <> ''
    union all
    select p.sk, m.po_number, nullif(trim(m.line_item), ''),
      case when m.mapping_po_sk_quantity::text ~ ${numRe} then m.mapping_po_sk_quantity::numeric end
    from fl_patp_doc p
    join material_acceptance m on m.acceptance_number = p.an
    where coalesce(m.kategori, 'po') = 'po'
      and coalesce(m.deletion_indicator, '') in ('', 'N', 'n', '0')
      and m.po_number is not null;
    create index on fl_acc_lines (sk, po, li);

    create temp table fl_cac_line as
    select distinct on (d.system_key, d.ba_number, d.po_number, d.line_item)
      d.system_key sk, d.ba_number ba, d.po_number po, nullif(trim(d.line_item), '') li,
      d.po_service_qty, d.po_material_qty
    from acceptance_certificate_detail d
    join ${cacTable} c on c.sk = d.system_key
    join ${cacDoneTable} b on b.ba = d.ba_number
    where d.system_key is not null and d.system_key <> ''
      and d.po_number is not null
    order by d.system_key, d.ba_number, d.po_number, d.line_item, d.id desc;
    create index on fl_cac_line (ba, po, li);
    create index on fl_cac_line (sk, po, li);

    -- GR Service source: service lines on the PATP acceptance, otherwise service lines on the CAC.
    create temp table fl_svc_src as
    select distinct on (r.sk, r.po, r.li)
      r.sk, r.po, r.li,
      case
        when r.acc_qty is null then m.qty
        when m.qty is not null and r.acc_qty > m.qty then m.qty
        else r.acc_qty
      end qty
    from fl_acc_lines r
    join fl_map m on m.sk = r.sk and m.po = r.po and m.li = r.li
    where m.svc
    order by r.sk, r.po, r.li, (r.acc_qty is null);

    insert into fl_svc_src
    select distinct on (d.sk, d.po, d.li)
      d.sk, d.po, d.li,
      case
        when d.po_service_qty is null then m.qty
        when m.qty is not null and d.po_service_qty > m.qty then m.qty
        else d.po_service_qty
      end
    from fl_cac_line d
    join fl_map m on m.sk = d.sk and m.po = d.po and m.li = d.li
    where m.svc
      and (d.po_service_qty is null or d.po_service_qty <> 0)
      and not exists (select 1 from fl_patp_doc p where p.sk = d.sk)
    order by d.sk, d.po, d.li;
    create index on fl_svc_src (sk, po, li);

    -- Fixed Asset source: lines on the source acceptance of the system key.
    create temp table fl_fa_src as
    select distinct on (r.sk, r.po, r.li)
      r.sk, r.po, r.li,
      case
        when r.acc_qty is null then m.qty
        when m.qty is not null and r.acc_qty > m.qty then m.qty
        else r.acc_qty
      end qty
    from fl_acc_lines r
    join fl_map m on m.sk = r.sk and m.po = r.po and m.li = r.li
    order by r.sk, r.po, r.li, (r.acc_qty is null);

    insert into fl_fa_src
    select distinct on (d.sk, d.po, d.li)
      d.sk, d.po, d.li,
      case
        when coalesce(nullif(d.po_service_qty, 0), nullif(d.po_material_qty, 0)) is null then m.qty
        when m.qty is not null and coalesce(nullif(d.po_service_qty, 0), nullif(d.po_material_qty, 0)) > m.qty then m.qty
        else coalesce(nullif(d.po_service_qty, 0), nullif(d.po_material_qty, 0))
      end
    from fl_cac_line d
    join fl_map m on m.sk = d.sk and m.po = d.po and m.li = d.li
    where not exists (select 1 from fl_patp_doc p where p.sk = d.sk)
    order by d.sk, d.po, d.li;
    create index on fl_fa_src (sk, po, li);

    -- CAC shipments stay with the system key that owns the same CAC line.
    create temp table fl_gr_owned as
    select distinct f.id, f.sk
    from ${grAll} f
    join oracle_fusion_intinv_005_interface i on i.id = f.id
    where (
      i.acceptance_number like 'PATP-%'
      or i.ba_reference like 'PATP-%'
      or nullif(trim(i.system_key), '') = f.sk
    )
    and (
      i.acceptance_number like 'PATP-%'
      or i.ba_reference like 'PATP-%'
      or exists (
        select 1 from fl_cac_line d
        where d.sk = f.sk
          and d.ba = coalesce(nullif(trim(i.ba_number), ''), i.acceptance_number)
          and d.po = coalesce(nullif(trim(i.po_number_oracle), ''), nullif(trim(i.po_numbers), ''))
          and d.li = coalesce(nullif(trim(i.material_line_item_oracle), ''), nullif(trim(i.line_item), ''))
      )
      or not exists (
        select 1 from acceptance_certificate_detail d
        where d.ba_number = coalesce(nullif(trim(i.ba_number), ''), i.acceptance_number)
      )
    );
    create index on fl_gr_owned (id);
    create index on fl_gr_owned (sk);

    create temp table fl_fa_owned as
    select distinct f.id, f.sk
    from ${faAll} f
    join oracle_fusion_intppm_002_interface i on i.id = f.id
    where i.receipt_number like 'PATP-%'
      or i.receipt_number like 'FATP-%'
      or exists (
        select 1 from fl_cac_line d
        where d.sk = f.sk
          and d.po = i.po_number
          and d.li = nullif(trim(i.material_line_item), '')
          and (
            d.ba = regexp_replace(regexp_replace(i.receipt_number, '_[0-9]+$', ''), '_v[0-9]+[.][0-9]+$', '')
            or i.receipt_number like 'MPS%'
          )
      )
      or (
        i.receipt_number like 'MPS%'
        and exists (
          select 1 from fl_map m
          where m.sk = f.sk and m.po = i.po_number and m.li = nullif(trim(i.material_line_item), '')
        )
      );
    create index on fl_fa_owned (id);
    create index on fl_fa_owned (sk);
  `)
  await client.query(grServiceAckTableSql('fl_gr_owned', 'fl_gr_ack'))
  await client.query(sapOkTableSql(scopeTable, 'fl_sap_ok'))
  await client.query(`
    create temp table fl_gr_sap as
    select distinct f.id
    from fl_gr_owned f
    join oracle_fusion_intinv_005_interface i on i.id = f.id
    join fl_sap_ok s
      on s.li = i.line_item::text
     and s.po = any(string_to_array(trim(coalesce(i.po_numbers, '')), ','));
    create index on fl_gr_sap (id);

    create temp table fl_gr_line as
    select distinct on (
        f.sk,
        coalesce(nullif(trim(i.po_number_oracle), ''), nullif(trim(i.po_numbers), '')),
        ltrim(coalesce(nullif(trim(i.material_line_item_oracle), ''), nullif(trim(i.line_item), '')), '0')
      )
      f.id, f.sk,
      coalesce(nullif(trim(i.po_number_oracle), ''), nullif(trim(i.po_numbers), '')) po,
      coalesce(nullif(trim(i.material_line_item_oracle), ''), nullif(trim(i.line_item), '')) li,
      case
        when coalesce(i.qty_real_oracle, i.gr_qty)::text !~ ${numRe} then m.qty
        when m.qty is not null and coalesce(i.qty_real_oracle, i.gr_qty)::numeric > m.qty then m.qty
        else coalesce(i.qty_real_oracle, i.gr_qty)::numeric
      end qty,
      k.ack_status
    from fl_gr_owned f
    join oracle_fusion_intinv_005_interface i on i.id = f.id
    left join fl_map m
      on m.sk = f.sk
     and m.po = coalesce(nullif(trim(i.po_number_oracle), ''), nullif(trim(i.po_numbers), ''))
     and m.li = coalesce(nullif(trim(i.material_line_item_oracle), ''), nullif(trim(i.line_item), ''))
    left join fl_gr_ack k on k.interface_id_ref = f.id
    where not exists (select 1 from fl_gr_sap sap where sap.id = f.id)
    order by f.sk,
      coalesce(nullif(trim(i.po_number_oracle), ''), nullif(trim(i.po_numbers), '')),
      ltrim(coalesce(nullif(trim(i.material_line_item_oracle), ''), nullif(trim(i.line_item), '')), '0'),
      f.id desc;
    create index on fl_gr_line (sk);

    -- One PO line is counted once even when the receipt has several serial numbers.
    create temp table fl_fa_line as
    select f.sk, i.po_number po, nullif(trim(i.material_line_item), '') li,
      bool_and(k.ack_status = 'SUCCESS') success,
      max(m.qty) qty
    from fl_fa_owned f
    join oracle_fusion_intppm_002_interface i on i.id = f.id
    left join fl_map m
      on m.sk = f.sk and m.po = i.po_number and m.li = nullif(trim(i.material_line_item), '')
    left join (
      select distinct on (a.interface_id_ref) a.interface_id_ref, a.ack_status
      from oracle_fusion_intppm_002_ack a
      where a.interface_id_ref in (select id from fl_fa_owned)
      order by a.interface_id_ref, a.processing_date desc nulls last, a.id desc
    ) k on k.interface_id_ref = f.id
    group by f.sk, i.po_number, nullif(trim(i.material_line_item), '');
    create index on fl_fa_line (sk);

    create temp table fl_val as
    select u.sk,
      coalesce(ss.a, 0) svc_src_a,
      coalesce(gs.sent_a, 0) svc_sent_a,
      coalesce(gs.ok_a, 0) svc_ok_a,
      coalesce(gs.other_a, 0) svc_other_a,
      coalesce(fs.a, 0) fa_src_a,
      coalesce(fl.sent_a, 0) fa_sent_a,
      coalesce(fl.ok_a, 0) fa_ok_a,
      coalesce(fl.other_a, 0) fa_other_a
    from ${universe} u
    left join (
      select s.sk, sum(s.qty * pr.np) a
      from fl_svc_src s
      left join ${priceTable} pr on pr.po = s.po and pr.li = s.li
      group by s.sk
    ) ss on ss.sk = u.sk
    left join (
      select s.sk,
        sum(s.qty * pr.np) sent_a,
        sum(s.qty * pr.np) filter (where s.ack_status = 'SUCCESS') ok_a,
        sum(s.qty * pr.np) filter (where s.ack_status is distinct from 'SUCCESS') other_a
      from fl_gr_line s
      left join ${priceTable} pr on pr.po = s.po and pr.li = s.li
      group by s.sk
    ) gs on gs.sk = u.sk
    left join (
      select s.sk, sum(s.qty * pr.np) a
      from fl_fa_src s
      left join ${priceTable} pr on pr.po = s.po and pr.li = s.li
      group by s.sk
    ) fs on fs.sk = u.sk
    left join (
      select s.sk,
        sum(s.qty * pr.np) sent_a,
        sum(s.qty * pr.np) filter (where s.success) ok_a,
        sum(s.qty * pr.np) filter (where not coalesce(s.success, false)) other_a
      from fl_fa_line s
      left join ${priceTable} pr on pr.po = s.po and pr.li = s.li
      group by s.sk
    ) fl on fl.sk = u.sk;
    create index on fl_val (sk);
  `)
}
