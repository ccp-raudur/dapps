import type { EntityInventory } from '@evefrontier/dapp-kit'
import { describe, expect, it } from 'vitest'
import { diffUnits, itemUnits, snapshotUnits, totalsByType } from './inventory'

// Shape read from a real DEV creation: 592 units, 9 decimals, 311526 nano-m³ each
const inv = (qty: string): EntityInventory => ({
  componentId: '1',
  name: null,
  typeId: '98662',
  capacity: '260100000000',
  used: '184423392',
  items: [
    {
      typeId: '96715',
      variantId: '172',
      quantity: qty,
      volume: '311526',
      decimals: 9,
    },
  ],
})

describe('inventory', () => {
  it('reads units with decimals', () => {
    expect(itemUnits(inv('592000000000').items[0])).toBe(592)
  })
  it('totals volume per type in m³, matching the used volume', () => {
    const [t] = totalsByType([inv('592000000000')])
    expect(t.units).toBe(592)
    expect(t.m3).toBeCloseTo(0.184423392, 9)
  })
  it('finds what changed, including a stack that left', () => {
    const a = snapshotUnits([inv('592000000000')])
    const b = snapshotUnits([inv('590000000000')])
    expect([...diffUnits(a, b)]).toEqual([['1:96715:172', -2]])
    expect([...diffUnits(a, new Map())]).toEqual([['1:96715:172', -592]])
  })
})
