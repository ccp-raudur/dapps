// Pure grid logic: sums, the shed plan and the rules engine.
// Ported from frontier-dev-client internal/gridconsole (shed.go, rules.go, grid.go).
import type { fetchProjectedSnapshot } from '@evefrontier/dapp-kit'

export type ProjectedSnapshot = Awaited<
  ReturnType<typeof fetchProjectedSnapshot>
>

/** Chain values are fixed point, scaled by 1e9. */
export const SCALE = 1_000_000_000n

export const toNumber = (v: bigint): number => Number(v) / 1e9

export type SwitchTarget = 'main' | 'generator' | 'fuelBay' | 'module'

/** One chain write, as the console plans it. */
export type Action =
  | { kind: 'switch'; target: SwitchTarget; componentId?: string; on: boolean }
  | { kind: 'fuelType'; componentId: string; fuelType: string }
  | { kind: 'priority'; componentId: string; priority: string }

export interface ModuleRow {
  id: string
  powerReq: bigint
  firm: boolean
  desiredOn: boolean
  drawMw: bigint
  status: string
  chainPriority: bigint
}

export interface GridSummary {
  on: boolean
  supplyMw: bigint
  demandMw: bigint
  usedMw: bigint
  headroomMw: bigint
  firmHeadroomMw: bigint
  /** Earliest pool run-out on the chain clock, ms; null when nothing burns */
  runOutMs: number | null
  /** Fuel left across pools, in units */
  fuelUnits: bigint
  /** Fuel the online bays can hold, in units */
  fuelCapacityUnits: bigint
  tripped: boolean
  modules: ModuleRow[]
}

export function summarize(s: ProjectedSnapshot): GridSummary {
  let supply = 0n
  for (const g of s.generators) if (g.online) supply += g.outputMw
  const modules: ModuleRow[] = s.modules.map((m) => ({
    id: m.moduleId.toString(),
    powerReq: m.powerReq,
    firm: m.drawKind === 'firm',
    desiredOn: m.desiredOnline,
    drawMw: m.drawMw,
    status: m.status,
    chainPriority: m.priority,
  }))
  let demand = 0n
  let firmDemand = 0n
  for (const m of modules) {
    if (!m.desiredOn) continue
    demand += m.powerReq
    if (m.firm) firmDemand += m.powerReq
  }
  let runOut: number | null = null
  for (const p of s.pools) {
    if (p.runOutMs == null) continue
    const ms = Number(p.runOutMs)
    if (runOut == null || ms < runOut) runOut = ms
  }
  let fuel = 0n
  for (const p of s.pools) fuel += p.quantity
  let cap = 0n
  for (const b of s.bays) {
    if (b.unitVolume > 0n) cap += (b.capacity * SCALE) / b.unitVolume
  }
  const tripped =
    !s.on &&
    s.generators.some((g) => g.online) &&
    modules.some((m) => m.desiredOn)
  return {
    on: s.on,
    supplyMw: supply,
    demandMw: demand,
    usedMw: s.usedMw,
    headroomMw: supply - demand,
    firmHeadroomMw: supply - firmDemand,
    runOutMs: runOut,
    fuelUnits: fuel,
    fuelCapacityUnits: cap,
    tripped,
    modules,
  }
}

export interface ShedSettings {
  /**
   * Module ids, highest priority first; modules not listed are never shed.
   * Empty: see shedOrder (non-Firm modules, smallest first).
   */
  priorities: string[]
  /** Also shed until the fuel lasts at least this many minutes; 0 = off */
  minFuelMinutes: number
  /** Count only Firm modules against the headroom */
  firmOnly: boolean
}

/**
 * Which modules to switch off, lowest priority first, so the grid fits its
 * supply and (optionally) the fuel lasts long enough.
 */
/**
 * The shed order to use, highest priority (kept longest) first. With no order
 * set, non-Firm modules only, biggest kept longest, so the smallest go first.
 * Firm modules are shed only when the owner lists them.
 */
export function shedOrder(g: GridSummary, priorities: string[]): string[] {
  if (priorities.length) return priorities
  return g.modules
    .filter((m) => !m.firm)
    .sort((a, b) =>
      a.powerReq < b.powerReq ? 1 : a.powerReq > b.powerReq ? -1 : 0,
    )
    .map((m) => m.id)
}

export function planShed(
  g: GridSummary,
  set: ShedSettings,
  nowMs: number,
): string[] {
  const byId = new Map(g.modules.map((m) => [m.id, m]))
  const order = [...shedOrder(g, set.priorities)]
    .reverse()
    .map((id) => byId.get(id))
    .filter((m): m is ModuleRow => !!m && m.desiredOn && m.powerReq > 0n)
  const out: string[] = []
  let headroom = set.firmOnly ? g.firmHeadroomMw : g.headroomMw
  let i = 0
  while (headroom < 0n && i < order.length) {
    const m = order[i++]
    if (set.firmOnly && !m.firm) continue
    out.push(m.id)
    headroom += m.powerReq
  }
  if (set.minFuelMinutes > 0 && g.runOutMs != null && g.usedMw > 0n) {
    const leftMin = Math.max(0, (g.runOutMs - nowMs) / 60_000)
    let load = Number(g.usedMw)
    for (const id of out) load -= Number(byId.get(id)?.drawMw ?? 0n)
    const used = Number(g.usedMw)
    const estimate = () => (load <= 0 ? Infinity : (leftMin * used) / load)
    while (estimate() < set.minFuelMinutes && i < order.length) {
      const m = order[i++]
      if (m.drawMw <= 0n) continue
      out.push(m.id)
      load -= Number(m.drawMw)
    }
  }
  return out
}

