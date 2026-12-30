'use client'

import { useEffect, useId, useState, type CSSProperties, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { fmt, useModuleCardHost } from './ModuleCard'
import { formatIdr, formatIdrFull, pct, type StatusItem } from '@/lib/sanitation-report/aggregate'
import { BAR_ORDER, COLOR, TONE_BG, TONE_GROUP } from './tones'

export type StatusDrilldown = {
  title: string
  statuses: StatusItem[]
  /** Shown when statuses is empty (e.g. old snapshot). */
  emptyHint?: string
  /** Show copy button on each row (useful for error messages). */
  allowCopy?: boolean
}

/** Prefiks panjang dipotong di UI; label penuh tetap di tooltip. */
function shortStatusLabel(label: string): string {
  {
    const m = label.match(/^Anomaly: (?:MOS|GREEN) without MPS ACK Success \((.+)\)$/)
    if (m) return `Anomaly · ${m[1]}`
  }
  if (/^Anomaly: (?:MOS|GREEN) without MPS export$/.test(label)) return 'Anomaly · No MPS export'
  if (label.startsWith('Anomaly: ')) return `Anomaly · ${label.slice('Anomaly: '.length)}`
  if (label === 'Backfill (no ACK expected)') return 'Backfill · no ACK expected'
  if (label === 'Waiting Site Transfer Eligibility') return 'Waiting ST Eligibility'
  if (label.startsWith('Approved with Punchlist - ')) return `Punchlist · ${label.slice('Approved with Punchlist - '.length)}`
  if (label.startsWith('Waiting Fully Implemented - ')) return `Fully Impl · ${label.slice('Waiting Fully Implemented - '.length)}`
  const prefixes = [
    'Acceptance Fully Approved - ',
    'Waiting for Approval - ',
    'Waiting For Approval - ',
  ]
  for (const p of prefixes) {
    if (label.startsWith(p)) return label.slice(p.length)
  }
  return label
}

function Row({
  s,
  total,
  className = 'flex',
  showAmountCol,
  onClick,
  wrapLabel = false,
  allowCopy = false,
}: {
  s: StatusItem
  total: number
  className?: string
  /** Cadangkan kolom Rp agar sejajar antar-card (kosong jika status tidak punya amount). */
  showAmountCol?: boolean
  onClick?: () => void
  /** All-statuses panel: tampilkan label penuh. */
  wrapLabel?: boolean
  /** Show a copy-to-clipboard button (used in error drilldowns). */
  allowCopy?: boolean
}) {
  const [copied, setCopied] = useState(false)
  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(s.label)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      // Clipboard API may be unavailable in insecure contexts.
    }
  }
  const shown = shortStatusLabel(s.label)
  const body = (
    <>
      <span className={`mt-0.5 h-1.5 w-1.5 shrink-0 rounded-full ${TONE_BG[s.tone]}`} aria-hidden />
      <span
        className={`min-w-0 flex-1 ${wrapLabel ? 'whitespace-normal break-words' : 'truncate'}`}
        title={
          s.successAmount !== undefined
            ? `${s.label}. SUCCESS lines: ${formatIdrFull(s.successAmount)}. Lines not yet SUCCESS: ${formatIdrFull(s.otherAmount ?? 0)}.`
            : s.label
        }
      >
        {shown}
        {onClick ? <span className="ml-0.5 text-teal-700">→</span> : null}
      </span>
      <span className="w-12 shrink-0 text-right font-bold tabular-nums text-slate-900">{fmt(s.count)}</span>
      <span className="w-8 shrink-0 text-right tabular-nums text-slate-500">{pct(s.count, total)}</span>
      {allowCopy && (
        <button
          type="button"
          onClick={handleCopy}
          aria-label={copied ? 'Copied' : `Copy error message: ${s.label}`}
          title={copied ? 'Copied!' : 'Copy full message'}
          className="shrink-0 rounded px-1 py-0.5 text-[9px] font-semibold text-slate-500 hover:bg-slate-100 hover:text-slate-800 focus-visible:outline focus-visible:outline-2 focus-visible:outline-teal-600"
        >
          {copied ? '✓' : 'Copy'}
        </button>
      )}
      {showAmountCol && (
        <span
          className="w-[4.5rem] shrink-0 truncate text-right tabular-nums text-slate-600"
          title={
            s.amount !== undefined
              ? s.successAmount !== undefined
                ? `${formatIdrFull(s.amount)}. SUCCESS lines: ${formatIdrFull(s.successAmount)}. Lines not yet SUCCESS: ${formatIdrFull(s.otherAmount ?? 0)}.`
                : formatIdrFull(s.amount)
              : undefined
          }
        >
          {s.amount !== undefined ? formatIdr(s.amount) : ''}
        </span>
      )}
      {s.successAmount !== undefined ? (
        <span
          className="basis-full pl-3 text-[9px] leading-3 font-normal text-slate-500"
          title={`SUCCESS lines: ${formatIdrFull(s.successAmount)}. Lines not yet SUCCESS: ${formatIdrFull(s.otherAmount ?? 0)}.`}
        >
          SUCCESS {formatIdr(s.successAmount)} · not SUCCESS {formatIdr(s.otherAmount ?? 0)}
        </span>
      ) : null}
    </>
  )
  if (onClick) {
    return (
      <li className={`${className} min-w-0`}>
        <button
          type="button"
          onClick={onClick}
          className="flex w-full min-w-0 flex-wrap items-start gap-1.5 rounded text-left text-[10px] leading-3 text-slate-700 hover:bg-slate-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-teal-600"
        >
          {body}
        </button>
      </li>
    )
  }
  return (
    <li className={`${className} min-w-0 flex-wrap items-start gap-1.5 text-[10px] leading-3 text-slate-700`}>
      {body}
    </li>
  )
}

