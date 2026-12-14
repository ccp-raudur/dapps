import { describe, expect, it } from 'vitest'
import {
  conditionHolds,
  firedAt,
  type ProjectedSnapshot,
  planShed,
  type Rule,
  ruleActions,
  shedOrder,
  summarize,
} from './grid'

const B = 1_000_000_000n
const fuel = {
  fuelType: 1n,
  quantity: 100n * B,
  impulse: 0n,
  containmentBurden: 0n,
  volatility: 0n,
  thermalInefficiency: 0n,
  unitVolume: B,
}

function snap(over: Partial<ProjectedSnapshot> = {}): ProjectedSnapshot {
  return {
    on: true,
    capacityMw: 100n * B,
    usedMw: 90n * B,
    pools: [{ poolFuelType: 1n, runOutMs: 3_600_000n, burnRate: B, ...fuel }],
    bays: [
      {
        fuelBayId: 20n,
        capacity: 200n * B,
        containmentRating: 0n,
        online: true,
        ...fuel,
      },
    ],
    generators: [
      {
        generatorId: 10n,
        fuelType: 1n,
        selectableFuelTypes: [1n],
        maxOutputMw: 100n * B,
        impulseLimit: 0n,
        volatilityLimit: 0n,
        online: true,
        status: 'online',
        outputMw: 100n * B,
      },
    ],
    modules: [
      {
        moduleId: 1n,
        powerReq: 60n * B,
        drawKind: 'firm',
        priority: 0n,
        lineLoss: 0n,
        desiredOnline: true,
        drawMw: 60n * B,
        status: 'online',
      },
      {
        moduleId: 2n,
        powerReq: 30n * B,
        drawKind: 'elastic',
        priority: 0n,
        lineLoss: 0n,
        desiredOnline: true,
        drawMw: 30n * B,
        status: 'online',
      },
      {
        moduleId: 3n,
        powerReq: 30n * B,
        drawKind: 'firm',
        priority: 0n,
        lineLoss: 0n,
        desiredOnline: true,
        drawMw: 0n,
        status: 'noPower',
      },
    ],
    stashed: [],
    ...over,
  } as ProjectedSnapshot
}

describe('summarize', () => {
  it('sums supply, demand and headroom', () => {
    const g = summarize(snap())
    expect(g.supplyMw).toBe(100n * B)
    expect(g.demandMw).toBe(120n * B)
    expect(g.headroomMw).toBe(-20n * B)
    expect(g.firmHeadroomMw).toBe(10n * B)
    expect(g.runOutMs).toBe(3_600_000)
    expect(g.fuelCapacityUnits).toBe(200n * B)
    expect(g.tripped).toBe(false)
  })
  it('calls an off grid with load and an online generator tripped', () => {
    expect(summarize(snap({ on: false })).tripped).toBe(true)
  })
})

describe('planShed', () => {
  it('sheds lowest priority first until headroom is not negative', () => {
    const g = summarize(snap())
    expect(
      planShed(
        g,
        { priorities: ['1', '3', '2'], minFuelMinutes: 0, firmOnly: false },
        0,
      ),
    ).toEqual(['2'])
  })
  it('never sheds modules missing from the order', () => {
    const g = summarize(snap())
    expect(
      planShed(g, { priorities: ['1'], minFuelMinutes: 0, firmOnly: false }, 0),
    ).toEqual(['1'])
  })
  it('with no order, sheds non-Firm modules only, smallest first', () => {
    const g = summarize(snap())
    expect(shedOrder(g, [])).toEqual(['2'])
    expect(
      planShed(g, { priorities: [], minFuelMinutes: 0, firmOnly: false }, 0),
    ).toEqual(['2'])
  })
  it('with firm only, counts and sheds firm modules only', () => {
    const g = summarize(snap())
    // firm headroom is +10, nothing to do
    expect(
      planShed(
        g,
        { priorities: ['1', '2', '3'], minFuelMinutes: 0, firmOnly: true },
        0,
      ),
    ).toEqual([])
  })
  it('sheds drawing modules until the fuel lasts long enough', () => {
    const g = summarize(snap({ modules: snap().modules.slice(0, 2) }))
    // 60 min left at 90 MW. Shedding module 2 (30 MW) gives 60*90/60 = 90 min.
    expect(
      planShed(
        g,
        { priorities: ['1', '2'], minFuelMinutes: 80, firmOnly: false },
        0,
      ),
    ).toEqual(['2'])
  })
})

describe('rules', () => {
  const g = summarize(snap())
  const rule: Rule = {
    id: 'r',
    name: 'r',
    enabled: true,
    conditions: [{ kind: 'fuelBelow', minutes: 90 }],
    actions: [
      { kind: 'switch', target: 'module', componentId: '2', on: false },
    ],
    cooldownSec: 60,
  }
  const shed = { priorities: [], minFuelMinutes: 0, firmOnly: false }
  it('fires when every condition holds', () => {
    expect(ruleActions(rule, snap(), g, shed, new Date(0), undefined)).toEqual(
      rule.actions,
    )
  })
  it('waits for its cooldown', () => {
    expect(ruleActions(rule, snap(), g, shed, new Date(30_000), 0)).toBeNull()
  })
  it('drops actions that would change nothing', () => {
    const r = {
      ...rule,
      actions: [{ kind: 'switch' as const, target: 'main' as const, on: true }],
    }
    expect(ruleActions(r, snap(), g, shed, new Date(0), undefined)).toBeNull()
  })
  it('a low fuel rule sheds for fuel even when supply covers demand', () => {
    // two modules: 90 MW used of 100, 60 min of fuel left
    const s = snap({ modules: snap().modules.slice(0, 2) })
    const g2 = summarize(s)
    expect(g2.headroomMw > 0n).toBe(true)
    const r: Rule = {
      ...rule,
      conditions: [{ kind: 'fuelBelow', minutes: 80 }],
      actions: [{ kind: 'shed' }],
    }
    expect(ruleActions(r, s, g2, shed, new Date(0), undefined)).toEqual([
      { kind: 'switch', target: 'module', componentId: '2', on: false },
    ])
  })
  it('handles a time window across midnight', () => {
    const c = { kind: 'timeWindow' as const, from: '22:00', to: '06:00' }
    expect(conditionHolds(c, g, new Date('2026-12-14T23:30:00Z'))).toBe(true)
    expect(conditionHolds(c, g, new Date('2026-12-14T12:00:00Z'))).toBe(false)
  })
})

describe('firedAt', () => {
  it('starts the cooldown only on success', () => {
    expect(firedAt(true, 300, 1_000_000)).toBe(1_000_000)
  })
  it('retries a failed rule after 60 s, not after its whole cooldown', () => {
    const t = firedAt(false, 300, 1_000_000)
    // ruleActions waits cooldown (300 s) from t: so it may fire again at t + 300 s = now + 60 s
    expect(t + 300_000 - 1_000_000).toBe(60_000)
  })
  it('keeps a short cooldown as it is', () => {
    expect(firedAt(false, 30, 1_000_000)).toBe(1_000_000)
  })
})
