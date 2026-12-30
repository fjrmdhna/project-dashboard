/**
 * CAC calculation used by the shared PostgreSQL snapshot pipeline.
 * The SQL is unchanged from the pipeline. It can run on its own connection
 * so it overlaps the PATP calculation.
 */
import { GATE_FAIL_SQL, grServiceAckTableSql, sapOkTableSql } from './fusion-pmis.mjs'

export async function collectCacAll(client, { dt, numRe, page1Svc, wfLabel, funnelStatus }) {
    await client.query(`
      create temp table t_cac_in_ba as
      select distinct x.ba_number ba
      from acceptance_certificate_detail x
      where x.po_number in (select po from t_scope_po);
      create index on t_cac_in_ba (ba);
      analyze t_cac_in_ba;

      create temp table t_cac_scoped_ba as
      select b.ba
      from t_cac_in_ba b
      where not exists (
        select 1
        from acceptance_certificate_detail x
        where x.ba_number = b.ba
          and x.po_number is not null
          and not exists (select 1 from t_scope_po s where s.po = x.po_number)
      );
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
        where d.mapping_id is not null and ${page1Svc('m')}
        union all
        select * from (
          select distinct on (d.id) d.id, m.quanty_mapping, m.po, m.material_line_item
          from det d
          join mapping_systemkey_po m on m.po = d.po_number and m.material_line_item = d.line_item
            and m.system_key = d.sk and m.network_header is not distinct from d.network_header
          where d.mapping_id is null and ${page1Svc('m')}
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
    await client.query(grServiceAckTableSql('t_cac_gr_match', 't_cac_gr_ack'))
    await client.query(sapOkTableSql('t_scope_po', 't_cac_sap_ok'))
    await client.query(`
      create temp table t_cac_gr_fail as
      select distinct bs.sk
      from t_cac_ba_sk bs
      join oracle_fusion_intinv_005_interface i
        on i.acceptance_number = bs.ba or i.ba_reference = bs.ba or i.ba_number = bs.ba
      where ${GATE_FAIL_SQL('i', { serviceHold: true })}
        and coalesce(i.file_type, '') ilike 'service%';
      create index on t_cac_gr_fail (sk);

      create temp table t_cac_fa_fail as
      select distinct bs.sk
      from t_cac_ba_sk bs
      join oracle_fusion_intppm_002_interface i
        on i.receipt_number = bs.ba or i.receipt_number like bs.ba || '\\_%'
      where ${GATE_FAIL_SQL('i')};
      create index on t_cac_fa_fail (sk);

      create temp table t_cac_sap_done as
      select l.sk
      from (
        select distinct b.sk, p.po, p.material_line_item::text li
        from t_cac_b b
        join mapping_systemkey_po p on p.system_key = b.sk
        where ${page1Svc('p')}
      ) l
      left join t_cac_sap_ok s on s.po = l.po and s.li = l.li
      group by l.sk
      having bool_and(s.po is not null);
      create index on t_cac_sap_done (sk);
    `)
    const { rows } = await client.query(`
      with gr_ack as materialized (
        select interface_id_ref, ack_status from t_cac_gr_ack),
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
        select b.v, b.d, b.p, b.a,
          case
            when sd.sk is not null then 'GR selesai di SAP'
            when g.sk is not null then ${funnelStatus}
            when gf.sk is not null then 'Generate Failure'
            else ${funnelStatus}
          end s
        from t_cac_b b
        left join gr_agg g on g.sk = b.sk
        left join t_cac_gr_fail gf on gf.sk = b.sk
        left join t_cac_sap_done sd on sd.sk = b.sk) y group by 2,3,4,5
      union all select 'cacFa' k, v, s, d, p, count(*) n, sum(a)::bigint a from (
        select b.v, b.d, b.p, b.a,
          case
            when g.sk is not null then ${funnelStatus}
            when gf.sk is not null then 'Generate Failure'
            else ${funnelStatus}
          end s
        from t_cac_b b
        left join fa_agg g on g.sk = b.sk
        left join t_cac_fa_fail gf on gf.sk = b.sk) z group by 2,3,4,5
    `)
  return rows
}
