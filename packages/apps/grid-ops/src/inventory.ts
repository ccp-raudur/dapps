// Pure helpers for the Inventory view: units, volumes and what changed.
import type {
  EntityInventory,
  EntityInventoryItem,
} from '@evefrontier/dapp-kit'

/** Volumes on chain are nano-m³ (10^9 per m³) */
const NANO = 1e9

/** Units of an item: the raw quantity over 10^decimals */
export function itemUnits(item: EntityInventoryItem): number {
  const d = item.decimals ?? 0
  return Number(item.quantity) / 10 ** d
}

export const m3 = (raw: string | number): number => Number(raw) / NANO

/** One key per item stack, so changes can be matched between reads */
export const itemKey = (inv: string, item: EntityInventoryItem): string =>
  `${inv}:${item.typeId}:${item.variantId ?? ''}`

/** Units per item stack across every inventory */
export function snapshotUnits(
  inventories: EntityInventory[],
): Map<string, number> {
  const out = new Map<string, number>()
  for (const inv of inventories)
    for (const item of inv.items)
      out.set(itemKey(inv.componentId, item), itemUnits(item))
  return out
}

/** Change in units per stack from `before` to `after`; stacks that left show as negative */
export function diffUnits(
  before: Map<string, number>,
  after: Map<string, number>,
): Map<string, number> {
  const out = new Map<string, number>()
  for (const [k, v] of after) {
    const d = v - (before.get(k) ?? 0)
    if (d !== 0) out.set(k, d)
  }
  for (const [k, v] of before) if (!after.has(k)) out.set(k, -v)
  return out
}

/** Totals by item type across every inventory, biggest first */
export function totalsByType(
  inventories: EntityInventory[],
): { typeId: string; units: number; m3: number }[] {
  const byType = new Map<string, { units: number; m3: number }>()
  for (const inv of inventories)
    for (const item of inv.items) {
      const u = itemUnits(item)
      const t = byType.get(item.typeId) ?? { units: 0, m3: 0 }
      t.units += u
      t.m3 += m3(Number(item.volume) * u)
      byType.set(item.typeId, t)
    }
  return [...byType.entries()]
    .map(([typeId, t]) => ({ typeId, ...t }))
    .sort((a, b) => b.m3 - a.m3 || b.units - a.units)
}
