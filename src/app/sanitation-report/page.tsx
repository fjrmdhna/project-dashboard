'use client'

import { Suspense, type ReactNode } from 'react'
import { PatpFusionMini } from '@/components/sanitation/GrPipeline'
import { ModuleCard, fmt, type ModuleCardTone } from '@/components/sanitation/ModuleCard'
import { SanitationShell } from '@/components/sanitation/SanitationShell'
import { StatusBreakdown, type StatusDrilldown } from '@/components/sanitation/StatusBreakdown'
import {
  aggregate,
  aggregateCombined,
  aggregateErrorDetails,
  formatIdr,
  modulesWithTransactions,
  sumCount,
} from '@/lib/sanitation-report/aggregate'
import { fusionErrorSourceStatuses, remapFusionStatuses } from '@/lib/sanitation-report/fusion-status'
import { MPS_CARD_HINT } from '@/lib/sanitation-report/hints'
import { CORE_MODULES, type ModuleKey } from '@/lib/sanitation-report/types'
import { useSanitationReport } from '@/lib/sanitation-report/useSanitationReport'

type CardDef = {
  key: ModuleKey
  title: string
  tone: ModuleCardTone
  unit?: string
  hint: string
}

/** Urutan tampilan = alur bisnis. Grid lg 12 kolom: baris 1 = 4 card, baris 2–3 = 3 card. */
const CARDS: CardDef[] = [
  { key: 'mps', title: 'MPS', tone: 'cyan', hint: MPS_CARD_HINT },
  { key: 'baseline', title: 'Baseline', tone: 'navy', hint: 'Counted per unique system key that already has an MPS transaction. A key counts if it appears on a Baseline module record or has any Master Tracker header containing "_bf" with a value. The owning Baseline is the newest non-rejected record; a rejected resubmit does not replace an earlier approved Baseline. Master Tracker-only keys use status "Has BF on Master tracker", which is a Master Tracker flag, not a Baseline module status. The "of" number is the total MPS system keys including Reserved/Ready.' },
  { key: 'caf', title: 'CAF', tone: 'orange', hint: 'Counted per caf_no, current CAF status.' },
  { key: 'crRelocation', title: 'Change Request', tone: 'red', hint: 'Counted per CR number (type Relocation), using the live CR status. Vendor via system key.' },
  { key: 'matc', title: 'MATC / BABT', tone: 'violet', hint: '1) Fusion / sap-fusion POs only (BAs with any out-of-scope PO are excluded). 2) System key must already have an MPS transaction. 3) At least one material line is required (service-only excluded). A service line is material number starting with 4, or material type starting with Y. 4) One system key = one status across all MATC/BABT BAs, priority Fully Approved > In Progress > Rejected. 5) The "of" number is all material-line MPS system keys including Reserved/Ready. 6) Rp beside the count = material lines on the BA Material Certificate that belong to the system key, on BAs with the status shown (purpose GR quantity x latest PO net price, IDR; the same PO line on several of those BAs counts once); Rp beside "of" = that full material MPS universe. 7) The small GR Material row uses the Page 2 send rules: Blocked keys stay out of of, and Partial Success stays out of the sent number.' },
  { key: 'siteTransfer', title: 'Site Transfer', tone: 'orange', hint: 'Oracle Fusion INTINV-007. Dropped and Cancelled keys are excluded. MOS AF is required only for Bulk-to-site. "of" = keys ready to send or already sent. Waiting Site Transfer Eligibility is Blocked and stays out of of. Big number and Rp use ACK Success + Waiting ACK + Error only. Partial Success stays out of the big number and its Rp.' },
  { key: 'patp', title: 'Acceptance - PATP', tone: 'violet', hint: 'Counted per unique system key that Master Scope Acceptance requires for PATP. Scope comes from Master Tracker, the same source PMIS uses when creating acceptance. If any PATP for the key was Fully Approved, status stays Fully Approved; otherwise the latest acceptance status is used. Approved with Punchlist is not Fully Approved. The "of" number is MPS system keys (including Reserved/Ready) that require PATP per Master Scope Acceptance. Rp beside the count = Current Realisation on the preferred PATP (Fully Approved when present, else latest; mapped quantity x latest PO net price, IDR, Fusion PO lines mapped to the system key only; WO-only has no value). Rp beside "of" = MPS/PO mapped value (all IDR lines) for every system key in that PATP-required universe. The small Fusion rows use the Page 2 send rules.' },
  { key: 'fatp', title: 'Acceptance - FATP', tone: 'cyan', hint: 'Counted per unique system key that Master Scope Acceptance requires for FATP, using its latest FATP acceptance (status of that acceptance). Scope comes from Master Tracker. The "of" number is MPS system keys (including Reserved/Ready) that require FATP per Master Scope Acceptance (project type + scope category).' },
  { key: 'endorsement', title: 'Endorsement', tone: 'teal', hint: 'Counted per unique system key, using the latest endorsement approval row. A pending revoke stays Fully Approved until IOH decides. Revoked is shown separately.' },
  { key: 'cac', title: 'CAC Acceptance / BAUT', tone: 'teal', hint: 'Counted per unique system key. Status uses workflow priority across all CAC/BAUT BAs for that key (Fully Approved > In Progress > Rejected > No Workflow). The "of" number is the total MPS system keys including Reserved/Ready. Rp beside the count = Realisation of ATP Appendix 2 service lines only on the preferred BA; a service line is material number starting with 4, or material type starting with Y. Rp beside "of" = service-line PO value for the full MPS universe (including Reserved/Ready). The small Fusion rows use the Page 2 send rules.' },
]

