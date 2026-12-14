import {
  fetchProjectedSnapshot,
  useConnection,
  useSmartObject,
} from '@evefrontier/dapp-kit'
import { useCurrentClient, useDAppKit } from '@mysten/dapp-kit-react'
import { useQuery } from '@tanstack/react-query'
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from 'react'
import { buildOwnerTx, describe, resolveOwnerPath, suiBalance } from './chain'
import { FlowsPanel } from './FlowEditor'
import { buildSaveFlowsTx, loadFlows } from './flowStore'
import { compileDoc, EMPTY_DOC, type FlowDoc } from './flows'
import {
  type Action,
  type Condition,
  firedAt,
  type GridSummary,
  type ProjectedSnapshot,
  planShed,
  type Rule,
  type RuleAction,
  ruleActions,
  shedOrder,
  summarize,
  toNumber,
} from './grid'
import { InventoryView } from './InventoryView'
import {
  type LogEntry,
  loadLog,
  loadPrefs,
  type Prefs,
  saveLog,
  savePrefs,
} from './prefs'

const AUTO_EVERY_MS = 20_000
const MIST = 1e9

const mw = (v: bigint) => {
  const n = toNumber(v)
  return `${n.toFixed(Math.abs(n) < 10 ? 2 : 1)} MW`
}
const units = (v: bigint) =>
  toNumber(v).toLocaleString(undefined, { maximumFractionDigits: 1 })

function fmtLeft(ms: number): string {
  if (ms <= 0) return 'now'
  const m = Math.floor(ms / 60_000)
  if (m < 60) return `${m} min`
  const h = Math.floor(m / 60)
  return h < 48 ? `${h} h ${m % 60} min` : `${Math.floor(h / 24)} d ${h % 24} h`
}

const explorer = (digest: string) => `https://suiscan.xyz/testnet/tx/${digest}`

type View = 'grid' | 'inventory'
const ViewContext = createContext<{
  view: View
  setView: (v: View) => void
}>({ view: 'grid', setView: () => {} })

function readView(): View {
  return new URLSearchParams(window.location.search).get('view') === 'inventory'
    ? 'inventory'
    : 'grid'
}

/** Grid and Inventory tabs; the tab is kept in the URL (?view=inventory) */
export default function Root() {
  const [view, setViewState] = useState<View>(readView)
  const setView = (v: View) => {
    const url = new URL(window.location.href)
    if (v === 'grid') url.searchParams.delete('view')
    else url.searchParams.set('view', v)
    window.history.replaceState(null, '', url)
    setViewState(v)
  }
  return (
    <ViewContext.Provider value={{ view, setView }}>
      {view === 'inventory' ? <InventoryApp /> : <App />}
    </ViewContext.Provider>
  )
}

function InventoryApp() {
  const { entity, loading, error } = useSmartObject()
  if (loading && !entity)
    return (
      <Shell>
        <p className="muted">Loading the creation…</p>
      </Shell>
    )
  if (error || !entity)
    return (
      <Shell>
        <p className="warn">
          {error ??
            'No creation selected. Open this from a creation, or add ?itemId=…&tenant=… to the URL.'}
        </p>
      </Shell>
    )
  return (
    <Shell title={entity.metadata?.name || `Creation ${entity.key.id}`}>
      <InventoryView />
    </Shell>
  )
}

