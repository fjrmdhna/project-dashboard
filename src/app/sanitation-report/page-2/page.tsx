'use client'

import { Suspense } from 'react'
import { ModuleCard, fmt, type ModuleCardTone } from '@/components/sanitation/ModuleCard'
import { SanitationShell } from '@/components/sanitation/SanitationShell'
import {
  StatusBreakdown,
  type StatusDrilldown,
} from '@/components/sanitation/StatusBreakdown'
import {
  aggregate,
  aggregateCombined,
  aggregateErrorDetails,
  formatIdr,
  type ExtraFilters,
} from '@/lib/sanitation-report/aggregate'
import { FUSION_SENT_STATUSES, fusionErrorSourceStatuses, remapFusionStatuses } from '@/lib/sanitation-report/fusion-status'
import { MPS_CARD_HINT } from '@/lib/sanitation-report/hints'
import type { ModuleKey, Row, SanitationSnapshot } from '@/lib/sanitation-report/types'
import { useSanitationReport } from '@/lib/sanitation-report/useSanitationReport'

type CardDef = {
  /** Snapshot module key, or optional funnel key stored outside ModuleKey. */
  key: ModuleKey | 'matcGr' | 'page2MatcGr' | 'patpGi' | 'page2Gi' | 'patpGr' | 'patpFa' | 'fusionFa' | 'fusionGr'
  title: string
  tone: ModuleCardTone
  hint: string
  /** Keep "not sent yet" statuses out of the big number; they stay in the "of" total. */
  excludeNotSent?: boolean
  /** of-Y = MPS Fully Approved count from Page 1 module `mps` (same source). */
  ofFromPage1MpsFullyApproved?: boolean
  /** Show Rp on big number, of-Y, status list, and bar (Fusion legs). */
  showAmounts?: boolean
}

const NETGEAR_CARDS: CardDef[] = [
  {
    // Identical to the MPS card on Page 1 (same modules, same aggregation, same hint).
    key: 'mps',
    title: 'MPS',
    tone: 'cyan',
    hint: MPS_CARD_HINT,
  },
  {
    key: 'netgearMpsApproved',
    title: 'MPS Approved Sent',
    tone: 'cyan',
    excludeNotSent: true,
    /** of-Y locked to Page 1 MPS Fully Approved (same module rows). */
    ofFromPage1MpsFullyApproved: true,
    hint: 'PMIS → Netgear outbound, counted per system key. A key is Sent only when every sendable line (MPS status Fully Approved, quantity not zero) has a standing export. Partial Sent stays out of the big number. Backfill and Blocked keys stay out of the of total.',
  },
  {
    key: 'netgearMpsApprovedAck',
    title: 'MPS Approved ACK',
    tone: 'teal',
    /** Same outbound source as Sent; big number = received ACK only. */
    hint: 'ACK for keys whose sendable lines were all exported. Big number = ACK already received (Success + Error). Partial ACK means some lines succeeded and some did not. "of" = fully Sent keys.',
  },
  // After ACK: GREEN first, then MOS (ops order from Bari).
  {
    key: 'netgearTaggingGreen',
    title: 'Tagging GREEN',
    tone: 'orange',
    hint: 'Netgear GREEN tagging for material, supporting material, and software. Big number = keys whose GREEN lines are Fully Approved and quantity is enough, with MPS ACK Success. "of" = those ACK Success keys that have GREEN lines. Other GREEN statuses stay in the list. Anomaly rows = GREEN without MPS ACK Success.',
  },
  {
    key: 'netgearTaggingMos',
    title: 'Tagging MOS',
    tone: 'violet',
    hint: 'Netgear MOS tagging for material and supporting material only. Software and service are excluded. Big number = keys whose MOS quantity matches MPS and every line is finished. Cancelled is not finished. "of" = ACK Success keys that have MOS lines. Anomaly rows = MOS without MPS ACK Success.',
  },
]

