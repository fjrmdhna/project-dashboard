import { describe, expect, it } from 'vitest'
import { excelDateToISO } from './upload-gateway-utils'

describe('excelDateToISO', () => {
  it('parses Excel serial strings from raw:false without making a five-digit year', () => {
    expect(excelDateToISO('46185')).toBe(excelDateToISO(46185))
    expect(excelDateToISO('46129')).toBe(excelDateToISO(46129))
  })
  it('keeps formatted dates and rejects out-of-range serials', () => {
    expect(excelDateToISO('2026-06-12')).toBe('2026-06-12T00:00:00.000Z')
    expect(excelDateToISO('999999999')).toBeNull()
  })
})