export type Condition =
  | { kind: 'fuelBelow'; minutes: number }
  | { kind: 'headroomBelow'; mw: number; firmOnly: boolean }
  | { kind: 'gridTripped' }
  | { kind: 'timeWindow'; from: string; to: string }

export type RuleAction = Action | { kind: 'shed' }

export interface Rule {
  id: string
  name: string
  enabled: boolean
  conditions: Condition[]
  actions: RuleAction[]
  cooldownSec: number
}

const minutesOf = (hhmm: string): number => {
  const [h, m] = hhmm.split(':').map(Number)
  return (h || 0) * 60 + (m || 0)
}

export function conditionHolds(
  c: Condition,
  g: GridSummary,
  now: Date,
): boolean {
  switch (c.kind) {
    case 'fuelBelow':
      return (
        g.runOutMs != null && (g.runOutMs - now.getTime()) / 60_000 < c.minutes
      )
    case 'headroomBelow': {
      const h = toNumber(c.firmOnly ? g.firmHeadroomMw : g.headroomMw)
      return h < c.mw
    }
    case 'gridTripped':
      return g.tripped
    case 'timeWindow': {
      const t = now.getUTCHours() * 60 + now.getUTCMinutes()
      const a = minutesOf(c.from)
      const b = minutesOf(c.to)
      return a <= b ? t >= a && t < b : t >= a || t < b
    }
  }
}

/** True when the action would change nothing on the grid as it stands. */
export function alreadyDone(a: Action, s: ProjectedSnapshot): boolean {
  if (a.kind === 'switch') {
    if (a.target === 'main') return s.on === a.on
    const id = a.componentId
    if (a.target === 'generator')
      return s.generators.some(
        (g) => g.generatorId.toString() === id && g.online === a.on,
      )
    if (a.target === 'fuelBay')
      return s.bays.some(
        (b) => b.fuelBayId.toString() === id && b.online === a.on,
      )
    return s.modules.some(
      (m) => m.moduleId.toString() === id && m.desiredOnline === a.on,
    )
  }
  if (a.kind === 'fuelType')
    return s.generators.some(
      (g) =>
        g.generatorId.toString() === a.componentId &&
        g.fuelType.toString() === a.fuelType,
    )
  return s.modules.some(
    (m) =>
      m.moduleId.toString() === a.componentId &&
      m.priority.toString() === a.priority,
  )
}

/**
 * The actions to run now for one rule, or null when it should not fire:
 * disabled, a condition fails, still cooling down, or nothing would change.
 */
export function ruleActions(
  r: Rule,
  s: ProjectedSnapshot,
  g: GridSummary,
  shed: ShedSettings,
  now: Date,
  lastFiredMs: number | undefined,
): Action[] | null {
  if (!r.enabled || r.conditions.length === 0) return null
  if (
    lastFiredMs != null &&
    now.getTime() - lastFiredMs < (r.cooldownSec || 60) * 1000
  )
    return null
  if (!r.conditions.every((c) => conditionHolds(c, g, now))) return null
  // A rule that watches fuel sheds until the fuel lasts that long, not only
  // until demand fits supply.
  const fuelTarget = Math.max(
    shed.minFuelMinutes,
    ...r.conditions.map((c) => (c.kind === 'fuelBelow' ? c.minutes : 0)),
  )
  const shedSet = { ...shed, minFuelMinutes: fuelTarget }
  const out: Action[] = []
  for (const a of r.actions) {
    if (a.kind === 'shed') {
      for (const id of planShed(g, shedSet, now.getTime()))
        out.push({
          kind: 'switch',
          target: 'module',
          componentId: id,
          on: false,
        })
    } else if (!alreadyDone(a, s)) out.push(a)
  }
  return out.length ? out : null
}

/** After a failed run, try again this soon at the earliest. */
export const RETRY_AFTER_FAIL_MS = 60_000

/**
 * The "last fired" time to record after a rule ran. A full success starts the
 * cooldown; a failure lets the rule try again after RETRY_AFTER_FAIL_MS (or
 * its cooldown, if shorter), so one refusal neither blocks it for the whole
 * cooldown nor asks the wallet every tick.
 */
export function firedAt(
  ok: boolean,
  cooldownSec: number,
  nowMs: number,
): number {
  if (ok) return nowMs
  const cooldownMs = (cooldownSec || 60) * 1000
  return nowMs - Math.max(0, cooldownMs - RETRY_AFTER_FAIL_MS)
}
