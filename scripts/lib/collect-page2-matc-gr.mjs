/**
 * Page 2 GR Material via temp tables.
 * Same rules as the standalone page2MatcGr query: MATC/BABT fully approved,
 * GREEN gate, and INTINV-005 material ACK. Price comes from one IDR lookup table.
 *
 * @param {import('pg').PoolClient} client
 * @param {{
 *   scopePoSql: string,
 *   numRe: string,
 *   isSvc: (alias: string) => string,
 *   greenSvc: (alias: string) => string,
 *   zeroQtySql: string,
 *   dt: (expr: string) => string,
 *   log?: (msg: string) => void,
 * }} opts
 */
import { createScopedOkx } from './collect-okx.mjs'
import { normalizeErrorSql } from './error-normalize.mjs'
import { FUNNEL_STATUS_PARTIAL } from './page2-rules.mjs'
import { GATE_FAIL_SQL } from './fusion-pmis.mjs'

export async function collectPage2MatcGrRows(client, opts) {
  const { scopePoSql, numRe, isSvc, greenSvc, zeroQtySql, dt, log = () => {}, onErrorRows } = opts
  const t0 = Date.now()
  const step = async (name, fn) => {
    const t = Date.now()
    await fn()
    log(`page2MatcGr/${name}: ${Date.now() - t} ms`)
  }

  await step('prep', async () => {
    await client.query(`
      drop table if exists gr_scope_po;
      drop table if exists gr_price;
      drop table if exists gr_ba;
      drop table if exists gr_wf;
      drop table if exists gr_fa;
      drop table if exists gr_sk;
      drop table if exists gr_green;
      drop table if exists gr_fa_ba;
      drop table if exists gr_lines;
      drop table if exists gr_ack;
      drop table if exists gr_g;
      drop table if exists gr_vendor;
      drop table if exists gr_map;
      drop table if exists gr_ba_line;
      drop table if exists gr_sent_line;
      drop table if exists gr_line_val;
      drop table if exists gr_fail;

      create temp table gr_scope_po as
      select po from (${scopePoSql}) s(po);
      create index on gr_scope_po (po);
      analyze gr_scope_po;

      create temp table gr_price as
      select distinct on (t.po_number, t.line_subline)
        t.po_number po, t.line_subline li, t.net_price::numeric np
      from transaction_po t
      join gr_scope_po sp on sp.po = t.po_number
      where upper(trim(coalesce(t.currency, ''))) = 'IDR'
        and t.net_price ~ ${numRe}
      order by t.po_number, t.line_subline, t.created_at desc, t.id desc;
      create index on gr_price (po, li);
    `)
  })

  await step('scopeBa', async () => {
    await client.query(`
      create temp table gr_ba_in as
      select distinct d.ba_number ba
      from material_certificate_details d
      join gr_scope_po sp on sp.po = d.po_number;
      create index on gr_ba_in (ba);

      create temp table gr_scope_ba as
      select i.ba
      from gr_ba_in i
      where not exists (
        select 1
        from material_certificate_details d
        where d.ba_number = i.ba
          and d.po_number is not null
          and not exists (select 1 from gr_scope_po sp where sp.po = d.po_number)
      );
      create index on gr_scope_ba (ba);
    `)
  })

  await step('matc', async () => {
    await client.query(`
      create temp table gr_ba as
      select mc.ba_number ba, dd.system_key sk,
        max(coalesce(mc.updated_date, mc.created_date)) ts
      from material_certificates mc
      join material_certificate_details dd on dd.ba_number = mc.ba_number
      join gr_scope_ba sb on sb.ba = mc.ba_number
      where dd.system_key is not null and dd.system_key <> ''
      group by mc.ba_number, dd.system_key;
      create index on gr_ba (ba);
      create index on gr_ba (sk);

      create temp table gr_wf as
      select distinct on (w.entity_id) w.entity_id ba, w.status wf
      from workflow_instances w
      where w.entity_type = 'material_certificates'
        and w.entity_id in (select ba from gr_ba)
      order by w.entity_id, w.version desc, w.id desc;
      create index on gr_wf (ba);
    `)
  })

  await step('val', async () => {
    await createScopedOkx(client, { scopeTable: 'gr_scope_po', prefix: 'gr' })
    await client.query('analyze gr_ba')
    await client.query(`
      create temp table gr_val_sk as
      select distinct on (p.system_key) p.system_key, p.transaction_id
      from gr_ba b
      join mapping_systemkey_po p on p.system_key = b.sk
      join gr_okx okx on okx.transaction_id = p.transaction_id
      where p.transaction_id is not null
      order by p.system_key, p.update_time desc nulls last, p.transaction_id desc;
      create index on gr_val_sk (system_key);
      analyze gr_val_sk;

      create temp table gr_sk as
      select distinct on (p.system_key) p.system_key, p.transaction_id
      from gr_ba b
      join mapping_systemkey_po p on p.system_key = b.sk
      where p.transaction_id is not null
      order by p.system_key, p.update_time desc nulls last, p.transaction_id desc;
      create index on gr_sk (system_key);
      analyze gr_sk;

      create temp table gr_fa as
      select z.sk, z.d, coalesce(v.a, 0) a
      from (
        select b.sk, ${dt('max(b.ts)')} d,
          case when bool_or(w.wf = 'completed') then 'completed'
               when bool_or(w.wf = 'in_progress') then 'in_progress'
               when bool_or(w.wf = 'rejected') then 'rejected'
               else null end wf
        from gr_ba b
        left join gr_wf w on w.ba = b.ba
        group by b.sk
      ) z
      join (
        select sk.system_key,
          sum(case when not ${isSvc('p')} and p.quanty_mapping ~ ${numRe}
            then p.quanty_mapping::numeric * pr.np end) a
        from gr_val_sk sk
        join mapping_systemkey_po p
          on p.system_key = sk.system_key and p.transaction_id = sk.transaction_id
        left join gr_price pr on pr.po = p.po and pr.li = p.material_line_item
        group by sk.system_key
        having count(*) filter (where not ${isSvc('p')}) > 0
      ) v on v.system_key = z.sk
      where z.wf = 'completed';
      create index on gr_fa (sk);
    `)
  })

  await step('gate', async () => {
    await client.query(`
      create temp table gr_green as
      select f.sk,
        count(*) filter (where not ${greenSvc('p')} and not ${zeroQtySql}) mat_lines,
        bool_and(coalesce(p.task_green_status, '') = 'Fully Approved')
          filter (where not ${greenSvc('p')} and not ${zeroQtySql}) green_ok
      from gr_fa f
      join gr_sk sk on sk.system_key = f.sk
      join mapping_systemkey_po p
        on p.system_key = f.sk and p.transaction_id = sk.transaction_id
      group by f.sk;
      create index on gr_green (sk);

      create temp table gr_fa_ba as
      select distinct b.ba, b.sk
      from gr_ba b
      join gr_wf w on w.ba = b.ba and w.wf = 'completed'
      where b.sk in (select sk from gr_fa);
      create index on gr_fa_ba (ba);

      -- Mapping quantity of the system key, used to keep the quantity to that key's share.
      create temp table gr_map as
      select p.system_key sk, p.po, ltrim(p.material_line_item::text, '0') li,
        max(case when p.quanty_mapping ~ ${numRe} then p.quanty_mapping::numeric end) qty
      from mapping_systemkey_po p
      join gr_val_sk sk on sk.system_key = p.system_key and sk.transaction_id = p.transaction_id
      where p.system_key in (select sk from gr_fa)
      group by p.system_key, p.po, ltrim(p.material_line_item::text, '0');
      create index on gr_map (sk, po, li);

      -- BA Material Certificate lines owned by each system key. Rejected lines stay out.
      create temp table gr_ba_line as
      select distinct on (d.system_key, d.ba_number, d.po_number, ltrim(d.line_item::text, '0'))
        d.system_key sk, d.ba_number ba, d.po_number po, ltrim(d.line_item::text, '0') li,
        case
          when d.purpose_gr_qty::text !~ ${numRe} then m.qty
          when m.qty is not null and d.purpose_gr_qty::numeric > m.qty then m.qty
          else d.purpose_gr_qty::numeric
        end qty
      from material_certificate_details d
      join gr_fa_ba fb on fb.ba = d.ba_number and fb.sk = d.system_key
      left join gr_map m on m.sk = d.system_key and m.po = d.po_number
        and m.li = ltrim(d.line_item::text, '0')
      where d.gr_rejected_at is null
        and d.po_number is not null
      order by d.system_key, d.ba_number, d.po_number, ltrim(d.line_item::text, '0'), d.id desc;
      create index on gr_ba_line (ba, po, li);
      create index on gr_ba_line (sk);

      -- Interface lines are attached to the system key that owns the same BA, PO, and line item.
      create temp table gr_lines as
      select distinct bl.sk, i.id, i.export_status, bl.ba, bl.po, bl.li, bl.qty,
        case when coalesce(i.qty_real_oracle, i.gr_qty)::text ~ ${numRe}
          then coalesce(i.qty_real_oracle, i.gr_qty)::numeric end sent_qty
      from oracle_fusion_intinv_005_interface i
      join gr_ba_line bl
        on bl.ba = i.ba_number
       and bl.po = coalesce(nullif(trim(i.po_number_oracle), ''), nullif(trim(i.po_numbers), ''))
       and bl.li = ltrim(coalesce(nullif(trim(i.material_line_item_oracle), ''), nullif(trim(i.line_item::text), '')), '0')
      where coalesce(i.file_type, '') not ilike 'service%'
        and coalesce(i.file_type, '') not ilike '%reversal%'
        and coalesce(i.export_status, '') <> 'GATE_FILTERED';
      create index on gr_lines (id);
      create index on gr_lines (sk, ba, po, li);

      create temp table gr_ack as
      select distinct on (a.interface_id_ref) a.interface_id_ref, a.ack_status, a.error_message
      from oracle_fusion_intinv_005_ack a
      where a.interface_id_ref in (select id from gr_lines)
      order by a.interface_id_ref, a.processing_date desc nulls last, a.id desc;
      create index on gr_ack (interface_id_ref);

      -- One sent row per BA line: the latest interface row for that line.
      create temp table gr_sent_line as
      select distinct on (l.sk, l.ba, l.po, l.li)
        l.sk, l.ba, l.po, l.li, l.id, l.export_status,
        l.qty,
        k.ack_status,
        k.error_message
      from gr_lines l
      left join gr_ack k on k.interface_id_ref = l.id
      order by l.sk, l.ba, l.po, l.li, l.id desc;
      create index on gr_sent_line (sk);

      create temp table gr_g as
      select l.sk, count(*) lines,
        count(*) filter (where l.export_status = 'EXPORTED' or l.ack_status is not null) sent,
        count(*) filter (where l.ack_status = 'SUCCESS') ok,
        count(*) filter (where l.ack_status = 'ERROR') err
      from gr_sent_line l
      group by l.sk;
      create index on gr_g (sk);

      create temp table gr_fail as
      select distinct fb.sk
      from oracle_fusion_intinv_005_interface i
      join gr_fa_ba fb on fb.ba = i.ba_number
      where ${GATE_FAIL_SQL('i')}
        and coalesce(i.file_type, '') not ilike 'service%'
        and coalesce(i.file_type, '') not ilike '%reversal%';
      create index on gr_fail (sk);

      create temp table gr_line_val as
      select f.sk,
        coalesce(ba.a, 0) ba_a,
        coalesce(ba.unsent_a, 0) ba_unsent_a,
        coalesce(sl.sent_a, 0) sent_a,
        coalesce(sl.ok_a, 0) ok_a,
        coalesce(sl.not_ok_a, 0) not_ok_a
      from gr_fa f
      left join (
        select b.sk,
          sum(b.qty * pr.np) a,
          sum(b.qty * pr.np) filter (where s.sk is null) unsent_a
        from gr_ba_line b
        left join gr_price pr on pr.po = b.po and pr.li = b.li
        left join gr_sent_line s on s.sk = b.sk and s.ba = b.ba and s.po = b.po and s.li = b.li
        group by b.sk
      ) ba on ba.sk = f.sk
      left join (
        select s.sk,
          sum(s.qty * pr.np) sent_a,
          sum(s.qty * pr.np) filter (where s.ack_status = 'SUCCESS') ok_a,
          sum(s.qty * pr.np) filter (where s.ack_status is distinct from 'SUCCESS') not_ok_a
        from gr_sent_line s
        left join gr_price pr on pr.po = s.po and pr.li = s.li
        group by s.sk
      ) sl on sl.sk = f.sk;
      create index on gr_line_val (sk);

      create temp table gr_vendor as
      select p.system_key sk, max(nullif(p.vendor_code, '')) v
      from mapping_systemkey_po p
      where p.system_key in (select sk from gr_fa)
      group by p.system_key;
      create index on gr_vendor (sk);
    `)
  })

  const { rows } = await client.query(`
    select v, s, d, p, count(*)::int n, coalesce(sum(a), 0)::bigint a,
      coalesce(sum(ao), 0)::bigint ao, coalesce(sum(au), 0)::bigint au
    from (
      select ven.v, f.d, sm.project_type::text p,
        case
          when st.s = 'ACK Success' then coalesce(lv.ok_a, 0)
          when st.s in ('Partial Success', 'Error', 'Waiting ACK') then coalesce(lv.sent_a, 0)
          when st.s = 'Generating' and g.sk is not null then coalesce(lv.ba_unsent_a, 0)
          else coalesce(lv.ba_a, 0)
        end a,
        case when st.s = 'Partial Success' then coalesce(lv.ok_a, 0) end ao,
        case when st.s = 'Partial Success' then coalesce(lv.not_ok_a, 0) end au,
        st.s
      from gr_fa f
      left join gr_green gr on gr.sk = f.sk
      left join gr_g g on g.sk = f.sk
      left join gr_fail gf on gf.sk = f.sk
      left join gr_line_val lv on lv.sk = f.sk
      left join gr_vendor ven on ven.sk = f.sk
      left join sitelist_mt sm on sm.system_key = f.sk
      cross join lateral (
        select case
          when g.sk is not null then ${FUNNEL_STATUS_PARTIAL}
          when gf.sk is not null then 'Generate Failure'
          when coalesce(gr.mat_lines, 0) = 0 then 'Blocked: No material line'
          when not coalesce(gr.green_ok, false) then 'Blocked: GREEN not Fully Approved'
          else 'Generating'
        end s
      ) st
    ) x group by 1, 2, 3, 4
  `)
  if (typeof onErrorRows === 'function') {
    const tErr = Date.now()
    const { rows: errRows } = await client.query(`
      with sk_st as (
        select f.sk, ven.v, f.d, sm.project_type::text p,
          case
            when g.sk is not null and (${FUNNEL_STATUS_PARTIAL}) in ('Error', 'Partial Success')
              then ${FUNNEL_STATUS_PARTIAL}
            else null
          end ss
        from gr_fa f
        left join gr_g g on g.sk = f.sk
        left join gr_vendor ven on ven.sk = f.sk
        left join sitelist_mt sm on sm.system_key = f.sk
      ),
      sk_err as (
        select distinct ss.sk, ss.v, ss.ss, ss.d, ss.p,
          ${normalizeErrorSql('s.error_message')} as s
        from sk_st ss
        join gr_sent_line s on s.sk = ss.sk
        where ss.ss is not null
          and s.ack_status = 'ERROR'
      )
      select v, ss, s, d, p, count(*)::int n
      from sk_err
      group by 1, 2, 3, 4, 5
    `)
    onErrorRows(errRows)
    log(`page2MatcGr/errors: ${Date.now() - tErr} ms, rows=${errRows.length}`)
  }
  log(`page2MatcGr/total: ${Date.now() - t0} ms, rows=${rows.length}`)
  return rows
}
