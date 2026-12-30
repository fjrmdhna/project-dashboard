export type Tone = 'ok' | 'wait' | 'bad' | 'neutral'

/** Satu baris agregat: vendor × status × hari dibuat (`d` = YYYY-MM-DD; null = tanpa tanggal) × project_type (`p`). `x` hanya Baseline (jumlah site). `a` = nilai IDR. */
export type Row = {
  v: string
  s: string
  t: Tone
  n: number
  d?: string | null
  p?: string
  x?: number
  a?: number
  /** Partial ACK: Rp of sent lines whose latest ACK is SUCCESS. */
  ao?: number
  /** Partial ACK: Rp of sent lines whose latest ACK is not SUCCESS. */
  au?: number
  /** Source status for error detail rows (e.g. 'ACK Error' or 'Partial ACK'). */
  ss?: string
}

export type ModuleKey =
  | 'baseline'
  | 'mps'
  | 'mpsReserved'
  | 'matc'
  | 'siteTransfer'
  | 'fatp'
  | 'patp'
  | 'cac'
  | 'endorsement'
  | 'caf'
  | 'crRelocation'
  | 'cafAction'
  /** Page 2 — Netgear outbound MPS Approved (ack_status on export rows). */
  | 'netgearMpsApproved'
  /** Page 2 — Netgear inbound mps_approved_ack. */
  | 'netgearMpsApprovedAck'
  /** Page 2 — Netgear tagging MOS. */
  | 'netgearTaggingMos'
  /** Page 2 — Netgear tagging GREEN. */
  | 'netgearTaggingGreen'

export type SanitationSnapshot = {
  version: 3
  generatedAt: string
  since: string
  durationMs: number
  vendors: { code: string; name: string }[]
  /** Kamus project type (`id` cocok dengan `Row.p`). Opsional untuk backward-compat snapshot lama. */
  projectTypes?: { id: string; name: string }[]
  /**
   * Opsional: snapshot yang dibuat sebelum fitur GR/Fusion belum memilikinya.
   * `patpGi`/`patpGr`/`patpFa` = progres Fusion per Fully Approved system key.
   * `fatpScope`/`patpScope` = penyebut "of Y" (MPS universe ∩ master_scope_acceptance).
   * Page 2 also uses `netgear*` modules plus existing Fusion funnel modules as first-class cards.
   */
  modules: Record<Exclude<ModuleKey, 'netgearMpsApproved' | 'netgearMpsApprovedAck' | 'netgearTaggingMos' | 'netgearTaggingGreen'>, Row[]> & {
    mpsMaterial?: Row[]
    /** Populasi MPS+Reserved dengan a = service lines only (Rp of-Y CAC). */
    mpsService?: Row[]
    matcGr?: Row[]
    /** Page 2 GR Material — MATC/BABT approved and GREEN Fully Approved. */
    page2MatcGr?: Row[]
    patpGi?: Row[]
    /** Page 2 GI Material — PATP/BAUT approved, including punchlist, plus send gates. */
    page2Gi?: Row[]
    patpGr?: Row[]
    patpFa?: Row[]
    cacGr?: Row[]
    cacFa?: Row[]
    /** Page 2 Fixed Asset — PATP ∪ CAC Fully Approved, merged INTPPM-002 lines, full MPS Rp. */
    fusionFa?: Row[]
    /** Page 2 GR Service — PATP ∪ CAC Fully Approved, merged INTINV-005 service lines, MPS service Rp. */
    fusionGr?: Row[]
    /** Page 2 GR Service Not Sent — reason breakdown (mutually exclusive labels). */
    fusionGrNotSent?: Row[]
    fatpScope?: Row[]
    patpScope?: Row[]
    /** Page 2 Netgear — optional until snapshot refresh includes them. */
    netgearMpsApproved?: Row[]
    netgearMpsApprovedAck?: Row[]
    netgearTaggingMos?: Row[]
    netgearTaggingGreen?: Row[]
    /** Error message breakdowns (optional until snapshot refresh includes them). */
    netgearMpsApprovedErrors?: Row[]
    page2MatcGrErrors?: Row[]
    siteTransferErrors?: Row[]
    page2GiErrors?: Row[]
    fusionGrErrors?: Row[]
    fusionFaErrors?: Row[]
  }
}

export type SanitationApiResponse = {
  snapshot: SanitationSnapshot | null
  stale: boolean
  ageMinutes: number | null
  error?: string
}

/** Snapshot dianggap stale jika lebih tua dari ini (job berjalan per jam). */
export const STALE_AFTER_MINUTES = 150

/** Modul yang dihitung pada KEY FACT (urutan = tampilan card). */
export const CORE_MODULES: ModuleKey[] = [
  'mps',
  'baseline',
  'caf',
  'crRelocation',
  'matc',
  'siteTransfer',
  'patp',
  'fatp',
  'endorsement',
  'cac',
]
