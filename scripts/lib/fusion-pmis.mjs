/**
 * PMIS Fusion ACK helpers for the sanitation snapshot.
 * Lookups are set-based: one temp table, then join. No per-row ACK or SAP check.
 */

const MOVE_QTY = (alias) => {
  const svc = `NULLIF(BTRIM(COALESCE(${alias}.service_number, '')), '') IS NOT NULL`
  const sub = `NULLIF(BTRIM(COALESCE(${alias}.posubserviceline, '')), '') IS NOT NULL AND BTRIM(COALESCE(${alias}.posubserviceline, '')) <> '0'`
  const cast = `CASE WHEN ${alias}.quantity_in_unit_of_entry ~ '^(-[0-9]+|[0-9]+)([.][0-9]+){0,1}$' THEN ${alias}.quantity_in_unit_of_entry::numeric ELSE NULL END`
  return `CASE WHEN ${svc} OR (${sub}) THEN ${cast} ELSE ${alias}.qty END`
}

const MOVE_LINE = (alias) =>
  `COALESCE(${alias}.line_subline_normalized, ltrim(REGEXP_REPLACE(${alias}.line_subline, '[.]0$', ''), '0'))`

/** Real generate failure. awaiting_* holds are not failures. */
export const GATE_FAIL_SQL = (alias, { serviceHold = false } = {}) => {
  const hold = serviceHold
    ? `AND NOT (
        COALESCE(${alias}.metadata->>'gateReason', '') LIKE 'awaiting!_%' ESCAPE '!'
        AND COALESCE(${alias}.file_type, '') ILIKE 'service%'
      )`
    : ''
  return `COALESCE(${alias}.export_status, '') = 'GATE_FILTERED' ${hold}`
}

export const ACK_FILE_SQL = (col) =>
  `regexp_replace(regexp_replace(${col}, '^ACK_', '', 'i'), '(_[0-9]{8}_[0-9]{6})_[0-9]{1,2}\\.csv$', '\\1.csv', 'i')`

/**
 * Latest GR Service ACK that PMIS still counts.
 * Drops AUTO-RESEND-STOPPED, duplicate "already exists" after SUCCESS,
 * and stale "no Parent_Transaction_ID" after an earlier SUCCESS with a receipt.
 */
export function grServiceAckTableSql(idTable, ackTable) {
  const raw = `${ackTable}_raw`
  const first = `${ackTable}_first`
  return `
    drop table if exists ${raw};
    drop table if exists ${first};
    drop table if exists ${ackTable};
    create temp table ${raw} as
    select a.id, a.interface_id_ref, a.ack_status, a.error_message, a.source_file,
      a.parent_transaction_id, a.processing_date
    from oracle_fusion_intinv_005_ack a
    where a.interface_id_ref in (select id from ${idTable});
    create index on ${raw} (interface_id_ref);

    create temp table ${first} as
    select interface_id_ref,
      min(id) filter (where ack_status = 'SUCCESS') as first_success_id,
      min(id) filter (
        where ack_status = 'SUCCESS'
          and nullif(btrim(parent_transaction_id), '') is not null
      ) as first_parent_id
    from ${raw}
    group by interface_id_ref;
    create index on ${first} (interface_id_ref);

    create temp table ${ackTable} as
    select distinct on (a.interface_id_ref)
      a.interface_id_ref, a.ack_status, a.error_message
    from ${raw} a
    left join ${first} f on f.interface_id_ref = a.interface_id_ref
    where a.source_file is distinct from 'AUTO-RESEND-STOPPED'
      and not (
        a.ack_status = 'ERROR'
        and coalesce(a.error_message, '') ilike '%already exists%'
        and f.first_success_id is not null
        and f.first_success_id < a.id
      )
      and not (
        a.ack_status = 'ERROR'
        and starts_with(coalesce(a.error_message, ''), 'no Parent_Transaction_ID')
        and f.first_parent_id is not null
        and f.first_parent_id < a.id
      )
    order by a.interface_id_ref, a.processing_date desc nulls last, a.id desc;
    create index on ${ackTable} (interface_id_ref);
  `
}

/** Same GR Service ACK rule as a CTE, for fallback SQL that cannot use temp tables. */
export function grServiceAckCteSql(idSelect, name) {
  return `
    ${name}_raw as materialized (
      select a.id, a.interface_id_ref, a.ack_status, a.error_message, a.source_file,
        a.parent_transaction_id, a.processing_date
      from oracle_fusion_intinv_005_ack a
      where a.interface_id_ref in (${idSelect})
    ),
    ${name}_first as materialized (
      select interface_id_ref,
        min(id) filter (where ack_status = 'SUCCESS') as first_success_id,
        min(id) filter (
          where ack_status = 'SUCCESS'
            and nullif(btrim(parent_transaction_id), '') is not null
        ) as first_parent_id
      from ${name}_raw
      group by interface_id_ref
    ),
    ${name} as materialized (
      select distinct on (a.interface_id_ref)
        a.interface_id_ref, a.ack_status, a.error_message
      from ${name}_raw a
      left join ${name}_first f on f.interface_id_ref = a.interface_id_ref
      where a.source_file is distinct from 'AUTO-RESEND-STOPPED'
        and not (
          a.ack_status = 'ERROR'
          and coalesce(a.error_message, '') ilike '%already exists%'
          and f.first_success_id is not null
          and f.first_success_id < a.id
        )
        and not (
          a.ack_status = 'ERROR'
          and starts_with(coalesce(a.error_message, ''), 'no Parent_Transaction_ID')
          and f.first_parent_id is not null
          and f.first_parent_id < a.id
        )
      order by a.interface_id_ref, a.processing_date desc nulls last, a.id desc
    )`
}

/** SAP Fusion PO lines whose net SAP GR already covers the PO quantity. */
export function sapOkTableSql(scopeTable, outTable) {
  const move = `${outTable}_mv`
  return `
    drop table if exists ${move};
    drop table if exists ${outTable};
    create temp table ${move} as
    select mm.po_number as po, ${MOVE_LINE('mm')} as li,
      sum(case when mm.movement_type = '101' then ${MOVE_QTY('mm')}
               when mm.movement_type = '102' then -${MOVE_QTY('mm')}
               else 0 end) as gr
    from material_movements mm
    where mm.po_number in (select po from ${scopeTable})
    group by 1, 2;
    create index on ${move} (po, li);

    create temp table ${outTable} as
    select tp.po_number as po, tp.line_subline as li
    from transaction_po tp
    join ${move} mv on mv.po = tp.po_number and mv.li = tp.line_subline
    where tp.po_number in (select po from ${scopeTable})
      and tp.sync_source = 'sap-fusion'
      and tp.fusion_line_subline is null
      and nullif(regexp_replace(coalesce(tp.quantity, ''), '[^0-9.-]', '', 'g'), '')::numeric > 0
      and mv.gr >= nullif(regexp_replace(coalesce(tp.quantity, ''), '[^0-9.-]', '', 'g'), '')::numeric;
    create index on ${outTable} (po, li);
  `
}