/** Fusion row: GR Material → Site Transfer → GI → GR Service → Fixed Asset. */
const FUSION_CARDS: CardDef[] = [
  {
    key: 'page2MatcGr',
    title: 'GR Material',
    tone: 'violet',
    excludeNotSent: true,
    showAmounts: true,
    hint: 'Oracle Fusion INTINV-005 material files. "of" = MATC/BABT Fully Approved keys whose material lines are GREEN Fully Approved. Blocked keys are listed separately. Big number = ACK Success + Waiting ACK + Error. Partial Success stays out of the big number and its Rp. Rp follows the BA Material Certificate lines that belong to each system key, using the GR quantity of those lines. ACK Success uses lines whose latest ACK is SUCCESS. Waiting ACK, Error, and Partial Success use lines that were sent. Partial Success shows all sent lines, and its description separates the SUCCESS value from the value that is not SUCCESS. Generating and Blocked use BA lines that are still waiting.',
  },
  {
    key: 'siteTransfer',
    title: 'Site Transfer',
    tone: 'orange',
    excludeNotSent: true,
    showAmounts: true,
    hint: 'Oracle Fusion INTINV-007. Dropped and Cancelled keys are excluded. MOS AF is required only for Bulk-to-site. "of" = keys ready to send or already sent. Waiting Site Transfer Eligibility is Blocked and stays out of of. Big number and Rp use ACK Success + Waiting ACK + Error only. Sent statuses use the INTINV-007 lines that were sent, with the sent quantity. Partial Success shows all sent lines, and its description separates the SUCCESS value from the value that is not SUCCESS. Generating and Blocked use the quantity that still needs transfer.',
  },
  {
    key: 'page2Gi',
    title: 'GI Material',
    tone: 'cyan',
    excludeNotSent: true,
    showAmounts: true,
    hint: 'Oracle Fusion INTINV-006. "of" = PATP or BAUT approved keys, including Approved with Punchlist, that pass the GI send gates: material only, not Opex, MPS status 7 or 8, GI quantity enough, and Site Transfer ACK when required. Blocked keys stay out of of. Big number and Rp use ACK Success + Waiting ACK + Error. Sent keys use the INTINV-006 lines of that system key and the GI quantity. ACK Success uses lines whose latest ACK is SUCCESS. Partial Success shows all sent lines, and its description separates the SUCCESS value from the value that is not SUCCESS. Generating and Blocked use material lines on the PATP or BAUT acceptance of the system key, or on FATP when PATP or BAUT has no material line.',
  },
  {
    key: 'fusionGr',
    title: 'GR Service',
    tone: 'teal',
    excludeNotSent: true,
    showAmounts: true,
    hint: 'Oracle Fusion INTINV-005 service files. Mixed keys with an approved PATP may send. Service-only keys wait for CAC. Keys with no service line stay Blocked. Generating is only keys that may send now. Click Generating for the reason. Big number and Rp use ACK Success + Waiting ACK + Error + GR selesai di SAP. Sent keys use the INTINV-005 service lines that were sent and the sent quantity. Generating and Blocked use service lines on the CAC or PATP acceptance that belong to the system key. Quantity is limited to the share of the system key. Partial Success shows all sent lines, and its description separates the SUCCESS value from the value that is not SUCCESS.',
  },
  {
    key: 'fusionFa',
    title: 'Fixed Asset',
    tone: 'navy',
    excludeNotSent: true,
    showAmounts: true,
    hint: 'Oracle Fusion INTPPM-002. A key is in "of" only when its receipt is ready: GI ACK for material, GR Service ACK for service. Keys still waiting stay Blocked with the reason. Generating = ready but not yet recorded. Big number and Rp use ACK Success + Waiting ACK + Error. Sent keys use the INTPPM-002 receipt lines linked to the system key. One PO line is counted once even when it has several serial numbers. Generating and Blocked use lines on the source acceptance of the system key. Partial Success shows all sent lines, and its description separates the SUCCESS value from the value that is not SUCCESS.',
  },
]