/** Bar proporsi per kelompok warna (hijau, kuning, merah), bukan per status, supaya urutan dan warna konsisten di semua card. */
export function StatusBar({
  statuses,
  total,
  showAmounts = true,
}: {
  statuses: StatusItem[]
  total: number
  /** false = bar proporsi saja (tanpa label Rp di dalam segmen; dipakai Page 2 yang card-nya lebih sempit). */
  showAmounts?: boolean
}) {
  // Tinggi bar seragam; sedikit lebih tinggi saat ada label Rp agar teks muat.
  if (!total) return <div className="h-3 shrink-0 rounded-full bg-slate-100" aria-hidden />
  const groups = { green: 0, yellow: 0, red: 0 }
  const amounts = { green: 0, yellow: 0, red: 0 }
  let hasAmount = false
  for (const s of statuses) {
    groups[TONE_GROUP[s.tone]] += s.count
    if (showAmounts && s.amount !== undefined) {
      amounts[TONE_GROUP[s.tone]] += s.amount
      hasAmount = true
    }
  }
  const names = { green: 'Completed', yellow: 'In progress / waiting', red: 'Rejected / error' }
  const labelColor = { green: 'text-white', yellow: 'text-slate-900', red: 'text-white' }
  return (
    <div className="flex h-3 shrink-0 overflow-hidden rounded-full bg-slate-100" role="img" aria-label="Status proportion">
      {BAR_ORDER.filter((g) => groups[g] > 0).map((g) => {
        const share = (groups[g] / total) * 100
        const value = hasAmount ? `, ${formatIdrFull(amounts[g])}` : ''
        // Segmen kecil (share < 8%): label ringkas (Rp 154 B) supaya muat di zoom/DPI Windows.
        const label = hasAmount
          ? share < 8
            ? formatIdr(amounts[g]).replace(/(\d+)\.\d+/, (_, n) => n)
            : formatIdr(amounts[g])
          : ''
        // Segmen kecil tidak menyusut; segmen besar menyerap lebih agresif.
        const sizing: CSSProperties = hasAmount
          ? {
              flexGrow: Math.max(share, 0.01),
              flexShrink: share < 8 ? 0 : 4,
              flexBasis: 0,
              minWidth: `calc(${label.length}ch + 6px)`,
            }
          : { width: `${share}%` }
        return (
          <div
            key={g}
            className={`${COLOR[g]} flex min-h-full overflow-hidden ${labelColor[g]}`}
            style={sizing}
            title={`${names[g]}: ${fmt(groups[g])} (${pct(groups[g], total)})${value}`}
          >
            {hasAmount && (
              <span className="flex w-full items-center justify-center overflow-hidden px-0.5 whitespace-nowrap text-[8px] font-semibold leading-none tabular-nums">
                {label}
              </span>
            )}
          </div>
        )
      })}
    </div>
  )
}