const ST_WAITING_ELIGIBILITY = 'Waiting Site Transfer Eligibility'
const ST_BLOCKED = 'Blocked: Waiting Site Transfer Eligibility'
/** Incomplete = still open work; excluded from Site Transfer big number X. */
const ST_INCOMPLETE = new Set([
  'Not Sent',
  'Generating',
  'Generate Failure',
  ST_WAITING_ELIGIBILITY,
  ST_BLOCKED,
  'Partial ACK',
  'Partial Success',
])
const isBlockedStatus = (label: string) => label.startsWith('Blocked') || label === ST_WAITING_ELIGIBILITY
const GRID = 'grid min-h-0 flex-1 grid-cols-1 gap-2 md:grid-cols-2 lg:grid-cols-12 lg:grid-rows-3'
/** Baris 1 (index 0–3): span 3 → 4 card. Baris 2–3: span 4 → 3 card. String utuh untuk Tailwind JIT. */
const cardSpan = (index: number) => (index < 4 ? 'lg:col-span-3' : 'lg:col-span-4')

function Skeleton() {
  return (
    <div className={GRID} aria-busy="true" aria-label="Loading">
      {CARDS.map((c, i) => (
        <div key={c.key} className={`h-40 animate-pulse rounded-xl border border-slate-200 bg-white ${cardSpan(i)}`} />
      ))}
    </div>
  )
}