const NOT_SENT_LABELS = new Set(['Not Sent'])
const BACKFILL_LABEL = 'Backfill (no ACK expected)'
/** Accept old snapshot label "Backfill" until refresh. */
const isBackfillStatus = (label: string) => label === BACKFILL_LABEL || label === 'Backfill'
const MPS_FA = 'MPS Fully Approved'
const NETGEAR_MPS_STATUSES = new Set([
  'ACK Success',
  'Waiting ACK',
  'ACK Error',
  'Partial ACK',
  'Partial Sent',
  'Backfill',
  BACKFILL_LABEL,
  'Not Sent',
])
/** Real Sent / ACK funnel (excludes Backfill). */
const NETGEAR_ACK_STATUSES = new Set(['ACK Success', 'Waiting ACK', 'ACK Error', 'Partial ACK'])
/** ACK card big number: jawaban Netgear sudah masuk. */
const NETGEAR_RECEIVED_ACK = new Set(['ACK Success', 'ACK Error'])
const ACK_SUCCESS = 'ACK Success'
const TAGGING_ANOMALY_PREFIX = 'Anomaly:'
const BLOCKED_PREFIX = 'Blocked'
const TAGGING_DONE = 'Fully Approved'
const isBlockedStatus = (label: string) =>
  label.startsWith(BLOCKED_PREFIX) || label === 'Waiting Site Transfer Eligibility'
/**
 * One-screen layout (laptop 1920x1080 @150% => ~1245x590 viewport in Firefox):
 * lg+  : Netgear 5 across + Fusion 5 across, each section shares the remaining height.
 * <lg  : stacked cards, page scrolls.
 */
const NETGEAR_GRID =
  'grid grid-cols-1 gap-2 sm:grid-cols-2 lg:min-h-0 lg:flex-1 lg:grid-cols-5 lg:grid-rows-1'
const FUSION_GRID =
  'grid grid-cols-1 gap-2 sm:grid-cols-2 lg:min-h-0 lg:flex-1 lg:grid-cols-5 lg:grid-rows-1'

function rowsOf(snap: SanitationSnapshot, key: CardDef['key']): Row[] {
  const m = snap.modules as SanitationSnapshot['modules'] & Record<string, Row[] | undefined>
  if (key === 'page2MatcGr') return m.page2MatcGr?.length ? m.page2MatcGr : (m.matcGr ?? [])
  if (key === 'page2Gi') return m.page2Gi?.length ? m.page2Gi : (m.patpGi ?? [])
  return m[key] ?? []
}

function sumStatuses(statuses: { label: string; count: number; amount?: number }[], labels: Set<string>) {
  return statuses
    .filter((s) => labels.has(s.label))
    .reduce((acc, s) => ({ count: acc.count + s.count, amount: acc.amount + (s.amount ?? 0) }), { count: 0, amount: 0 })
}

