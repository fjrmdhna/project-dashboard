'use client'

import { useEffect, useId, useMemo, useRef, useState } from 'react'

export type MultiSelectOption = { value: string; label: string }

type Props = {
  label: string
  allLabel: string
  pluralNoun: string
  options: MultiSelectOption[]
  selected: string[]
  onChange: (values: string[]) => void
  searchable?: boolean
  searchPlaceholder?: string
  minWidthClass?: string
}

export function MultiSelectFilter({
  label,
  allLabel,
  pluralNoun,
  options,
  selected,
  onChange,
  searchable = false,
  searchPlaceholder = 'Search…',
  minWidthClass = 'min-w-36',
}: Props) {
  const [open, setOpen] = useState(false)
  const [q, setQ] = useState('')
  const rootRef = useRef<HTMLDivElement>(null)
  const listId = useId()

  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false)
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  const filtered = useMemo(() => {
    if (!searchable) return options
    const s = q.trim().toLowerCase()
    return s ? options.filter((o) => o.label.toLowerCase().includes(s) || o.value.toLowerCase().includes(s)) : options
  }, [options, q, searchable])

  const sel = new Set(selected)
  const toggle = (val: string) =>
    onChange(sel.has(val) ? selected.filter((v) => v !== val) : [...selected, val])
  const names = selected.map((v) => options.find((o) => o.value === v)?.label ?? v)
  const summary =
    selected.length === 0 ? allLabel : names.length <= 2 ? names.join(', ') : `${names.length} ${pluralNoun}`

  return (
    <div ref={rootRef} className="relative">
      <button
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={listId}
        onClick={() => setOpen((o) => !o)}
        className={`flex ${minWidthClass} max-w-[14rem] items-center justify-between gap-2 rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-semibold text-slate-800 shadow-sm hover:border-slate-400 focus-visible:outline focus-visible:outline-2 focus-visible:outline-teal-600`}
      >
        <span className="truncate">
          <span className="mr-1 font-normal text-slate-500">{label}:</span>
          {summary}
        </span>
        <span aria-hidden className="text-slate-500">
          ▾
        </span>
      </button>

      {open && (
        <div
          className={`absolute left-0 z-30 mt-1 ${searchable ? 'w-72' : 'w-48'} rounded-lg border border-slate-200 bg-white p-2 shadow-lg`}
        >
          {searchable && (
            <input
              autoFocus
              type="search"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder={searchPlaceholder}
              aria-label={searchPlaceholder}
              className="mb-2 w-full rounded-md border border-slate-300 px-2.5 py-1.5 text-sm text-slate-900 placeholder:text-slate-500 focus-visible:outline focus-visible:outline-2 focus-visible:outline-teal-600"
            />
          )}
          <div className="flex items-center justify-between text-xs">
            <span className="text-slate-600">{selected.length ? `${selected.length} selected` : allLabel}</span>
            <button
              type="button"
              onClick={() => onChange([])}
              disabled={!selected.length}
              className="font-semibold text-teal-700 hover:underline disabled:text-slate-400 disabled:no-underline"
            >
              Clear
            </button>
          </div>
          <ul
            id={listId}
            role="listbox"
            aria-multiselectable="true"
            aria-label={label}
            className="mt-1 max-h-72 overflow-auto"
          >
            {filtered.length === 0 && <li className="px-2 py-3 text-sm text-slate-500">No option found.</li>}
            {filtered.map((o) => {
              const on = sel.has(o.value)
              return (
                <li key={o.value} role="option" aria-selected={on}>
                  <label className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-sm text-slate-800 hover:bg-slate-50">
                    <input
                      type="checkbox"
                      checked={on}
                      onChange={() => toggle(o.value)}
                      className="h-4 w-4 accent-teal-700"
                    />
                    <span className="truncate" title={o.label}>
                      {o.label}
                    </span>
                  </label>
                </li>
              )
            })}
          </ul>
        </div>
      )}
    </div>
  )
}
