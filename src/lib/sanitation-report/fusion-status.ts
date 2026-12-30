/** Old Fusion snapshot labels, shown with the PMIS names until the next snapshot. */
const FUSION_STATUS_ALIAS: Record<string, string> = {
  'Not Sent': 'Generating',
  'ACK Error': 'Error',
  'Partial ACK': 'Partial Success',
}

export const FUSION_SENT_STATUSES = new Set([
  'ACK Success',
  'Waiting ACK',
  'Error',
  'ACK Error',
  'GR selesai di SAP',
])

export function fusionDisplayStatus(label: string): string {
  return FUSION_STATUS_ALIAS[label] ?? label
}

export function fusionErrorSourceStatuses(label: string): string[] {
  if (label === 'Error' || label === 'ACK Error') return ['Error', 'ACK Error']
  if (label === 'Partial Success' || label === 'Partial ACK') return ['Partial Success', 'Partial ACK']
  return [label]
}

export function remapFusionStatuses<T extends { label: string; count: number; amount?: number; successAmount?: number; otherAmount?: number }>(
  statuses: T[],
): T[] {
  const map = new Map<string, T>()
  for (const status of statuses) {
    const label = fusionDisplayStatus(status.label)
    const current = map.get(label)
    if (!current) {
      map.set(label, { ...status, label })
      continue
    }
    current.count += status.count
    if (status.amount !== undefined) current.amount = (current.amount ?? 0) + status.amount
    if (status.successAmount !== undefined) current.successAmount = (current.successAmount ?? 0) + status.successAmount
    if (status.otherAmount !== undefined) current.otherAmount = (current.otherAmount ?? 0) + status.otherAmount
  }
  return [...map.values()]
}