function Section({
  title,
  subtitle,
  gridClass,
  cards,
  snap,
  vendorSet,
  range,
  extraFilters,
}: {
  title: string
  subtitle: string
  gridClass: string
  cards: CardDef[]
  snap: SanitationSnapshot
  vendorSet: Set<string>
  range: { from?: string; to?: string }
  extraFilters: ExtraFilters
}) {
  return (
    <section aria-label={title} className="flex shrink-0 flex-col gap-1 lg:min-h-0 lg:flex-1">
      <div className="flex shrink-0 items-baseline gap-2 px-0.5">
        <h2 className="text-[11px] font-extrabold uppercase tracking-wider text-slate-800">{title}</h2>
        <p className="text-[10px] font-medium text-slate-500">{subtitle}</p>
      </div>
      <div className={gridClass}>
        {cards.map((c) => {
          if (c.key === 'mps') {
            // Same as Page 1: MPS transactions + Reserved/Ready, with Rp.
            const m = aggregateCombined([snap.modules.mps, snap.modules.mpsReserved], vendorSet, range, extraFilters)
            return (
              <ModuleCard
                key={c.key}
                className="min-h-[11rem] lg:min-h-0"
                title={c.title}
                tone={c.tone}
                hint={c.hint}
                value={m.created}
                subValue={m.amount !== undefined ? formatIdr(m.amount) : undefined}
                dimmed={m.created === 0}
              >
                <StatusBreakdown statuses={m.statuses} total={m.created} title={c.title} tall={false} />
              </ModuleCard>
            )
          }
          if (c.key === 'netgearTaggingMos' || c.key === 'netgearTaggingGreen') {
            const tag = aggregate(rowsOf(snap, c.key), vendorSet, range, extraFilters)
            const ackSuccessOf = aggregate(rowsOf(snap, 'netgearMpsApproved'), vendorSet, range, extraFilters).statuses.find(
              (s) => s.label === ACK_SUCCESS,
            )?.count ?? 0
            const statuses = tag.statuses
            const normal = statuses.filter((s) => !s.label.startsWith(TAGGING_ANOMALY_PREFIX))
            const ofCount = normal.reduce((sum, s) => sum + s.count, 0)
            const doneLabels = c.key === 'netgearTaggingMos'
              ? new Set([TAGGING_DONE, 'Approved by PMIS Acceptance', 'Acceptance Fully Approved'])
              : new Set([TAGGING_DONE])
            const xCount = normal
              .filter((s) => doneLabels.has(s.label))
              .reduce((sum, s) => sum + s.count, 0)
            const missing = rowsOf(snap, c.key).length === 0
            return (
              <ModuleCard
                key={c.key}
                className="min-h-[11rem] lg:min-h-0"
                title={c.title}
                tone={c.tone}
                hint={c.hint}
                value={xCount}
                unit="system key"
                stackLabel={
                  missing ? 'Awaiting snapshot refresh' : `Fully Approved (of ${fmt(ofCount || ackSuccessOf)})`
                }
                dimmed={xCount === 0}
              >
                <StatusBreakdown
                  statuses={statuses}
                  total={ofCount || tag.created}
                  title={c.title}
                  tall="compact"
                  showBarAmounts={false}
                  showAmountCol={false}
                  anomalyPrefix={TAGGING_ANOMALY_PREFIX}
                />
              </ModuleCard>
            )
          }
          // Sent + ACK cards share one outbound source so totals cannot drift.
          const isNetgearMpsPair = c.key === 'netgearMpsApproved' || c.key === 'netgearMpsApprovedAck'
          const sourceKey = isNetgearMpsPair ? 'netgearMpsApproved' : c.key
          const a = aggregate(rowsOf(snap, sourceKey), vendorSet, range, extraFilters)
          const page1Fa = c.ofFromPage1MpsFullyApproved || isNetgearMpsPair
            ? (aggregate(snap.modules.mps ?? [], vendorSet, range, extraFilters).statuses.find((s) => s.label === MPS_FA)?.count ?? 0)
            : null
          let statuses =
            c.ofFromPage1MpsFullyApproved || isNetgearMpsPair
              ? a.statuses.filter((s) => NETGEAR_MPS_STATUSES.has(s.label) || isBlockedStatus(s.label))
              : remapFusionStatuses(a.statuses).map((s) =>
                  s.label === 'Waiting Site Transfer Eligibility'
                    ? { ...s, label: 'Blocked: Waiting Site Transfer Eligibility' }
                    : s,
                )
          let statusTotal =
            c.ofFromPage1MpsFullyApproved || isNetgearMpsPair ? (page1Fa ?? a.created) : a.created
          // Fully Sent = every sendable line exported. Partial Sent is not fully sent.
          const sentCount = statuses
            .filter((s) => NETGEAR_ACK_STATUSES.has(s.label))
            .reduce((sum, s) => sum + s.count, 0)
          const backfillCount = statuses
            .filter((s) => isBackfillStatus(s.label))
            .reduce((sum, s) => sum + s.count, 0)
          const partialSent = statuses.find((s) => s.label === 'Partial Sent')
          const blockedStatuses = statuses.filter((s) => isBlockedStatus(s.label))
          const blockedCount = blockedStatuses.reduce((sum, s) => sum + s.count, 0)
          // Sent card of-Y = sendable keys, without Backfill or Blocked.
          const ofCount =
            c.key === 'netgearMpsApproved'
              ? statuses
                  .filter((s) => !isBackfillStatus(s.label) && !isBlockedStatus(s.label))
                  .reduce((sum, s) => sum + s.count, 0)
              : statusTotal
          let xCount = c.excludeNotSent ? sentCount : a.created
          let sentStackLabel: string | undefined
          let sentAnomalyPrefix: string | undefined

          if (c.key === 'netgearMpsApproved') {
            const notSent = statuses.find((s) => NOT_SENT_LABELS.has(s.label))
            statuses = [
              ...(sentCount > 0 ? [{ label: 'Sent', count: sentCount, tone: 'ok' as const }] : []),
              ...(partialSent && partialSent.count > 0 ? [partialSent] : []),
              ...(notSent && notSent.count > 0 ? [notSent] : []),
              ...(backfillCount > 0
                ? [{ label: BACKFILL_LABEL, count: backfillCount, tone: 'neutral' as const }]
                : []),
              ...blockedStatuses,
            ]
            statusTotal = ofCount
            xCount = sentCount
            sentAnomalyPrefix = undefined
            sentStackLabel =
              backfillCount > 0 || blockedCount > 0
                ? [
                    backfillCount > 0 ? `excl. Backfill ${fmt(backfillCount)}` : '',
                    blockedCount > 0 ? `Blocked ${fmt(blockedCount)}` : '',
                  ].filter(Boolean).join(' · ')
                : undefined
          } else if (c.key === 'netgearMpsApprovedAck') {
            statuses = statuses.filter((s) => NETGEAR_ACK_STATUSES.has(s.label))
            statusTotal = sentCount
            xCount = statuses
              .filter((s) => NETGEAR_RECEIVED_ACK.has(s.label))
              .reduce((sum, s) => sum + s.count, 0)
          }

          const missing = rowsOf(snap, sourceKey).length === 0
          const isSentCard = c.key === 'netgearMpsApproved'
          const isAckCard = c.key === 'netgearMpsApprovedAck'
          const showRp = Boolean(c.showAmounts) && !missing
          const eligibleStatuses = statuses.filter((s) => !isBlockedStatus(s.label) && !isBackfillStatus(s.label))
          const fusionSent = sumStatuses(eligibleStatuses, FUSION_SENT_STATUSES)
          if (!isSentCard && !isAckCard && c.excludeNotSent) {
            xCount = fusionSent.count
          }
          const ofEligibleCount = isAckCard
            ? sentCount
            : isSentCard
              ? ofCount
              : eligibleStatuses.reduce((sum, s) => sum + s.count, 0)
          const ofAmount = eligibleStatuses.reduce((sum, s) => sum + (s.amount ?? 0), 0)
          const sentAmount = fusionSent.amount
          const ofLabelBase = `of ${fmt(isAckCard || isSentCard ? (isAckCard ? sentCount : ofCount) : ofEligibleCount)}`
  const ofLabel =
            showRp ? `${ofLabelBase} · ${formatIdr(ofAmount)}` : ofLabelBase
          const errorRowsOf = (key: CardDef['key']): Row[] | undefined => {
            if (key === 'netgearMpsApprovedAck') return snap.modules.netgearMpsApprovedErrors
            if (key === 'page2MatcGr') return snap.modules.page2MatcGrErrors
            if (key === 'siteTransfer') return snap.modules.siteTransferErrors
            if (key === 'page2Gi') return snap.modules.page2GiErrors
            if (key === 'fusionGr') return snap.modules.fusionGrErrors
            if (key === 'fusionFa') return snap.modules.fusionFaErrors
            return undefined
          }
          const cardErrorRows = errorRowsOf(c.key)
          const statusDrilldowns: Record<string, StatusDrilldown> = {}
          if (c.key === 'fusionGr') {
            statusDrilldowns.Generating = {
              title: 'GR Service · Generating reasons',
              statuses: aggregate(snap.modules.fusionGrNotSent ?? [], vendorSet, range, extraFilters).statuses,
              emptyHint: 'Awaiting snapshot refresh',
            }
            statusDrilldowns['Not Sent'] = statusDrilldowns.Generating
          }
          if (
            c.key === 'netgearMpsApprovedAck'
          ) {
            for (const errStatus of ['ACK Error', 'Partial ACK'] as const) {
              if (statuses.some((s) => s.label === errStatus)) {
                statusDrilldowns[errStatus] = {
                  title: `${c.title} · ${errStatus}`,
                  statuses: aggregateErrorDetails(cardErrorRows, errStatus, vendorSet, range, extraFilters),
                  emptyHint: 'Awaiting snapshot refresh (error details)',
                  allowCopy: true,
                }
              }
            }
          }
          if (
            c.key === 'page2MatcGr' ||
            c.key === 'siteTransfer' ||
            c.key === 'page2Gi' ||
            c.key === 'fusionGr' ||
            c.key === 'fusionFa'
          ) {
            for (const errStatus of ['Error', 'Partial Success'] as const) {
              if (statuses.some((s) => s.label === errStatus)) {
                const sources = fusionErrorSourceStatuses(errStatus)
                statusDrilldowns[errStatus] = {
                  title: `${c.title} · ${errStatus}`,
                  statuses: sources.flatMap((source) =>
                    aggregateErrorDetails(cardErrorRows, source, vendorSet, range, extraFilters),
                  ),
                  emptyHint: 'Awaiting snapshot refresh (error details)',
                  allowCopy: true,
                }
              }
            }
          }
          return (
            <ModuleCard
              key={c.key}
              className="min-h-[11rem] lg:min-h-0"
              title={c.title}
              tone={c.tone}
              hint={c.hint}
              value={xCount}
              unit={isSentCard ? 'system key sent' : isAckCard ? 'system key receive' : 'system key'}
              amountLabel={
                showRp && c.excludeNotSent && sentAmount !== undefined ? formatIdr(sentAmount) : undefined
              }
              subValue={
                missing
                  ? 'Awaiting snapshot refresh'
                  : c.excludeNotSent || isAckCard
                    ? ofLabel
                    : undefined
              }
              stackLabel={sentStackLabel}
              stackSub={showRp || Boolean(sentStackLabel)}
              dimmed={xCount === 0 && !c.ofFromPage1MpsFullyApproved && !isNetgearMpsPair}
            >
              <StatusBreakdown
                statuses={statuses}
                total={isSentCard || isAckCard ? statusTotal : ofEligibleCount}
                title={c.title}
                tall="compact"
                showBarAmounts={showRp}
                showAmountCol={showRp}
                anomalyPrefix={
                  isSentCard
                    ? ['Backfill', BLOCKED_PREFIX]
                    : !isAckCard && blockedCount > 0
                      ? BLOCKED_PREFIX
                      : sentAnomalyPrefix
                }
                statusDrilldowns={Object.keys(statusDrilldowns).length > 0 ? statusDrilldowns : undefined}
              />
            </ModuleCard>
          )
        })}
      </div>
    </section>
  )
}

