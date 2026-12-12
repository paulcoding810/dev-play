import { describe, expect, it } from 'vitest'
import { categories, matchCategories } from '../categories'

const ids = (query) => matchCategories(query).map(({ id }) => id)

describe('matchCategories', () => {
  it('returns every tool for an empty query', () => {
    expect(ids('  ')).toEqual(categories.map(({ id }) => id))
  })

  it('ranks name matches above keyword matches', () => {
    expect(ids('hex')).toEqual(['number', 'color'])
    expect(ids('decode')).toEqual(['url', 'base64'])
  })

  it('matches ids, names and keywords case-insensitively', () => {
    expect(ids('QR')).toEqual(['qrcode'])
    expect(ids('Generator')).toEqual(['hash'])
    expect(ids('SHA256')).toEqual(['hash'])
  })

  it('returns nothing for an unknown word', () => {
    expect(ids('zzz')).toEqual([])
  })

  it('gives every tool keywords', () => {
    for (const category of categories) expect(category.keywords.length).toBeGreaterThan(0)
  })
})
