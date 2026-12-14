// Inventory tab: every inventory on the creation, live as the chain changes.
import {
  type EntityInventory,
  getDatahubGameInfo,
  typeNamesFrom,
  useSmartObject,
} from '@evefrontier/dapp-kit'
import { useQueries } from '@tanstack/react-query'
import { useEffect, useMemo, useRef, useState } from 'react'
import {
  diffUnits,
  itemKey,
  itemUnits,
  m3,
  snapshotUnits,
  totalsByType,
} from './inventory'

/** How long a change stays highlighted */
const SHOW_CHANGE_MS = 60_000

const num = (n: number, digits = 2) =>
  n.toLocaleString(undefined, { maximumFractionDigits: digits })

function ago(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s} s ago`
  const m = Math.floor(s / 60)
  return m < 60 ? `${m} min ago` : `${Math.floor(m / 60)} h ${m % 60} min ago`
}

export function InventoryView() {
  const { entity, updateTransport, refetch } = useSmartObject()
  const inventories: EntityInventory[] = entity?.inventories ?? []

  // Item names from Datahub, where the tenant has one; ids otherwise
  const typeIds = useMemo(
    () => [
      ...new Set(inventories.flatMap((i) => i.items.map((x) => x.typeId))),
    ],
    [inventories],
  )
  const infos = useQueries({
    queries: typeIds.map((id) => ({
      queryKey: ['grid-ops', 'type', id],
      queryFn: () => getDatahubGameInfo(Number(id)),
      staleTime: Number.POSITIVE_INFINITY,
      retry: false,
    })),
  })
  const names = typeNamesFrom(
    typeIds,
    infos.map((q) => q.data),
  )
  const nameOf = (id: string) => names[id] ?? `Type ${id}`

  // What changed since the last read, and when
  const sig = JSON.stringify(inventories)
  const prev = useRef<Map<string, number> | null>(null)
  const [changes, setChanges] = useState<
    Map<string, { d: number; at: number }>
  >(new Map())
  const [lastChange, setLastChange] = useState<number | null>(null)
  useEffect(() => {
    const now = snapshotUnits(inventories)
    if (prev.current) {
      const d = diffUnits(prev.current, now)
      if (d.size) {
        const at = Date.now()
        setChanges((old) => {
          const next = new Map(old)
          for (const [k, v] of d)
            next.set(k, { d: (next.get(k)?.d ?? 0) + v, at })
          return next
        })
        setLastChange(at)
      }
    }
    prev.current = now
  }, [sig])
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [])
  const recent = (k: string) => {
    const c = changes.get(k)
    return c && now - c.at < SHOW_CHANGE_MS ? c.d : 0
  }

  const cap = inventories.reduce((a, i) => a + m3(i.capacity), 0)
  const used = inventories.reduce((a, i) => a + m3(i.used), 0)
  const totals = totalsByType(inventories)

  return (
    <>
      <section className="panel">
        <div className="row between">
          <h2>Inventory</h2>
          <span className="small">
            <span
              className={
                updateTransport === 'subscription' ? 'live-dot' : 'muted'
              }
            >
              {updateTransport === 'subscription' ? 'Live' : 'Polling'}
            </span>
            <span className="muted">
              {' · '}
              {lastChange
                ? `last change ${ago(now - lastChange)}`
                : 'no change since opened'}
            </span>{' '}
            <button type="button" onClick={() => refetch()}>
              Refresh
            </button>
          </span>
        </div>
        {inventories.length === 0 ? (
          <p className="muted">This creation has no inventory.</p>
        ) : (
          <>
            <div className="bar-label">
              <span>
                {inventories.length}{' '}
                {inventories.length === 1 ? 'inventory' : 'inventories'} ·{' '}
                {totals.length} item {totals.length === 1 ? 'type' : 'types'}
              </span>
              <span>
                {num(used, 3)} of {num(cap, 1)} m³ used (
                {cap ? num((used / cap) * 100, 1) : 0}%)
              </span>
            </div>
            <div className="bar">
              <div
                style={{
                  width: `${cap ? Math.min(100, (used / cap) * 100) : 0}%`,
                }}
              />
            </div>
            {totals.length > 0 && (
              <table className="inv">
                <thead>
                  <tr>
                    <th>All inventories</th>
                    <th className="num">Units</th>
                    <th className="num">m³</th>
                  </tr>
                </thead>
                <tbody>
                  {totals.map((t) => (
                    <tr key={t.typeId}>
                      <td>{nameOf(t.typeId)}</td>
                      <td className="num">{num(t.units)}</td>
                      <td className="num">{num(t.m3, 3)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </>
        )}
      </section>

      <div className="cards">
        {inventories.map((inv) => {
          const c = m3(inv.capacity)
          const u = m3(inv.used)
          return (
            <div className="card" key={inv.componentId}>
              <div className="card-head">
                <span>{inv.name ?? `Inventory ${inv.componentId}`}</span>
                <span className="muted small">kind {inv.typeId}</span>
              </div>
              <div className="bar-label">
                <span>
                  {num(u, 3)} of {num(c, 1)} m³
                </span>
                <span>{c ? num((u / c) * 100, 1) : 0}%</span>
              </div>
              <div className="bar">
                <div
                  style={{ width: `${c ? Math.min(100, (u / c) * 100) : 0}%` }}
                />
              </div>
              {inv.items.length === 0 ? (
                <span className="muted small">Empty</span>
              ) : (
                <table className="inv">
                  <tbody>
                    {inv.items.map((item) => {
                      const k = itemKey(inv.componentId, item)
                      const d = recent(k)
                      return (
                        <tr key={k} className={d ? 'changed' : undefined}>
                          <td>
                            {nameOf(item.typeId)}
                            {item.variantId && (
                              <span className="muted small">
                                {' '}
                                v{item.variantId}
                              </span>
                            )}
                          </td>
                          <td className="num">
                            {num(itemUnits(item))}
                            {d !== 0 && (
                              <span className={d > 0 ? 'up' : 'down'}>
                                {' '}
                                {d > 0 ? '+' : ''}
                                {num(d)}
                              </span>
                            )}
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              )}
            </div>
          )
        })}
      </div>
    </>
  )
}