function Skeleton() {
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2" aria-busy="true" aria-label="Loading">
      <div className={NETGEAR_GRID}>
        {Array.from({ length: 5 }).map((_, i) => (
          <div key={i} className="min-h-[8rem] animate-pulse rounded-xl border border-slate-200 bg-white" />
        ))}
      </div>
      <div className={FUSION_GRID}>
        {Array.from({ length: 5 }).map((_, i) => (
          <div key={i} className="min-h-[8rem] animate-pulse rounded-xl border border-slate-200 bg-white" />
        ))}
      </div>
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
    scope,
    today,
    refreshing,
    refreshMsg,
    refresh,
  } = useSanitationReport()

  const title = `Interface Health — Netgear & Fusion`
  const titleTooltip = `${scope} · ${title}`

  return (
    <SanitationShell
      title={title}
      titleTooltip={titleTooltip}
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
          Snapshot not available{data?.error ? ` (${data.error})` : ''}. Run <code>node scripts/sanitation-snapshot.mjs</code> or wait for the hourly job.
        </div>
      )}

      {snap && (
        <>
          <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto lg:overflow-hidden">
            <Section
              title="Netgear"
              subtitle="PMIS ↔ Netgear"
              gridClass={NETGEAR_GRID}
              cards={NETGEAR_CARDS}
              snap={snap}
              vendorSet={vendorSet}
              range={range}
              extraFilters={extraFilters}
            />
            <Section
              title="Fusion"
              subtitle="PMIS → Oracle Fusion"
              gridClass={FUSION_GRID}
              cards={FUSION_CARDS}
              snap={snap}
              vendorSet={vendorSet}
              range={range}
              extraFilters={extraFilters}
            />
          </div>

          <footer className="flex shrink-0 items-center justify-between text-[10px] text-slate-500">
            <span>
              Snapshot {new Date(snap.generatedAt).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' })}
              {' · '}
              {fmt(NETGEAR_CARDS.length + FUSION_CARDS.length)} interface cards
            </span>
          </footer>
        </>
      )}
    </SanitationShell>
  )
}

export default function SanitationReportPage2() {
  return (
    <Suspense fallback={null}>
      <Report />
    </Suspense>
  )
}
