/**
 * Page 2 sanitation rules, aligned with PMIS send gates.
 * Count stays per system key. "of" is keys PMIS may send now.
 * Blocked keys stay visible and stay out of the of-total.
 */

export const ZERO_QTY_SQL = (col) =>
  `COALESCE(BTRIM(${col}::text), '') ~ '^0+([.,]0*){0,1}$'`

/** PMIS service line: material number 4x or material type Yx. */
export const SVC_SQL = (alias) =>
  `(BTRIM(COALESCE(${alias}.mat_no_svc_no::text, '')) LIKE '4%' OR BTRIM(COALESCE(${alias}.material_type::text, '')) ILIKE 'y%')`

/** MOS is only for material and supporting material. Software 12xx has no MOS. */
export const MOS_LINE_SQL = (alias) =>
  `NOT ${SVC_SQL(alias)} AND BTRIM(COALESCE(${alias}.mat_no_svc_no::text, '')) NOT LIKE '12%'`

/** GREEN covers material, supporting material, and software. Service has no GREEN. */
export const GREEN_LINE_SQL = (alias) => `NOT ${SVC_SQL(alias)}`

export const QTY_SQL = (col, numRe) =>
  `CASE WHEN ${col}::text ~ ${numRe} THEN ${col}::numeric END`

/** GI / punchlist family already counts as approved in INTINV-006. */
export const ACCEPTED_SQL = (alias) =>
  `(${alias}.status LIKE 'Acceptance Fully Approved%' OR ${alias}.status ILIKE 'Approved with Punchlist%')`

export const FUNNEL_STATUS_PARTIAL = `case
  when g.lines is null then 'Not Sent'
  when coalesce(g.ok, 0) = g.lines and coalesce(g.err, 0) = 0 then 'ACK Success'
  when coalesce(g.ok, 0) > 0 then 'Partial ACK'
  when coalesce(g.err, 0) > 0 then 'ACK Error'
  else 'Waiting ACK' end`

export const MOS_DONE_SQL = (col) =>
  `${col} IN ('Fully Approved', 'Approved by PMIS Acceptance', 'Acceptance Fully Approved')`

export const MOS_RANK_SQL = (col) => `case ${col}
  when 'Waiting Tagging' then 1
  when 'Need Supervisor Physical Approval' then 2
  when 'Need Manager Approval' then 3
  when 'Fully Approved' then 5
  when 'Approved by PMIS Acceptance' then 6
  when 'Acceptance Fully Approved' then 7
  when 'Cancelled' then 99
  else 0 end`

/** Bulk warehouse task. Only Bulk-to-site waits for MOS AF. */
export const IS_BULK_TASK_SQL = (col) => `BTRIM(COALESCE(${col}, '')) ILIKE 'Bulk.%'`