/**
 * Semua baris status di-render; yang tidak muat terpotong oleh overflow card.
 * "All statuses" menimpa seluruh ModuleCard (bukan popup), ukuran card tetap, list discroll.
 * `tall` dipertahankan agar pemanggil lama tidak rusak (tidak lagi membatasi jumlah baris).
 */
export function StatusBreakdown({
  statuses,
  total,
  title,
  tall: _tall = false,
  showBarAmounts = true,
  showAmountCol: showAmountColProp,
  anomalyPrefix,
  statusDrilldowns,
}: {
  statuses: StatusItem[]
  total: number
  title: string
  tall?: boolean | 'compact'
  /** false = jangan tampilkan Rp di dalam status bar (Page 2). */
  showBarAmounts?: boolean
  /** Override kolom Rp di list; default = ada amount di statuses. */
  showAmountCol?: boolean
  /** Prefiks label anomali — digroup di bawah daftar utama dengan heading Anomalies. */
  anomalyPrefix?: string | string[]
  /** Optional click drilldown per status label (e.g. Not Sent → reason list). */
  statusDrilldowns?: Record<string, StatusDrilldown>
}) {
  const [open, setOpen] = useState(false)
  const [drillLabel, setDrillLabel] = useState<string | null>(null)
  const [drillQuery, setDrillQuery] = useState('')
  const [hostEl, setHostEl] = useState<HTMLElement | null>(null)
  const id = useId()
  const cardHost = useModuleCardHost()
  const drill = drillLabel ? statusDrilldowns?.[drillLabel] : undefined

  useEffect(() => {
    setHostEl(cardHost?.current ?? null)
  }, [cardHost, open, drillLabel])

  useEffect(() => {
    setDrillQuery('')
  }, [drillLabel])

  useEffect(() => {
    if (!open && !drillLabel) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      if (drillLabel) setDrillLabel(null)
      else setOpen(false)
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [open, drillLabel])

  if (!total) return <p className="text-[10px] text-slate-500">No transactions for the selected vendors.</p>

  const showAmountCol = showAmountColProp ?? statuses.some((s) => s.amount !== undefined)
  const anomalyPrefixes = anomalyPrefix ? (Array.isArray(anomalyPrefix) ? anomalyPrefix : [anomalyPrefix]) : []
  const isGrouped = (label: string) => anomalyPrefixes.some((prefix) => label.startsWith(prefix))
  const main = anomalyPrefixes.length ? statuses.filter((s) => !isGrouped(s.label)) : statuses
  const anomalies = anomalyPrefixes.length ? statuses.filter((s) => isGrouped(s.label)) : []
  // Bar/% hanya dari funnel utama; anomali/backfill tidak menggelembungkan proporsi.
  const barStatuses = main
  const barTotal = Math.max(
    total,
    barStatuses.reduce((sum, s) => sum + s.count, 0),
  )
  const anomalyTotal = anomalies.reduce((sum, s) => sum + s.count, 0)
  const drillTotal = drill?.statuses.reduce((sum, s) => sum + s.count, 0) ?? 0
  const drillShowAmount = drill?.statuses.some((s) => s.amount !== undefined) ?? false
  const drillQueryNorm = drillQuery.trim().toLowerCase()
  const drillFiltered = drill
    ? drillQueryNorm
      ? drill.statuses.filter((s) => s.label.toLowerCase().includes(drillQueryNorm))
      : drill.statuses
    : []

  const cardPanel = (opts: {
    panelId?: string
    panelTitle: string
    onClose: () => void
    zClass: string
    body: ReactNode
  }) => (
    <div
      id={opts.panelId}
      role="dialog"
      aria-label={opts.panelTitle}
      className={`absolute inset-0 ${opts.zClass} flex flex-col bg-white pl-3 pr-3 pt-1.5 pb-2`}
    >
      <div className="mb-1 flex shrink-0 items-center justify-between gap-2">
        <span className="min-w-0 truncate text-[10px] font-bold uppercase tracking-wider text-slate-700">
          {opts.panelTitle}
        </span>
        <button
          type="button"
          autoFocus
          onClick={opts.onClose}
          aria-label="Close"
          className="rounded px-1.5 text-sm font-bold text-slate-600 hover:bg-slate-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-teal-600"
        >
          ×
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-auto">{opts.body}</div>
    </div>
  )

  const allStatusesPanel =
    open &&
    cardPanel({
      panelId: id,
      panelTitle: `${title} · all statuses`,
      onClose: () => setOpen(false),
      zClass: 'z-20',
      body: (
        <>
          <ul className="space-y-1">
            {main.map((s) => (
              <Row
                key={s.label}
                s={s}
                total={total}
                showAmountCol={showAmountCol}
                wrapLabel
                className="flex"
                onClick={
                  statusDrilldowns?.[s.label]
                    ? () => {
                        setOpen(false)
                        setDrillLabel(s.label)
                      }
                    : undefined
                }
              />
            ))}
          </ul>
          {anomalies.length > 0 && (
            <div className="mt-1 space-y-1 border-t border-slate-100 pt-1">
              <p className="text-[9px] font-bold uppercase tracking-wider text-slate-500">Anomalies</p>
              <ul className="space-y-1">
                {anomalies.map((s) => (
                  <Row key={s.label} s={s} total={total} showAmountCol={showAmountCol} wrapLabel className="flex" />
                ))}
              </ul>
            </div>
          )}
        </>
      ),
    })

  const drillPanel =
    drill &&
    cardPanel({
      panelTitle: drill.statuses.length > 0 ? `${drill.title} (${fmt(drillTotal)})` : drill.title,
      onClose: () => setDrillLabel(null),
      zClass: 'z-30',
      body:
        drill.statuses.length === 0 ? (
          <p className="text-[10px] text-slate-500">{drill.emptyHint || 'No breakdown available.'}</p>
        ) : (
          <div className="flex flex-col gap-1.5">
            {drill.statuses.length > 4 && (
              <input
                type="search"
                value={drillQuery}
                onChange={(e) => setDrillQuery(e.target.value)}
                placeholder="Filter error message…"
                aria-label="Filter error message"
                className="w-full rounded border border-slate-200 bg-slate-50 px-2 py-0.5 text-[10px] text-slate-800 placeholder:text-slate-400 focus:border-teal-600 focus:bg-white focus:outline-none"
              />
            )}
            {drillFiltered.length === 0 ? (
              <p className="text-[10px] text-slate-500">No messages match &ldquo;{drillQuery}&rdquo;.</p>
            ) : (
              <ul className="space-y-1">
                {drillFiltered.map((s) => (
                  <Row
                    key={s.label}
                    s={s}
                    total={drillTotal || s.count}
                    showAmountCol={drillShowAmount}
                    wrapLabel
                    allowCopy={drill.allowCopy}
                    className="flex"
                  />
                ))}
              </ul>
            )}
          </div>
        ),
    })

  return (
    <div className="relative flex h-full min-h-0 flex-col gap-0.5 overflow-hidden">
      <StatusBar statuses={barStatuses} total={barTotal} showAmounts={showBarAmounts} />
      {/* Status normal boleh ter-clip; grup Anomalies + All statuses tetap terlihat di bawah. */}
      <div className="min-h-0 flex-1 overflow-hidden">
        <ul className="space-y-0.5">
          {main.map((s) => (
            <Row
              key={s.label}
              s={s}
              total={barTotal}
              showAmountCol={showAmountCol}
              className="flex"
              onClick={statusDrilldowns?.[s.label] ? () => setDrillLabel(s.label) : undefined}
            />
          ))}
        </ul>
      </div>
      {anomalies.length > 0 && (
        <div className="shrink-0 space-y-0.5 border-t border-slate-100 pt-1">
          <p className="text-[9px] font-bold uppercase tracking-wider text-slate-500">
            {anomalies.every((s) => s.label.startsWith('Backfill') || s.label.startsWith('Blocked'))
              ? 'Excluded'
              : 'Anomalies'}
          </p>
          <ul className="space-y-0.5">
            {anomalies.map((s) => (
              <Row
                key={s.label}
                s={s}
                total={anomalyTotal || s.count}
                showAmountCol={showAmountCol}
                className="flex"
              />
            ))}
          </ul>
        </div>
      )}
      {statuses.length > 2 && (
        <button
          type="button"
          onClick={() => setOpen(true)}
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-controls={id}
          className="shrink-0 self-start rounded text-[9px] font-semibold leading-3 text-teal-700 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-teal-600"
        >
          All statuses ({statuses.length}) →
        </button>
      )}

      {/* Cover entire ModuleCard (same size); fallback to local absolute if host missing. */}
      {hostEl && allStatusesPanel ? createPortal(allStatusesPanel, hostEl) : allStatusesPanel}
      {hostEl && drillPanel ? createPortal(drillPanel, hostEl) : drillPanel}
    </div>
  )
}