function App() {
  const { entity, entityOwner, tenant, loading, error } = useSmartObject()
  const { isConnected, walletAddress, handleConnect } = useConnection()
  const client = useCurrentClient()
  const dAppKit = useDAppKit()

  const creationId = entity?.id ?? null
  const [prefs, setPrefsState] = useState<Prefs | null>(null)
  const [log, setLog] = useState<LogEntry[]>([])
  const [busy, setBusy] = useState<string | null>(null)
  const [toast, setToast] = useState<{
    ok: boolean
    text: string
    digest?: string
  } | null>(null)
  const [now, setNow] = useState(Date.now())
  const lastFired = useRef<Record<string, number>>({})
  const running = useRef(false)

  useEffect(() => {
    if (!creationId) return
    setPrefsState(loadPrefs(tenant, creationId))
    setLog(loadLog(tenant, creationId))
  }, [tenant, creationId])

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [])

  const setPrefs = (p: Prefs) => {
    setPrefsState(p)
    if (creationId) savePrefs(tenant, creationId, p)
  }

  const snap = useQuery({
    queryKey: ['grid-ops', 'snapshot', creationId, tenant],
    enabled: !!creationId && !!entity?.powerGrid,
    queryFn: () => fetchProjectedSnapshot(client, creationId as string, tenant),
    refetchInterval: AUTO_EVERY_MS,
  })

  const owner = useQuery({
    queryKey: [
      'grid-ops',
      'owner',
      walletAddress,
      creationId,
      entityOwner?.holder,
    ],
    enabled: !!walletAddress && !!entity && !!entityOwner,
    queryFn: () =>
      resolveOwnerPath({
        wallet: walletAddress as string,
        creationCap: entity?.accessCapId ?? null,
        capHolder: entityOwner?.holder ?? null,
        holderKind: entityOwner?.kind ?? 'none',
        tenant,
      }),
  })

  const gas = useQuery({
    queryKey: ['grid-ops', 'gas', walletAddress],
    enabled: !!walletAddress,
    queryFn: () => suiBalance(walletAddress as string),
    refetchInterval: 60_000,
  })

  // Flows: the creation's saved copy on chain, plus a local draft of edits
  const chainFlows = useQuery({
    queryKey: ['grid-ops', 'flows', creationId],
    enabled: !!creationId,
    queryFn: () => loadFlows(client, creationId as string),
  })
  const [doc, setDocState] = useState<FlowDoc>(EMPTY_DOC)
  const [dirty, setDirty] = useState(false)
  const [savingFlows, setSavingFlows] = useState(false)
  // Bumped whenever the doc is replaced from outside the editor (load, revert)
  const [flowsEpoch, setFlowsEpoch] = useState(0)
  const draftKey = creationId
    ? `grid-ops:${tenant}:${creationId}:flowsDraft`
    : null
  useEffect(() => {
    if (!draftKey || !chainFlows.isSuccess) return
    const base = chainFlows.data
    try {
      const raw = localStorage.getItem(draftKey)
      if (raw) {
        const d = JSON.parse(raw) as { baseRevision: number; doc: FlowDoc }
        if (d.baseRevision === base.revision) {
          setDocState(d.doc)
          setDirty(true)
          setFlowsEpoch((e) => e + 1)
          return
        }
      }
    } catch {
      // ignore a broken draft
    }
    setDocState(base.doc ?? EMPTY_DOC)
    setDirty(false)
    setFlowsEpoch((e) => e + 1)
  }, [draftKey, chainFlows.isSuccess, chainFlows.data?.revision])
  const setDoc = (d: FlowDoc) => {
    setDocState(d)
    setDirty(true)
    if (draftKey)
      localStorage.setItem(
        draftKey,
        JSON.stringify({
          baseRevision: chainFlows.data?.revision ?? 0,
          doc: d,
        }),
      )
  }
  const revertFlows = () => {
    if (draftKey) localStorage.removeItem(draftKey)
    setDocState(chainFlows.data?.doc ?? EMPTY_DOC)
    setDirty(false)
    setFlowsEpoch((e) => e + 1)
  }

  const addLog = useCallback(
    (e: LogEntry) => {
      if (!creationId) return
      setLog((prev) => {
        const next = [e, ...prev].slice(0, 200)
        saveLog(tenant, creationId, next)
        return next
      })
    },
    [tenant, creationId],
  )

  /** Simulate, then have the wallet sign and pay. Returns true on success. */
  const run = useCallback(
    async (action: Action, reason: string): Promise<boolean> => {
      const path = owner.data
      if (!creationId || !path || !walletAddress) return false
      const what = describe(action)
      setBusy(what)
      try {
        const tx = buildOwnerTx({ creation: creationId, path, action, tenant })
        tx.setSenderIfNotSet(walletAddress)
        const sim = await client.core.simulateTransaction({ transaction: tx })
        if (sim.FailedTransaction) {
          throw new Error(
            sim.FailedTransaction.status.error?.message ??
              'refused by the chain',
          )
        }
        const res = await dAppKit.signAndExecuteTransaction({ transaction: tx })
        if (res.FailedTransaction) {
          throw new Error(
            res.FailedTransaction.status.error?.message ?? 'failed on chain',
          )
        }
        const digest = res.Transaction.digest
        addLog({ at: Date.now(), what, reason, digest })
        setToast({ ok: true, text: `Done: ${what}`, digest })
        return true
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e)
        addLog({ at: Date.now(), what, reason, error: msg })
        setToast({ ok: false, text: `Refused: ${what}. ${msg}` })
        return false
      } finally {
        setBusy(null)
        await Promise.all([snap.refetch(), gas.refetch()])
      }
    },
    [
      owner.data,
      creationId,
      walletAddress,
      tenant,
      client,
      dAppKit,
      addLog,
      snap,
      gas,
    ],
  )

  const saveFlows = async () => {
    const path = owner.data
    if (!creationId || !path || !walletAddress) return
    setSavingFlows(true)
    try {
      const tx = buildSaveFlowsTx({ creation: creationId, path, doc, tenant })
      tx.setSenderIfNotSet(walletAddress)
      const sim = await client.core.simulateTransaction({ transaction: tx })
      if (sim.FailedTransaction)
        throw new Error(
          sim.FailedTransaction.status.error?.message ?? 'refused by the chain',
        )
      const res = await dAppKit.signAndExecuteTransaction({ transaction: tx })
      if (res.FailedTransaction)
        throw new Error(
          res.FailedTransaction.status.error?.message ?? 'failed on chain',
        )
      const digest = res.Transaction.digest
      addLog({ at: Date.now(), what: 'save flows', reason: 'manual', digest })
      setToast({ ok: true, text: 'Flows saved on the creation', digest })
      if (draftKey) localStorage.removeItem(draftKey)
      setDirty(false)
      await chainFlows.refetch()
      await gas.refetch()
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      addLog({
        at: Date.now(),
        what: 'save flows',
        reason: 'manual',
        error: msg,
      })
      setToast({ ok: false, text: `Could not save flows. ${msg}` })
    } finally {
      setSavingFlows(false)
    }
  }

  // Auto shed and rules, while this page is open
  useEffect(() => {
    const tick = async () => {
      if (running.current || !prefs || !snap.data || !owner.data) return
      const rules = compileDoc(doc)
      const watching = prefs.auto || rules.some((r) => r.enabled)
      if (!watching) return
      running.current = true
      try {
        let s = snap.data
        let g = summarize(s)
        // After any write, read the grid again so later steps see its new state
        const reread = async () => {
          const r = await snap.refetch()
          if (!r.data) return false
          s = r.data
          g = summarize(s)
          return true
        }
        const at = new Date()
        if (prefs.auto) {
          const shed = planShed(g, prefs, at.getTime())
          for (const id of shed) {
            const ok = await run(
              { kind: 'switch', target: 'module', componentId: id, on: false },
              'auto shed',
            )
            if (!ok) return
          }
          if (shed.length && !(await reread())) return
        }
        for (const r of rules) {
          const acts = ruleActions(r, s, g, prefs, at, lastFired.current[r.id])
          if (!acts) continue
          let ok = true
          for (const a of acts) {
            if (!(await run(a, `rule: ${r.name}`))) {
              ok = false
              break
            }
          }
          lastFired.current[r.id] = firedAt(ok, r.cooldownSec, Date.now())
          if (!(await reread())) return
        }
      } finally {
        running.current = false
      }
    }
    const t = setInterval(tick, AUTO_EVERY_MS)
    return () => clearInterval(t)
  }, [prefs, doc, snap.data, owner.data, run])

  if (loading)
    return (
      <Shell>
        <p className="muted">Loading the creation…</p>
      </Shell>
    )
  if (error || !entity)
    return (
      <Shell>
        <p className="warn">
          {error ??
            'No creation selected. Open this from a creation, or add ?itemId=…&tenant=… to the URL.'}
        </p>
      </Shell>
    )
  if (!entity.powerGrid)
    return (
      <Shell title={entity.metadata?.name}>
        <p className="warn">This creation has no power grid.</p>
      </Shell>
    )

  const s = snap.data
  const g = s ? summarize(s) : null
  const canWrite = !!owner.data && !busy
  const gasSui = gas.data != null ? Number(gas.data) / MIST : null

  return (
    <Shell title={entity.metadata?.name || `Creation ${entity.key.id}`}>
      <Wallet
        isConnected={isConnected}
        address={walletAddress}
        gasSui={gasSui}
        isOwner={!!owner.data}
        checking={owner.isLoading}
        onConnect={handleConnect}
      />
      {snap.error && (
        <p className="warn">Could not read the grid: {String(snap.error)}</p>
      )}
      {!s || !g ? (
        <p className="muted">Reading the grid…</p>
      ) : (
        <>
          <Banner
            g={g}
            now={now}
            minFuel={prefs?.minFuelMinutes ?? 0}
            onBack={() =>
              run({ kind: 'switch', target: 'main', on: true }, 'bring back on')
            }
            canWrite={canWrite}
          />
          <section className="panel top">
            <Lever
              big
              label="Grid"
              on={g.on}
              disabled={!canWrite}
              onToggle={() =>
                run({ kind: 'switch', target: 'main', on: !g.on }, 'manual')
              }
            />
            <div className="bars">
              <Bar
                label="Power"
                value={toNumber(g.demandMw)}
                max={toNumber(g.supplyMw)}
                text={`${mw(g.demandMw)} of ${mw(g.supplyMw)} · headroom ${mw(g.headroomMw)}`}
                danger={g.headroomMw < 0n}
              />
              <Bar
                label="Fuel"
                value={toNumber(g.fuelUnits)}
                max={toNumber(g.fuelCapacityUnits)}
                segments={24}
                text={`${units(g.fuelUnits)} of ${units(g.fuelCapacityUnits)}${g.runOutMs != null ? ` · runs out in ${fmtLeft(g.runOutMs - now)}` : ''}`}
                danger={g.runOutMs != null && g.runOutMs - now < 30 * 60_000}
              />
            </div>
          </section>

          <h2>Generators</h2>
          <div className="cards">
            {s.generators.map((gen) => {
              const id = gen.generatorId.toString()
              return (
                <div className="card" key={id}>
                  <div className="card-head">
                    <span>Generator {id}</span>
                    <Lever
                      on={gen.online}
                      disabled={!canWrite}
                      onToggle={() =>
                        run(
                          {
                            kind: 'switch',
                            target: 'generator',
                            componentId: id,
                            on: !gen.online,
                          },
                          'manual',
                        )
                      }
                    />
                  </div>
                  <div className="muted">
                    {mw(gen.outputMw)} of {mw(gen.maxOutputMw)} · {gen.status}
                  </div>
                  {gen.selectableFuelTypes.length > 1 && (
                    <label className="row">
                      Fuel type
                      {gen.online && (
                        <span className="muted small">switch it off first</span>
                      )}
                      <select
                        value={gen.fuelType.toString()}
                        disabled={!canWrite || gen.online}
                        onChange={(e) =>
                          run(
                            {
                              kind: 'fuelType',
                              componentId: id,
                              fuelType: e.target.value,
                            },
                            'manual',
                          )
                        }
                      >
                        {gen.selectableFuelTypes.map((t) => (
                          <option key={t.toString()} value={t.toString()}>
                            {t.toString()}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
                </div>
              )
            })}
          </div>

          <h2>Fuel bays</h2>
          <div className="cards">
            {s.bays.map((b) => {
              const id = b.fuelBayId.toString()
              return (
                <div className="card" key={id}>
                  <div className="card-head">
                    <span>Fuel bay {id}</span>
                    <Lever
                      on={b.online}
                      disabled={!canWrite}
                      onToggle={() =>
                        run(
                          {
                            kind: 'switch',
                            target: 'fuelBay',
                            componentId: id,
                            on: !b.online,
                          },
                          'manual',
                        )
                      }
                    />
                  </div>
                  <div className="muted">
                    {units(b.quantity)} units
                    {b.fuelType != null ? ` of type ${b.fuelType}` : ''}
                  </div>
                </div>
              )
            })}
          </div>

          <h2>Modules</h2>
          {prefs && (
            <Modules
              s={s}
              g={g}
              prefs={prefs}
              setPrefs={setPrefs}
              canWrite={canWrite}
              run={run}
            />
          )}

          {prefs && (
            <Shed
              g={g}
              prefs={prefs}
              setPrefs={setPrefs}
              canWrite={canWrite}
              run={run}
              now={now}
            />
          )}
          <FlowsPanel
            doc={doc}
            epoch={flowsEpoch}
            setDoc={setDoc}
            targets={{
              generators: s.generators.map((x) => x.generatorId.toString()),
              bays: s.bays.map((x) => x.fuelBayId.toString()),
              modules: prefs?.priorities.length
                ? prefs.priorities
                : g.modules.map((m) => m.id),
              shedOrder: shedOrder(g, prefs?.priorities ?? []),
              ownOrder: !!prefs?.priorities.length,
            }}
            saved={chainFlows.data ?? null}
            dirty={dirty}
            canSave={!!owner.data}
            saving={savingFlows}
            onSave={saveFlows}
            onRevert={revertFlows}
          />

          <details className="panel">
            <summary>Details and action log</summary>
            <p className="muted mono">
              Creation {entity.id}
              <br />
              Item {entity.key.id} · tenant {tenant}
            </p>
            <ul className="log">
              {log.length === 0 && <li className="muted">Nothing yet.</li>}
              {log.map((e) => (
                <li key={`${e.at}-${e.what}`}>
                  <span className="muted">
                    {new Date(e.at).toLocaleTimeString()}
                  </span>{' '}
                  {e.what} <span className="muted">({e.reason})</span>{' '}
                  {e.digest ? (
                    <a
                      href={explorer(e.digest)}
                      target="_blank"
                      rel="noreferrer"
                    >
                      done
                    </a>
                  ) : (
                    <span className="warn">{e.error}</span>
                  )}
                </li>
              ))}
            </ul>
          </details>
        </>
      )}
      {busy && <div className="toast">Sending: {busy}…</div>}
      {!busy && toast && (
        <button
          type="button"
          className={`toast ${toast.ok ? '' : 'bad'}`}
          onClick={() => setToast(null)}
        >
          {toast.text}{' '}
          {toast.digest && (
            <a href={explorer(toast.digest)} target="_blank" rel="noreferrer">
              view
            </a>
          )}
        </button>
      )}
    </Shell>
  )
}

function Shell({
  title,
  children,
}: {
  title?: string
  children: React.ReactNode
}) {
  const { view, setView } = useContext(ViewContext)
  return (
    <main className="shell">
      <header>
        <span className="brand">
          {view === 'inventory' ? 'INVENTORY' : 'GRID OPS'}
        </span>
        {title && <span className="title">{title}</span>}
        <nav className="tabs">
          <button
            type="button"
            className={view === 'grid' ? 'on' : undefined}
            onClick={() => setView('grid')}
          >
            Grid
          </button>
          <button
            type="button"
            className={view === 'inventory' ? 'on' : undefined}
            onClick={() => setView('inventory')}
          >
            Inventory
          </button>
        </nav>
      </header>
      {children}
    </main>
  )
}

function Wallet(p: {
  isConnected: boolean
  address: string | null | undefined
  gasSui: number | null
  isOwner: boolean
  checking: boolean
  onConnect: () => void
}) {
  if (!p.isConnected)
    return (
      <div className="panel wallet">
        <span>Read only. Connect the owner's wallet to switch things.</span>
        <button type="button" onClick={p.onConnect}>
          Connect
        </button>
      </div>
    )
  const short = p.address
    ? `${p.address.slice(0, 6)}…${p.address.slice(-4)}`
    : ''
  return (
    <div className="panel wallet">
      <span className="mono">{short}</span>
      <span className={p.gasSui === 0 ? 'warn' : 'muted'}>
        {p.gasSui == null
          ? '…'
          : p.gasSui === 0
            ? 'no gas (needs testnet SUI)'
            : `${p.gasSui.toFixed(2)} SUI for gas`}
      </span>
      <span className={p.isOwner ? 'ok' : 'warn'}>
        {p.checking
          ? 'checking…'
          : p.isOwner
            ? 'owner'
            : 'not the owner: read only'}
      </span>
    </div>
  )
}

function Banner(p: {
  g: GridSummary
  now: number
  minFuel: number
  onBack: () => void
  canWrite: boolean
}) {
  const { g, now } = p
  const low = p.minFuel > 0 ? p.minFuel : 30
  let msg: React.ReactNode = null
  if (g.tripped)
    msg = (
      <>
        Tripped.{' '}
        <button type="button" disabled={!p.canWrite} onClick={p.onBack}>
          Bring back on
        </button>
      </>
    )
  else if (g.headroomMw < 0n) msg = 'Overload: demand is above supply.'
  else if (g.fuelUnits === 0n) msg = 'No fuel.'
  else if (g.runOutMs != null && g.runOutMs - now < low * 60_000)
    msg = `Low fuel: ${fmtLeft(g.runOutMs - now)} left.`
  return msg ? <div className="banner">{msg}</div> : null
}

function Lever(p: {
  on: boolean
  label?: string
  big?: boolean
  disabled?: boolean
  onToggle: () => void
}) {
  return (
    <button
      type="button"
      className={`lever ${p.on ? 'on' : ''} ${p.big ? 'big' : ''}`}
      disabled={p.disabled}
      onClick={p.onToggle}
      aria-pressed={p.on}
    >
      {p.label && <span>{p.label}</span>}
      <span className="knob">{p.on ? 'ON' : 'OFF'}</span>
    </button>
  )
}

function Bar(p: {
  label: string
  value: number
  max: number
  text: string
  danger?: boolean
  segments?: number
}) {
  const pct = p.max > 0 ? Math.min(100, (p.value / p.max) * 100) : 0
  return (
    <div className="bar-wrap">
      <div className="bar-label">
        <span>{p.label}</span>
        <span className={p.danger ? 'warn' : 'muted'}>{p.text}</span>
      </div>
      <div
        className={`bar ${p.danger ? 'danger' : ''} ${p.segments ? 'seg' : ''}`}
      >
        <div style={{ width: `${pct}%` }} />
      </div>
    </div>
  )
}

function Modules(p: {
  s: ProjectedSnapshot
  g: GridSummary
  prefs: Prefs
  setPrefs: (p: Prefs) => void
  canWrite: boolean
  run: (a: Action, reason: string) => Promise<boolean>
}) {
  const { prefs, setPrefs } = p
  const move = (id: string, d: -1 | 1) => {
    const list = [...prefs.priorities]
    const i = list.indexOf(id)
    const j = i + d
    if (i < 0 || j < 0 || j >= list.length) return
    ;[list[i], list[j]] = [list[j], list[i]]
    setPrefs({ ...prefs, priorities: list })
  }
  const sorted = [...p.g.modules].sort((a, b) => {
    const ia = prefs.priorities.indexOf(a.id)
    const ib = prefs.priorities.indexOf(b.id)
    return (ia < 0 ? 1e9 : ia) - (ib < 0 ? 1e9 : ib)
  })
  return (
    <div className="cards">
      {sorted.map((m) => {
        const rank = prefs.priorities.indexOf(m.id)
        return (
          <div className="card" key={m.id}>
            <div className="card-head">
              <span>Module {m.id}</span>
              <Lever
                on={m.desiredOn}
                disabled={!p.canWrite}
                onToggle={() =>
                  p.run(
                    {
                      kind: 'switch',
                      target: 'module',
                      componentId: m.id,
                      on: !m.desiredOn,
                    },
                    'manual',
                  )
                }
              />
            </div>
            <div className="muted">
              {mw(m.drawMw)} of {mw(m.powerReq)} · {m.firm ? 'Firm' : 'Elastic'}{' '}
              · {m.status}
            </div>
            <div className="row small">
              {rank < 0 ? (
                <>
                  <span className="muted">
                    {prefs.priorities.length === 0 && !m.firm
                      ? 'Shed if needed (no order set)'
                      : 'Never shed'}
                  </span>
                  <button
                    type="button"
                    onClick={() =>
                      setPrefs({
                        ...prefs,
                        priorities: [...prefs.priorities, m.id],
                      })
                    }
                  >
                    Add to shed order
                  </button>
                </>
              ) : (
                <>
                  <span>Shed order #{rank + 1}</span>
                  <button type="button" onClick={() => move(m.id, -1)}>
                    Up
                  </button>
                  <button type="button" onClick={() => move(m.id, 1)}>
                    Down
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      setPrefs({
                        ...prefs,
                        priorities: prefs.priorities.filter((x) => x !== m.id),
                      })
                    }
                  >
                    Remove
                  </button>
                </>
              )}
            </div>
          </div>
        )
      })}
    </div>
  )
}

function Shed(p: {
  g: GridSummary
  prefs: Prefs
  setPrefs: (p: Prefs) => void
  canWrite: boolean
  run: (a: Action, reason: string) => Promise<boolean>
  now: number
}) {
  const { prefs, setPrefs } = p
  const plan = planShed(p.g, prefs, p.now)
  const shedNow = async () => {
    for (const id of plan) {
      if (
        !(await p.run(
          { kind: 'switch', target: 'module', componentId: id, on: false },
          'shed now',
        ))
      )
        break
    }
  }
  return (
    <section className="panel">
      <h2>Shedding</h2>
      <p className="muted">
        Top of the shed order is kept longest. With no order set, non-Firm
        modules are shed, smallest first.{' '}
        {plan.length
          ? `Would shed now: ${plan.join(', ')}.`
          : 'Nothing to shed now.'}
      </p>
      <div className="row">
        <button
          type="button"
          disabled={!p.canWrite || plan.length === 0}
          onClick={shedNow}
        >
          Shed now
        </button>
        <label>
          <input
            type="checkbox"
            checked={prefs.auto}
            onChange={(e) => setPrefs({ ...prefs, auto: e.target.checked })}
          />{' '}
          Auto shed while this page is open
        </label>
      </div>
      <div className="row">
        <label>
          Also shed when fuel lasts under{' '}
          <input
            type="number"
            min={0}
            value={prefs.minFuelMinutes}
            onChange={(e) =>
              setPrefs({
                ...prefs,
                minFuelMinutes: Number(e.target.value) || 0,
              })
            }
          />{' '}
          min
        </label>
        <label>
          <input
            type="checkbox"
            checked={prefs.firmOnly}
            onChange={(e) => setPrefs({ ...prefs, firmOnly: e.target.checked })}
          />{' '}
          Firm load only
        </label>
      </div>
    </section>
  )
}