function Report() {
  const {
    data,
    isLoading,
    snap,
    vendorSet,
    options,
    selected,
    setSelected,
    selectedYears,
    yearOptions,
    setSelectedYears,
    selectedProjectTypes,
    projectTypeOptions,
    setSelectedProjectTypes,
    extraFilters,
    selection,
    setSelection,
    range,
    rangeLabel,
    periodText,
    scope,
    today,
    refreshing,
    refreshMsg,
    refresh,
  } = useSanitationReport()

  const cafWaiting = snap ? sumCount(snap.modules.cafAction, vendorSet, range, extraFilters) : 0
  const active = snap ? modulesWithTransactions(snap, vendorSet, range, extraFilters) : 0
  const title = `${scope} Transactions on PMIS ${periodText}`

  return (
    <SanitationShell
      title={title}
      titleTooltip={title}
      options={options}
      selected={selected}
      onVendorsChange={setSelected}
      yearOptions={yearOptions}
      selectedYears={selectedYears}
      onYearsChange={setSelectedYears}
      projectTypeOptions={projectTypeOptions}
      selectedProjectTypes={selectedProjectTypes}
      onProjectTypesChange={setSelectedProjectTypes}
      selection={selection}
      rangeLabel={rangeLabel}
      minDate={snap?.since ?? ''}
      maxDate={today}
      onDateChange={setSelection}
      stale={data?.stale}
      ageMinutes={data?.ageMinutes}
      updatedAt={snap?.generatedAt}
      refreshMsg={refreshMsg}
      refreshing={refreshing}
      onRefresh={refresh}
    >
      {isLoading && <Skeleton />}

      {!isLoading && !snap && (
        <div role="alert" className="rounded-lg border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900">
          Snapshot belum tersedia{data?.error ? ` (${data.error})` : ''}. Jalankan <code>node scripts/sanitation-snapshot.mjs</code> atau
          tunggu job per jam.
        </div>
      )}

      {snap && (
        <>
          <div className="grid shrink-0 grid-cols-1 gap-2 lg:grid-cols-2">
            <div className="min-w-0 rounded-lg border-l-4 border-teal-600 bg-slate-900 px-3 py-1 text-[11px] font-bold text-white sm:text-xs lg:truncate">
              KEY FACT &nbsp;|&nbsp;{' '}
              {active === CORE_MODULES.length
                ? `${scope === 'All Vendor' ? 'All vendors have' : `${scope} has`} recorded transactions in all ${CORE_MODULES.length} modules.`
                : `${scope === 'All Vendor' ? 'All vendors have' : `${scope} has`} recorded transactions in ${active} of ${CORE_MODULES.length} modules.`}
            </div>
            <div className="min-w-0 rounded-lg border-l-4 border-rose-500 bg-rose-50 px-3 py-1 text-[11px] font-bold text-rose-700 sm:text-xs lg:truncate">
              CAF ACTION &nbsp;|&nbsp; {fmt(cafWaiting)} waiting submit Pictorial Reports{' '}
              <span className="font-normal">({selection.preset === 'all' ? 'all time' : rangeLabel.toLowerCase()})</span>.
            </div>
          </div>

          <div className={GRID}>
            {CARDS.map((c, i) => {
              const a =
                c.key === 'mps'
                  ? aggregateCombined([snap.modules.mps, snap.modules.mpsReserved], vendorSet, range, extraFilters)
                  : aggregate(snap.modules[c.key] ?? [], vendorSet, range, extraFilters)
              const cardStatuses = c.key === 'siteTransfer'
                ? remapFusionStatuses(a.statuses).map((s) => (s.label === ST_WAITING_ELIGIBILITY ? { ...s, label: ST_BLOCKED } : s))
                : a.statuses
              const stEligible = c.key === 'siteTransfer'
                ? cardStatuses.filter((s) => !isBlockedStatus(s.label))
                : cardStatuses
              const stOfCount = stEligible.reduce((sum, s) => sum + s.count, 0)
              const stOfAmount = stEligible.reduce((sum, s) => sum + (s.amount ?? 0), 0)
              // Site Transfer: X = ACK Success + Waiting ACK + Error. Partial Success and Blocked stay out.
              const stIncomplete = c.key === 'siteTransfer'
                ? cardStatuses.filter((s) => ST_INCOMPLETE.has(s.label))
                : []
              const stIncompleteCount = stIncomplete.reduce((sum, s) => sum + s.count, 0)
              const stIncompleteAmount = stIncomplete.reduce((sum, s) => sum + (s.amount ?? 0), 0)
              const xCount = c.key === 'siteTransfer' ? a.created - stIncompleteCount : a.created
              const xAmount = c.key === 'siteTransfer' && a.amount !== undefined
                ? a.amount - stIncompleteAmount
                : a.amount
              let note: ReactNode
              const grRows = snap.modules.page2MatcGr?.length ? snap.modules.page2MatcGr : snap.modules.matcGr
              if (c.key === 'matc' && grRows) {
                const gr = aggregate(grRows, vendorSet, range, extraFilters)
                note = <PatpFusionMini total={gr.created} basis="keys ready to send or already sent" legs={[{ label: 'GR Material', interfaceId: 'INTINV-005', statuses: remapFusionStatuses(gr.statuses) }]} />
              }
              const fusionGrRows = snap.modules.fusionGr?.length ? snap.modules.fusionGr : snap.modules.cacGr
              const fusionFaRows = snap.modules.fusionFa?.length ? snap.modules.fusionFa : snap.modules.cacFa
              if (c.key === 'cac' && fusionGrRows && fusionFaRows) {
                const grs = aggregate(fusionGrRows, vendorSet, range, extraFilters)
                const fa = aggregate(fusionFaRows, vendorSet, range, extraFilters)
                note = (
                  <PatpFusionMini
                    total={grs.created}
                    basis="keys ready to send or already sent"
                    legs={[
                      { label: 'GR Service', interfaceId: 'INTINV-005', statuses: remapFusionStatuses(grs.statuses) },
                      { label: 'Fixed Asset', interfaceId: 'INTPPM-002', statuses: remapFusionStatuses(fa.statuses) },
                    ]}
                  />
                )
              }
              const giRows = snap.modules.page2Gi?.length ? snap.modules.page2Gi : snap.modules.patpGi
              const patpGrRows = snap.modules.fusionGr?.length ? snap.modules.fusionGr : snap.modules.patpGr
              const patpFaRows = snap.modules.fusionFa?.length ? snap.modules.fusionFa : snap.modules.patpFa
              if (c.key === 'patp' && giRows && patpGrRows && patpFaRows) {
                const gi = aggregate(giRows, vendorSet, range, extraFilters)
                const grs = aggregate(patpGrRows, vendorSet, range, extraFilters)
                const fa = aggregate(patpFaRows, vendorSet, range, extraFilters)
                note = (
                  <PatpFusionMini
                    total={gi.created}
                    basis="keys ready to send or already sent"
                    legs={[
                      { label: 'GI Material', interfaceId: 'INTINV-006', statuses: remapFusionStatuses(gi.statuses) },
                      { label: 'GR Service', interfaceId: 'INTINV-005', statuses: remapFusionStatuses(grs.statuses) },
                      { label: 'Fixed Asset', interfaceId: 'INTPPM-002', statuses: remapFusionStatuses(fa.statuses) },
                    ]}
                  />
                )
              }
              const ofLabel = (y: { created: number; amount?: number }) =>
                y.amount !== undefined
                  ? `of ${fmt(y.created)} · ${formatIdr(y.amount)}`
                  : `of ${fmt(y.created)} system key`
              const xyAmount = c.key === 'matc' || c.key === 'patp' || c.key === 'cac' || c.key === 'siteTransfer'
              return (
                <ModuleCard
                  key={c.key}
                  className={cardSpan(i)}
                  title={c.title}
                  tone={c.tone}
                  unit={c.unit}
                  hint={c.hint}
                  value={xCount}
                  amountLabel={xyAmount && xAmount !== undefined ? formatIdr(xAmount) : undefined}
                  subValue={
                    c.key === 'baseline'
                      ? `of ${fmt(aggregateCombined([snap.modules.mps, snap.modules.mpsReserved], vendorSet, range, extraFilters).created)} system key`
                      : c.key === 'matc' && snap.modules.mpsMaterial
                        ? ofLabel(aggregate(snap.modules.mpsMaterial, vendorSet, range, extraFilters))
                        : c.key === 'siteTransfer'
                          ? ofLabel({ created: stOfCount, amount: a.amount !== undefined ? stOfAmount : undefined })
                        : c.key === 'fatp' && snap.modules.fatpScope
                          ? `of ${fmt(aggregate(snap.modules.fatpScope, vendorSet, range, extraFilters).created)} system key`
                          : c.key === 'patp' && snap.modules.patpScope
                            ? ofLabel(aggregate(snap.modules.patpScope, vendorSet, range, extraFilters))
                            : c.key === 'cac'
                              ? ofLabel({
                                  created: aggregateCombined([snap.modules.mps, snap.modules.mpsReserved], vendorSet, range, extraFilters).created,
                                  amount: snap.modules.mpsService
                                    ? aggregate(snap.modules.mpsService, vendorSet, range, extraFilters).amount
                                    : undefined,
                                })
                              : a.amount !== undefined ? formatIdr(a.amount) : undefined
                  }
                  note={note}
                  divided={c.key === 'matc' || c.key === 'patp' || c.key === 'cac'}
                  stackSub={c.key === 'cac' || c.key === 'patp' || c.key === 'matc' || c.key === 'fatp' || c.key === 'siteTransfer'}
                  dimmed={a.created === 0}
                >
                  <StatusBreakdown
                    statuses={cardStatuses}
                    total={c.key === 'siteTransfer' ? stOfCount : a.created}
                    title={c.title}
                    tall={c.key === 'patp' || c.key === 'cac' ? 'compact' : false}
                    anomalyPrefix={c.key === 'siteTransfer' ? 'Blocked' : undefined}
                    statusDrilldowns={
                      c.key === 'siteTransfer'
                        ? (['Error', 'Partial Success'] as const).reduce<Record<string, StatusDrilldown>>((acc, errStatus) => {
                            if (cardStatuses.some((s) => s.label === errStatus)) {
                              const sources = fusionErrorSourceStatuses(errStatus)
                              acc[errStatus] = {
                                title: `${c.title} · ${errStatus}`,
                                statuses: sources.flatMap((source) => aggregateErrorDetails(
                                  snap.modules.siteTransferErrors,
                                  source,
                                  vendorSet,
                                  range,
                                  extraFilters,
                                )),
                                emptyHint: 'Awaiting snapshot refresh (error details)',
                                allowCopy: true,
                              }
                            }
                            return acc
                          }, {})
                        : undefined
                    }
                  />
                </ModuleCard>
              )
            })}
          </div>

          <footer className="flex shrink-0 items-center justify-between text-[10px] text-slate-500">
            <span>
              Snapshot {new Date(snap.generatedAt).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' })}
            </span>
          </footer>
        </>
      )}
    </SanitationShell>
  )
}

export default function SanitationReportPage() {
  return (
    <Suspense fallback={null}>
      <Report />
    </Suspense>
  )
}
