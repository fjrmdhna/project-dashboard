/**
 * Site Transfer snapshot rows via temp tables (Filter A + B).
 * Faster than one giant CTE: progressive filters + indexes, same rules as
 * scripts/export-site-transfer-filter-ab.mjs + done/ACK rollup.
 *
 * @param {import('pg').PoolClient} client
 * @param {{
 *   migSkCte: string,
 *   scopePoSql: string,
 *   numRe: string,
 *   deadStatus: string,
 *   lineKey: string,
 *   moveQty: string,
 *   projectOf: (expr: string) => string,
 *   dt: (expr: string) => string,
 *   inPo: (col: string) => string,
 *   log?: (msg: string) => void,
 * }} opts
 * @returns {Promise<Array<{v:string|null,s:string,d:string,n:number,a:number}>>}
 */
import { normalizeErrorSql } from './error-normalize.mjs'
import { ACK_FILE_SQL, GATE_FAIL_SQL } from './fusion-pmis.mjs'
import { FUNNEL_STATUS_PARTIAL } from './page2-rules.mjs'

export async function collectSiteTransferRows(client, opts) {
  const {
    migSkCte,
    scopePoSql,
    numRe,
    deadStatus,
    lineKey,
    moveQty,
    projectOf,
    dt,
    inPo,
    log = () => {},
    onErrorRows,
  } = opts

  const t0 = Date.now()
  const step = async (name, fn) => {
    const t = Date.now()
    await fn()
    log(`siteTransfer/${name}: ${Date.now() - t} ms`)
  }

  await step('filterA', async () => {
    await client.query(`
      drop table if exists st_scope_po;
      drop table if exists st_moving;
      drop table if exists st_moving_mos;
      drop table if exists st_int007_raw;
      drop table if exists st_sent_elig;
      drop table if exists st_lines;
      drop table if exists st_waiting_sk;
      drop table if exists st_ready_sk;
      drop table if exists st_out;

      create temp table st_scope_po as
      select po from (${scopePoSql}) s(po);
      create index on st_scope_po (po);
      analyze st_scope_po;

      create temp table st_moving as
      with ${migSkCte}
      _mig_ok as (select 1)
      select distinct m.system_key sk, m.po, nullif(trim(m.mps_id),'') mps_id,
        trim(m.material_line_item) li, trim(m.destination_subtask) dest,
        trim(m.current_subtask) cur, nullif(trim(m.transaction_id),'') txn_id,
        nullif(m.vendor_code,'') vc,
        case when m.quanty_mapping ~ ${numRe} then m.quanty_mapping::numeric end qty
      from mapping_systemkey_po m
      join st_scope_po sp on sp.po = m.po
      where m.system_key is not null and m.system_key <> ''
        and nullif(trim(m.current_subtask),'') is not null
        and nullif(trim(m.destination_subtask),'') is not null
        and trim(m.current_subtask) <> trim(m.destination_subtask)
        and (m.status_id is null or m.status_id not in (16, 17))
        and not exists (select 1 from mig_sk x where x.sk = m.system_key);
      create index on st_moving (po, li);
      create index on st_moving (sk);

      create temp table st_moving_mos as
      with fusion_line as materialized (
        select distinct tp.po_number po, tp.line_subline li
        from transaction_po tp
        where tp.sync_source in ('fusion','sap-fusion')
          and tp.po_number in (select distinct po from st_moving)
      ),
      mos as materialized (
        select distinct sm.system_key sk
        from sitelist_mt sm
        where sm.system_key in (
            select distinct sk from st_moving
            where cur ilike 'Bulk.%' and dest not ilike 'Bulk.%'
          )
          and nullif(btrim(sm.content_column -> 0 ->> 'mos_af'), '') is not null
          and nullif(btrim(sm.content_column -> 0 ->> 'mos_af'), '-') is not null
      )
      select m.*
      from st_moving m
      join fusion_line fl on fl.po = m.po and fl.li = m.li
      left join mos on mos.sk = m.sk
      where not (m.cur ilike 'Bulk.%' and m.dest not ilike 'Bulk.%')
         or mos.sk is not null;
      create index on st_moving_mos (po);
      create index on st_moving_mos (mps_id);
      create index on st_moving_mos (sk);

      -- Load intinv_007 once for both filterA (sent_elig) and sent_load (st_sent007).
      create temp table st_int007_raw as
      select i.id, nullif(trim(i.mps_id),'') mps_id,
        nullif(trim(i.transaction_reference_oracle),'') xref,
        trim(i.po) po, trim(i.material_line_item) li,
        nullif(trim(i.transfer_inv_task_oracle),'') dest,
        i.quantity_gi q, i.created_at ct,
        nullif(trim(i.file_name), '') file_name,
        coalesce(i.export_status,'') export_status
      from oracle_fusion_intinv_007_interface i
      where i.record_status is null or i.record_status <> 'ERROR';
      create index on st_int007_raw (po);
      create index on st_int007_raw (mps_id);
      create index on st_int007_raw (xref);

      create temp table st_sent_elig as
      select mps_id, xref, po, li, dest, ct
      from st_int007_raw
      where po in (select distinct trim(po) from st_moving_mos);
      create index on st_sent_elig (mps_id, po, li);
      create index on st_sent_elig (xref, po, li);

      create temp table st_lines as
      with sent_mps as materialized (
        select distinct mps_id, po, li from st_sent_elig where mps_id is not null
      ),
      sent_ref as materialized (
        select distinct xref, po, li from st_sent_elig where xref is not null
      ),
      last_dest_mps as materialized (
        select distinct on (mps_id, po, li) mps_id, po, li, dest
        from st_sent_elig where mps_id is not null and dest is not null
        order by mps_id, po, li, ct desc nulls last
      ),
      last_dest_ref as materialized (
        select distinct on (xref, po, li) xref, po, li, dest
        from st_sent_elig where xref is not null and dest is not null
        order by xref, po, li, ct desc nulls last
      )
      select mm.sk, mm.po, mm.li, mm.mps_id, mm.vc, mm.qty, mm.dest, mm.cur, mm.txn_id,
        true as ok
      from st_moving_mos mm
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
      );

      create index on st_lines (sk);
      create index on st_lines (po, li);
      create index on st_lines (ok);

      -- Snapshot needy lines for Rp before Filter B mutates/deletes rows.
      create temp table st_needy_val as
      select sk, po, li, qty from st_lines;
      create index on st_needy_val (sk);

      create temp table st_waiting_sk as
      select sk, max(vc) as vc from st_lines group by sk;
      create index on st_waiting_sk (sk);
    `)
  })

  await step('filterB_cheap', async () => {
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
      create index on st_i007 (po, li);
      create index on st_i007 (po);
      analyze st_i007;

      create temp table st_po_src as
      select po_number as po,
        bool_or(sync_source = 'sap-fusion') as is_mig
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
      where receipt_number is not null
        and (
          btrim(receipt_number) in (select mps_id from st_lines where mps_id is not null)
          or split_part(btrim(receipt_number), '_', 1) in (select mps_id from st_lines where mps_id is not null)
        );

      create temp table st_ppm002_po as
      select distinct btrim(po_number) as po
      from oracle_fusion_intppm_002_interface
      where po_number is not null
        and btrim(po_number) in (select distinct trim(po) from st_lines);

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

      update st_lines l set ok = false
      where l.ok and (l.qty is null or l.qty <= 0);

      update st_lines l set ok = false
      where l.ok
        and not exists (select 1 from st_fusion_line f where f.po = l.po and f.li = l.li);

      update st_lines l set ok = false
      from st_i007 i
      where l.ok and i.po = l.po and i.li = l.li and i.mat is null;

      update st_lines l set ok = false
      where l.ok
        and not exists (select 1 from st_i007 i where i.po = l.po and i.li = l.li);

      delete from st_lines l
      using st_i007 i
      where i.po = l.po and i.li = l.li
        and (btrim(coalesce(i.mat,'')) like '4%' or btrim(coalesce(i.mat_type,'')) ilike 'y%');

      update st_lines l set ok = false
      where l.ok and l.mps_id is not null
        and exists (
          select 1 from st_exported e
          where e.mps_id = l.mps_id and e.po = trim(l.po) and e.li = l.li
        );

      update st_lines l set ok = false
      where l.ok and l.mps_id is not null
        and exists (
          select 1 from st_ppm002_id p
          where p.rn = l.mps_id or p.head = l.mps_id
        );

      update st_lines l set ok = false
      where l.ok and (l.mps_id is null or l.mps_id = '')
        and exists (select 1 from st_ppm002_po p where p.po = trim(l.po));

      update st_lines l set ok = false
      where l.ok
        and not exists (select 1 from st_po_src s where s.po = l.po and s.is_mig)
        and not exists (select 1 from st_ack005 a where a.po = trim(l.po) and a.li = l.li);
    `)
  })

  await step('filterB_qty', async () => {
    await client.query(`
      create temp table st_po_qty as
      select po_number as po, line_subline as li, max(
        case when quantity ~ ${numRe} then quantity::numeric else 0 end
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
        and (status_id is null or status_id not in (${deadStatus}))
      group by 1,2,3;

      create temp table st_sap as
      select mm.po_number as po, ${lineKey} as li,
        coalesce(sum(case when mm.movement_type = '101' then ${moveQty}
                          when mm.movement_type = '102' then -${moveQty} else 0 end), 0) as sap_gr
      from material_movements mm
      where mm.po_number in (select distinct po from st_lines where ok)
      group by 1,2;
      create index on st_fusion_gr_line (po, li);
      create index on st_fusion_gr_sk (sk, po, li);
      create index on st_sap (po, li);
      analyze st_lines;
      analyze st_po_qty;
      analyze st_fusion_gr_line;
      analyze st_fusion_gr_sk;
      analyze st_sap;

      update st_lines l set ok = false
      from st_po_qty pq
      left join st_fusion_gr_line fg on fg.po = pq.po and fg.li = pq.li
      left join st_sap sap on sap.po = pq.po and sap.li = pq.li
      where l.ok and pq.po = l.po and pq.li = l.li
        and pq.po_qty is not null
        and (coalesce(sap.sap_gr,0) + coalesce(fg.fusion_gr,0)) > pq.po_qty;

      update st_lines l set ok = false
      from st_fusion_gr_sk fg
      left join st_sap sap on sap.po = fg.po and sap.li = fg.li
      left join st_po_qty pq on pq.po = fg.po and pq.li = fg.li
      where l.ok and fg.sk = l.sk and fg.po = l.po and fg.li = l.li
        and coalesce(l.qty,0) > least(
          coalesce(nullif(pq.po_qty,0), coalesce(fg.fusion_gr,0) + coalesce(sap.sap_gr,0)),
          coalesce(fg.fusion_gr,0) + coalesce(sap.sap_gr,0)
        );

      update st_lines l set ok = false
      where l.ok
        and not exists (
          select 1 from st_fusion_gr_sk fg
          where fg.sk = l.sk and fg.po = l.po and fg.li = l.li and fg.fusion_gr > 0
        )
        and not exists (
          select 1 from st_sap sap where sap.po = l.po and sap.li = l.li and sap.sap_gr > 0
        )
        and coalesce(l.qty,0) > 0;
    `)
  })

  await step('filterB_gi', async () => {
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
          case when nullif(btrim(ma.mapping_po_sk_quantity), '') ~ ${numRe}
            then nullif(btrim(ma.mapping_po_sk_quantity), '')::numeric end,
          case when ma.quantity_netgear ~ ${numRe} then ma.quantity_netgear::numeric end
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

      update st_lines l set ok = false
      from st_gi g
      where l.ok and g.sk = l.sk and g.po = l.po and g.li = l.li
        and not (g.gi_avail > 0);
    `)
  })

  await step('filterB_resolve', async () => {
    await step('filterB_resolve/i016', async () => {
      await client.query(`
        create temp table st_i016_bulk as
        select distinct on (bulk_po_number, btrim(bulk_po_line_number))
          bulk_po_number as po, btrim(bulk_po_line_number) as li,
          project_number as project
        from oracle_fusion_intpur_016_interface
        where bulk_po_number in (select distinct po from st_lines where ok)
          and bulk_po_line_number not like '%,%'
          and task_number ~* '^Bulk\\.'
        order by bulk_po_number, btrim(bulk_po_line_number), id desc;
        create index on st_i016_bulk (po, li);
        analyze st_i016_bulk;
      `)
    })

    await step('filterB_resolve/ppm', async () => {
      await client.query(`
        create temp table st_need_wbs as
        select distinct dest as wbs from st_lines where ok and nullif(dest, '') is not null
        union
        select distinct cur from st_lines where ok and nullif(cur, '') is not null;
        create index on st_need_wbs (wbs);
        analyze st_need_wbs;

        -- Fast indexed exact match first.
        create temp table st_ppm as
        select distinct on (i.wbs_element) i.wbs_element as wbs, i.project_number as project, i.id
        from oracle_fusion_intppm_001_interface i
        join st_need_wbs n on n.wbs = i.wbs_element
        order by i.wbs_element, i.id desc;
        create index on st_ppm (wbs);
        analyze st_ppm;
      `)
      // Only run the unindexable btrim scan if some WBS had no exact match.
      const { rows: missingWbs } = await client.query(`
        select count(*)::int as c
        from st_need_wbs n
        where not exists (select 1 from st_ppm p where p.wbs = n.wbs)
      `)
      if (missingWbs[0]?.c > 0) {
        await client.query(`
          insert into st_ppm (wbs, project, id)
          select distinct on (btrim(i.wbs_element)) btrim(i.wbs_element), i.project_number, i.id
          from oracle_fusion_intppm_001_interface i
          where i.wbs_element is not null
            and i.wbs_element <> btrim(i.wbs_element)
            and btrim(i.wbs_element) in (
              select n.wbs from st_need_wbs n
              where not exists (select 1 from st_ppm p where p.wbs = n.wbs)
            )
          order by btrim(i.wbs_element), i.id desc;
          analyze st_ppm;
        `)
      }
    })

    await step('filterB_resolve/org', async () => {
      await client.query(`
        create temp table st_sk_org as
        select distinct m.system_key as sk, i.inventory_organization as org,
          ${projectOf('i.wbs_element')} as proj
        from mapping_systemkey_po m
        join oracle_fusion_intpur_007_interface i on i.po_number = m.po
        where m.system_key in (select distinct sk from st_lines where ok)
          and i.inventory_organization is not null;
        create index on st_sk_org (sk, proj);
        create index on st_sk_org (sk);
        analyze st_sk_org;

        create temp table st_dest_org as
        select x.sk, x.dest,
          coalesce(
            (select o.org from st_sk_org o
             where o.sk = x.sk and o.proj = ${projectOf('x.dest')}
             limit 1),
            (select min(o.org) from st_sk_org o
             where o.sk = x.sk
             having count(distinct o.org) = 1)
          ) as dest_org
        from (select distinct sk, dest from st_lines where ok) x;
        create index on st_dest_org (sk, dest);
        analyze st_dest_org;
        analyze st_lines;
      `)
    })

    await step('filterB_resolve/upd', async () => {
      await client.query(`
        update st_lines l set ok = false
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
        );
      `)
    })
  })

  await step('ready_val', async () => {
    await client.query(`
      create temp table st_ready_sk as
      select sk, max(vc) as vc
      from st_lines
      group by sk
      having bool_and(ok);
      create index on st_ready_sk (sk);

      create temp table st_wait_val as
      with po_price as (
        select distinct on (t.po_number, t.line_subline)
          t.po_number po, t.line_subline li, t.net_price::numeric np
        from transaction_po t
        where t.po_number in (select distinct po from st_needy_val)
          and upper(trim(coalesce(t.currency,''))) = 'IDR' and t.net_price ~ ${numRe}
        order by t.po_number, t.line_subline, t.created_at desc nulls last, t.id desc
      )
      select n.sk, coalesce(sum(n.qty * pp.np), 0) as a,
        to_char(current_date, 'YYYY-MM-DD') as d
      from st_needy_val n
      left join po_price pp on pp.po = n.po and pp.li = n.li
      group by n.sk;
      create index on st_wait_val (sk);
    `)
  })

  await step('sent_load', async () => {
    await client.query(`
      create temp table st_sent007 as
      select id, mps_id, xref, po, li, q, ct, file_name
      from st_int007_raw
      where export_status <> 'GATE_FILTERED';
      create index on st_sent007 (mps_id);
      create index on st_sent007 (id);

      create temp table st_moving_sk as
      select distinct m.system_key sk
      from mapping_systemkey_po m
      join st_scope_po sp on sp.po = m.po
      where m.system_key is not null and m.system_key <> ''
        and nullif(trim(m.current_subtask),'') is not null
        and nullif(trim(m.destination_subtask),'') is not null
        and trim(m.current_subtask) <> trim(m.destination_subtask);

      create temp table st_sent_sk as
      select distinct mp.system_key sk
      from st_sent007 i
      join mapping_systemkey_po mp on mp.mps_id = i.mps_id
      where mp.system_key is not null and mp.system_key <> ''
        and mp.po in (select po from st_scope_po)
      union
      select distinct xref from st_sent007
      where xref is not null and xref in (select sk from st_moving_sk);

      create temp table st_done_sk as
      select s.sk from st_sent_sk s
      where s.sk not in (select sk from st_waiting_sk);
      create index on st_done_sk (sk);
    `)
  })

  await step('done_ack', async () => {
    await client.query(`
      create temp table st_po_price_sent as
      select distinct on (t.po_number, t.line_subline)
        t.po_number po, t.line_subline li, t.net_price::numeric np
      from transaction_po t
      where t.po_number in (select distinct po from st_sent007)
        and upper(trim(coalesce(t.currency,''))) = 'IDR' and t.net_price ~ ${numRe}
      order by t.po_number, t.line_subline, t.created_at desc nulls last, t.id desc;

      create temp table st_line as
      select distinct on (mp.system_key, i.po, i.li)
        i.id, mp.system_key sk, i.po, i.li, i.q, i.ct, i.file_name
      from st_sent007 i
      join mapping_systemkey_po mp on mp.mps_id = i.mps_id
      where mp.system_key in (select sk from st_done_sk)
      order by mp.system_key, i.po, i.li, i.id desc;
      create index on st_line (id);

      create temp table st_ack_latest as
      select distinct on (a.interface_id_ref) a.interface_id_ref, a.ack_status, a.error_message
      from oracle_fusion_intinv_007_ack a
      where a.interface_id_ref in (select id from st_line)
      order by a.interface_id_ref, a.processing_date desc nulls last, a.id desc;
      create index on st_ack_latest (interface_id_ref);

      create temp table st_ack_cur as
      select distinct a.interface_id_ref
      from oracle_fusion_intinv_007_ack a
      join st_line l on l.id = a.interface_id_ref
      where l.file_name is not null
        and ${ACK_FILE_SQL('a.source_file')} = l.file_name;
      create index on st_ack_cur (interface_id_ref);

      create temp table st_ack as
      select l.id as interface_id_ref,
        case when l.file_name is not null and c.interface_id_ref is null then null else a.ack_status end as ack_status,
        case when l.file_name is not null and c.interface_id_ref is null then null else a.error_message end as error_message
      from st_line l
      left join st_ack_latest a on a.interface_id_ref = l.id
      left join st_ack_cur c on c.interface_id_ref = l.id;
      create index on st_ack (interface_id_ref);

      create temp table st_agg as
      select l.sk, count(*) lines,
        count(*) filter (where k.ack_status = 'SUCCESS') ok,
        count(*) filter (where k.ack_status = 'ERROR') err,
        sum(case when l.q::text ~ ${numRe} then l.q::numeric * pp.np end) a,
        sum(case when l.q::text ~ ${numRe} and k.ack_status = 'SUCCESS' then l.q::numeric * pp.np end) ok_a,
        sum(case when l.q::text ~ ${numRe} and k.ack_status is distinct from 'SUCCESS' then l.q::numeric * pp.np end) other_a,
        ${dt('max(l.ct)')} d
      from st_line l
      left join st_ack k on k.interface_id_ref = l.id
      left join st_po_price_sent pp on pp.po = l.po and pp.li = l.li
      group by l.sk;
      create index on st_agg (sk);

      create temp table st_vendor_sk as
      select p.system_key sk, max(nullif(p.vendor_code,'')) v
      from mapping_systemkey_po p
      where p.system_key in (select sk from st_done_sk)
        and p.po in (select po from st_scope_po)
      group by p.system_key;
    `)
  })

  await step('queue_partial', async () => {
    // Narrow waiting→mps first, then join st_sent007 (indexed), then latest ACK only for those ids.
    await client.query(`
      create temp table st_wait_mps as
      select distinct m.system_key sk, nullif(trim(m.mps_id),'') mps_id
      from mapping_systemkey_po m
      where m.system_key in (select sk from st_waiting_sk)
        and nullif(trim(m.mps_id),'') is not null;
      create index on st_wait_mps (mps_id);
      create index on st_wait_mps (sk);

      create temp table st_line_q as
      select distinct on (w.sk, s.po, s.li) s.id, w.sk, s.file_name
      from st_sent007 s
      join st_wait_mps w on w.mps_id = s.mps_id
      order by w.sk, s.po, s.li, s.id desc;
      create index on st_line_q (id);

      create temp table st_ack_q_latest as
      select distinct on (a.interface_id_ref) a.interface_id_ref, a.ack_status, a.error_message
      from oracle_fusion_intinv_007_ack a
      where a.interface_id_ref in (select id from st_line_q)
      order by a.interface_id_ref, a.processing_date desc nulls last, a.id desc;

      create temp table st_ack_q_cur as
      select distinct a.interface_id_ref
      from oracle_fusion_intinv_007_ack a
      join st_line_q l on l.id = a.interface_id_ref
      where l.file_name is not null
        and ${ACK_FILE_SQL('a.source_file')} = l.file_name;

      create temp table st_ack_q as
      select l.id as interface_id_ref,
        case when l.file_name is not null and c.interface_id_ref is null then null else a.ack_status end as ack_status,
        case when l.file_name is not null and c.interface_id_ref is null then null else a.error_message end as error_message
      from st_line_q l
      left join st_ack_q_latest a on a.interface_id_ref = l.id
      left join st_ack_q_cur c on c.interface_id_ref = l.id;

      create temp table st_has_success as
      select distinct l.sk
      from st_line_q l
      join st_ack_q k on k.interface_id_ref = l.id
      where k.ack_status = 'SUCCESS';
      create index on st_has_success (sk);

      -- Partial ACK on keys that still have waiting lines uses the INTINV-007 lines already sent.
      create temp table st_open_sent_val as
      select l.sk,
        coalesce(sum(case when s.q::text ~ ${numRe} then s.q::numeric * pp.np end), 0) a,
        coalesce(sum(case when s.q::text ~ ${numRe} and k.ack_status = 'SUCCESS' then s.q::numeric * pp.np end), 0) ok_a,
        coalesce(sum(case when s.q::text ~ ${numRe} and k.ack_status is distinct from 'SUCCESS' then s.q::numeric * pp.np end), 0) other_a
      from st_line_q l
      join st_sent007 s on s.id = l.id
      left join st_ack_q k on k.interface_id_ref = l.id
      left join st_po_price_sent pp on pp.po = s.po and pp.li = s.li
      group by l.sk;
      create index on st_open_sent_val (sk);

      create temp table st_fail as
      select distinct mp.system_key sk
      from st_int007_raw i
      join mapping_systemkey_po mp on mp.mps_id = i.mps_id
      where ${GATE_FAIL_SQL('i')}
        and mp.system_key is not null and mp.system_key <> ''
        and mp.po in (select po from st_scope_po)
        and (
          mp.system_key in (select sk from st_ready_sk)
          or mp.system_key in (select sk from st_waiting_sk)
        )
        and mp.system_key not in (select sk from st_done_sk);
      create index on st_fail (sk);
    `)
  })

  await step('out', async () => {
    await client.query(`
      create temp table st_out as
      select sk.sk, vs.v,
        ${FUNNEL_STATUS_PARTIAL} as s,
        coalesce(g.d, to_char(current_date, 'YYYY-MM-DD')) as d,
        case when ${FUNNEL_STATUS_PARTIAL} = 'ACK Success'
               then coalesce(g.ok_a, 0)
             else coalesce(g.a, 0) end::numeric as a,
        case when ${FUNNEL_STATUS_PARTIAL} = 'Partial Success'
             then coalesce(g.ok_a, 0) end::numeric as ao,
        case when ${FUNNEL_STATUS_PARTIAL} = 'Partial Success'
             then coalesce(g.other_a, 0) end::numeric as au,
        1 as n
      from st_done_sk sk
      left join st_agg g on g.sk = sk.sk
      left join st_vendor_sk vs on vs.sk = sk.sk
      union all
      select r.sk, r.vc,
        case when h.sk is not null then 'Partial Success'
             when gf.sk is not null then 'Generate Failure'
             else 'Generating' end,
        coalesce(wv.d, to_char(current_date, 'YYYY-MM-DD')),
        case when h.sk is not null then coalesce(os.a, 0) else coalesce(wv.a, 0) end::numeric,
        case when h.sk is not null then coalesce(os.ok_a, 0) end::numeric,
        case when h.sk is not null then coalesce(os.other_a, 0) end::numeric,
        1
      from st_ready_sk r
      left join st_has_success h on h.sk = r.sk
      left join st_fail gf on gf.sk = r.sk
      left join st_wait_val wv on wv.sk = r.sk
      left join st_open_sent_val os on os.sk = r.sk
      union all
      select w.sk, w.vc,
        case when h.sk is not null then 'Partial Success'
             when gf.sk is not null then 'Generate Failure'
             else 'Waiting Site Transfer Eligibility' end,
        coalesce(wv.d, to_char(current_date, 'YYYY-MM-DD')),
        case when h.sk is not null then coalesce(os.a, 0) else coalesce(wv.a, 0) end::numeric,
        case when h.sk is not null then coalesce(os.ok_a, 0) end::numeric,
        case when h.sk is not null then coalesce(os.other_a, 0) end::numeric,
        1
      from st_waiting_sk w
      left join st_has_success h on h.sk = w.sk
      left join st_fail gf on gf.sk = w.sk
      left join st_wait_val wv on wv.sk = w.sk
      left join st_open_sent_val os on os.sk = w.sk
      where w.sk not in (select sk from st_ready_sk);
    `)
  })

  const { rows } = await client.query(`
    select o.v, o.s, o.d, sm.project_type::text as p, count(*)::int as n, coalesce(sum(o.a), 0)::bigint as a,
      coalesce(sum(o.ao), 0)::bigint as ao,
      case when o.s = 'Partial Success'
        then coalesce(sum(o.a), 0)::bigint - coalesce(sum(o.ao), 0)::bigint
        else coalesce(sum(o.au), 0)::bigint end as au
    from st_out o
    left join sitelist_mt sm on sm.system_key = o.sk
    group by 1,2,3,4
  `)
  if (typeof onErrorRows === 'function') {
    const tErr = Date.now()
    const { rows: errRows } = await client.query(`
      with err_keys as (
        select o.sk, o.v, o.s as ss, o.d, sm.project_type::text as p
        from st_out o
        left join sitelist_mt sm on sm.system_key = o.sk
        where o.s in ('Error', 'Partial Success')
      ),
      sk_err as (
        select distinct ek.sk, ek.v, ek.ss, ek.d, ek.p,
          ${normalizeErrorSql('ln.error_message')} as s
        from err_keys ek
        join (
          select l.sk, a.error_message
          from st_line l
          join st_ack a on a.interface_id_ref = l.id
          where a.ack_status = 'ERROR'
          union
          select q.sk, aq.error_message
          from st_line_q q
          join st_ack_q aq on aq.interface_id_ref = q.id
          where aq.ack_status = 'ERROR'
        ) ln on ln.sk = ek.sk
      )
      select v, ss, s, d, p, count(*)::int as n
      from sk_err
      group by 1, 2, 3, 4, 5
    `)
    onErrorRows(errRows)
    log(`siteTransfer/errors: ${Date.now() - tErr} ms, rows=${errRows.length}`)
  }
  log(`siteTransfer/total: ${Date.now() - t0} ms, rows=${rows.length}`)
  return rows
}
