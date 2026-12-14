// Drag-and-drop flow editor for the rules engine.
import {
  addEdge,
  Background,
  type Connection,
  Controls,
  Handle,
  MarkerType,
  type NodeProps,
  Position,
  ReactFlow,
  ReactFlowProvider,
  type Edge as RFEdge,
  type Node as RFNode,
  useEdgesState,
  useNodesState,
  useReactFlow,
} from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import { type DragEvent, useEffect, useMemo, useRef, useState } from 'react'
import { describe } from './chain'
import {
  compileFlow,
  type Flow,
  type FlowDoc,
  type FlowNodeData,
  fromTemplate,
  newNode,
  TEMPLATES,
} from './flows'
import type { Condition, RuleAction } from './grid'

type GNode = RFNode<{ d: FlowNodeData; label: string }>

export interface Targets {
  generators: string[]
  bays: string[]
  modules: string[]
  /** Modules a shed may switch off, kept longest first; empty: nothing to shed */
  shedOrder: string[]
  /** The owner set a shed order (else non-Firm modules are used) */
  ownOrder: boolean
}

export function conditionLabel(c: Condition): string {
  switch (c.kind) {
    case 'fuelBelow':
      return `Fuel lasts under ${c.minutes} min`
    case 'headroomBelow':
      return `Headroom under ${c.mw} MW${c.firmOnly ? ' (Firm)' : ''}`
    case 'gridTripped':
      return 'Grid tripped'
    case 'timeWindow':
      return `Between ${c.from} and ${c.to} UTC`
  }
}

export function actionLabel(a: RuleAction): string {
  return a.kind === 'shed' ? 'Shed modules' : describe(a)
}

const labelOf = (d: FlowNodeData) =>
  d.kind === 'start'
    ? 'Every 20 s'
    : d.kind === 'condition'
      ? conditionLabel(d.condition)
      : actionLabel(d.action)

const toRF = (f: Flow): { nodes: GNode[]; edges: RFEdge[] } => ({
  nodes: f.nodes.map((n) => ({
    id: n.id,
    type: n.data.kind,
    position: n.position,
    data: { d: n.data, label: labelOf(n.data) },
    deletable: n.data.kind !== 'start',
  })),
  edges: f.edges.map((e) => ({
    ...e,
    markerEnd: { type: MarkerType.ArrowClosed },
  })),
})

const fromRF = (f: Flow, nodes: GNode[], edges: RFEdge[]): Flow => ({
  ...f,
  nodes: nodes.map((n) => ({
    id: n.id,
    position: { x: Math.round(n.position.x), y: Math.round(n.position.y) },
    data: n.data.d,
  })),
  edges: edges.map((e) => ({ id: e.id, source: e.source, target: e.target })),
})

function StartNode({ data }: NodeProps<GNode>) {
  return (
    <div className="fnode start">
      <div className="fkind">START</div>
      <div>{data.label}</div>
      <Handle type="source" position={Position.Right} />
    </div>
  )
}
function ConditionNode({ data, selected }: NodeProps<GNode>) {
  return (
    <div className={`fnode cond ${selected ? 'sel' : ''}`}>
      <Handle type="target" position={Position.Left} />
      <div className="fkind">IF</div>
      <div>{data.label}</div>
      <Handle type="source" position={Position.Right} />
    </div>
  )
}
function ActionNode({ data, selected }: NodeProps<GNode>) {
  return (
    <div className={`fnode act ${selected ? 'sel' : ''}`}>
      <Handle type="target" position={Position.Left} />
      <div className="fkind">DO</div>
      <div>{data.label}</div>
      <Handle type="source" position={Position.Right} />
    </div>
  )
}
const nodeTypes = {
  start: StartNode,
  condition: ConditionNode,
  action: ActionNode,
}

interface PaletteItem {
  label: string
  data: FlowNodeData
}

function palette(t: Targets): {
  conditions: PaletteItem[]
  actions: PaletteItem[]
} {
  const sw = (
    target: 'main' | 'generator' | 'fuelBay' | 'module',
    id: string | undefined,
    on: boolean,
  ): PaletteItem => {
    const a: RuleAction = { kind: 'switch', target, componentId: id, on }
    return { label: actionLabel(a), data: { kind: 'action', action: a } }
  }
  return {
    conditions: [
      {
        label: 'Fuel lasts under…',
        data: {
          kind: 'condition',
          condition: { kind: 'fuelBelow', minutes: 30 },
        },
      },
      {
        label: 'Headroom under…',
        data: {
          kind: 'condition',
          condition: { kind: 'headroomBelow', mw: 0, firmOnly: false },
        },
      },
      {
        label: 'Grid tripped',
        data: { kind: 'condition', condition: { kind: 'gridTripped' } },
      },
      {
        label: 'Time window',
        data: {
          kind: 'condition',
          condition: { kind: 'timeWindow', from: '22:00', to: '06:00' },
        },
      },
    ],
    actions: [
      {
        label: 'Shed modules',
        data: { kind: 'action', action: { kind: 'shed' } },
      },
      sw('main', undefined, true),
      sw('main', undefined, false),
      ...(t.modules[0]
        ? [sw('module', t.modules[0], false), sw('module', t.modules[0], true)]
        : []),
      ...(t.generators[0]
        ? [
            sw('generator', t.generators[0], false),
            sw('generator', t.generators[0], true),
          ]
        : []),
      ...(t.bays[0] ? [sw('fuelBay', t.bays[0], false)] : []),
    ],
  }
}

const DND = 'application/grid-ops-node'

function Canvas(props: {
  flow: Flow
  targets: Targets
  onChange: (f: Flow) => void
}) {
  const { flow, onChange, targets } = props
  const init = useMemo(() => toRF(flow), [flow.id])
  const [nodes, setNodes, onNodesChange] = useNodesState<GNode>(init.nodes)
  const [edges, setEdges, onEdgesChange] = useEdgesState<RFEdge>(init.edges)
  const [selected, setSelected] = useState<string | null>(null)
  const { screenToFlowPosition } = useReactFlow()
  const first = useRef(true)

  // Reset the canvas when another flow is opened
  useEffect(() => {
    const r = toRF(flow)
    setNodes(r.nodes)
    setEdges(r.edges)
    setSelected(null)
    first.current = true
  }, [flow.id])

  // Push edits up (skip the first render after a reset)
  useEffect(() => {
    if (first.current) {
      first.current = false
      return
    }
    onChange(fromRF(flow, nodes, edges))
  }, [nodes, edges])

  const onConnect = (c: Connection) =>
    setEdges((es) =>
      addEdge({ ...c, markerEnd: { type: MarkerType.ArrowClosed } }, es),
    )

  const onDrop = (e: DragEvent) => {
    e.preventDefault()
    const raw = e.dataTransfer.getData(DND)
    if (!raw) return
    const d = JSON.parse(raw) as FlowNodeData
    const n = newNode(d, screenToFlowPosition({ x: e.clientX, y: e.clientY }))
    setNodes((ns) => [
      ...ns,
      {
        id: n.id,
        type: d.kind,
        position: n.position,
        data: { d, label: labelOf(d) },
      },
    ])
  }

  const sel = nodes.find((n) => n.id === selected)
  const update = (d: FlowNodeData) =>
    setNodes((ns) =>
      ns.map((n) =>
        n.id === selected ? { ...n, data: { d, label: labelOf(d) } } : n,
      ),
    )
  const pal = palette(targets)

  return (
    <div className="flow-area">
      <aside className="palette">
        <div className="small muted">Drag onto the canvas</div>
        <div className="fkind">IF</div>
        {pal.conditions.map((p) => (
          <div
            key={p.label}
            className="pitem cond"
            draggable
            onDragStart={(e) =>
              e.dataTransfer.setData(DND, JSON.stringify(p.data))
            }
          >
            {p.label}
          </div>
        ))}
        <div className="fkind">DO</div>
        {pal.actions.map((p) => (
          <div
            key={p.label}
            className="pitem act"
            draggable
            onDragStart={(e) =>
              e.dataTransfer.setData(DND, JSON.stringify(p.data))
            }
          >
            {p.label}
          </div>
        ))}
      </aside>
      <div
        className="canvas"
        onDragOver={(e) => e.preventDefault()}
        onDrop={onDrop}
      >
        <ReactFlow
          nodes={nodes}
          edges={edges}
          nodeTypes={nodeTypes}
          onNodesChange={onNodesChange}
          onEdgesChange={onEdgesChange}
          onConnect={onConnect}
          onSelectionChange={({ nodes: s }) => setSelected(s[0]?.id ?? null)}
          fitView
          fitViewOptions={{ padding: 0.3 }}
          proOptions={{ hideAttribution: true }}
          deleteKeyCode={['Backspace', 'Delete']}
        >
          <Background gap={20} color="#2a2a2a" />
          <Controls showInteractive={false} />
        </ReactFlow>
      </div>
      <aside className="inspector">
        {!sel || sel.data.d.kind === 'start' ? (
          <p className="muted small">
            Select a node to edit it. Connect Start → IF → DO. Every path runs
            when all its IF nodes hold. Delete with Backspace.
          </p>
        ) : (
          <Inspector d={sel.data.d} targets={targets} onChange={update} />
        )}
      </aside>
    </div>
  )
}

function Inspector({
  d,
  targets,
  onChange,
}: {
  d: FlowNodeData
  targets: Targets
  onChange: (d: FlowNodeData) => void
}) {
  if (d.kind === 'condition') {
    const c = d.condition
    const set = (n: Condition) => onChange({ kind: 'condition', condition: n })
    return (
      <div className="insp">
        <div className="fkind">IF</div>
        {c.kind === 'fuelBelow' && (
          <label>
            Minutes{' '}
            <input
              type="number"
              value={c.minutes}
              onChange={(e) =>
                set({ ...c, minutes: Number(e.target.value) || 0 })
              }
            />
          </label>
        )}
        {c.kind === 'headroomBelow' && (
          <>
            <label>
              MW{' '}
              <input
                type="number"
                step="0.01"
                value={c.mw}
                onChange={(e) => set({ ...c, mw: Number(e.target.value) || 0 })}
              />
            </label>
            <label>
              <input
                type="checkbox"
                checked={c.firmOnly}
                onChange={(e) => set({ ...c, firmOnly: e.target.checked })}
              />{' '}
              Firm only
            </label>
          </>
        )}
        {c.kind === 'timeWindow' && (
          <>
            <label>
              From{' '}
              <input
                type="time"
                value={c.from}
                onChange={(e) => set({ ...c, from: e.target.value })}
              />
            </label>
            <label>
              To{' '}
              <input
                type="time"
                value={c.to}
                onChange={(e) => set({ ...c, to: e.target.value })}
              />
            </label>
            <span className="muted small">UTC</span>
          </>
        )}
        {c.kind === 'gridTripped' && (
          <span className="muted small">No settings.</span>
        )}
      </div>
    )
  }
  if (d.kind === 'action') {
    const a = d.action
    if (a.kind !== 'switch')
      return (
        <div className="insp">
          <div className="fkind">DO</div>
          <span className="muted small">
            {targets.shedOrder.length === 0
              ? 'Nothing to shed: every module is Firm. Add modules to the shed order below.'
              : `Switches off modules, last in the order first: ${[...targets.shedOrder].reverse().join(', ')}${targets.ownOrder ? '' : ' (no shed order set, so non-Firm modules, smallest first)'}. Stops when demand fits supply and, in a fuel rule, when the fuel lasts that long.`}
          </span>
        </div>
      )
    const set = (n: RuleAction) => onChange({ kind: 'action', action: n })
    const ids =
      a.target === 'generator'
        ? targets.generators
        : a.target === 'fuelBay'
          ? targets.bays
          : a.target === 'module'
            ? targets.modules
            : []
    return (
      <div className="insp">
        <div className="fkind">DO</div>
        <label>
          Switch
          <select
            value={a.target}
            onChange={(e) => {
              const target = e.target.value as typeof a.target
              const list =
                target === 'generator'
                  ? targets.generators
                  : target === 'fuelBay'
                    ? targets.bays
                    : target === 'module'
                      ? targets.modules
                      : []
              set({
                ...a,
                target,
                componentId: target === 'main' ? undefined : list[0],
              })
            }}
          >
            <option value="main">Grid</option>
            {targets.generators.length > 0 && (
              <option value="generator">Generator</option>
            )}
            {targets.bays.length > 0 && (
              <option value="fuelBay">Fuel bay</option>
            )}
            {targets.modules.length > 0 && (
              <option value="module">Module</option>
            )}
          </select>
        </label>
        {a.target !== 'main' && (
          <label>
            Which
            <select
              value={a.componentId}
              onChange={(e) => set({ ...a, componentId: e.target.value })}
            >
              {ids.map((id) => (
                <option key={id} value={id}>
                  {id}
                </option>
              ))}
            </select>
          </label>
        )}
        <label>
          To
          <select
            value={a.on ? 'on' : 'off'}
            onChange={(e) => set({ ...a, on: e.target.value === 'on' })}
          >
            <option value="on">On</option>
            <option value="off">Off</option>
          </select>
        </label>
      </div>
    )
  }
  return null
}

export function FlowsPanel(props: {
  doc: FlowDoc
  /** Changes when the doc was replaced from outside (load, revert): redraw the canvas */
  epoch: number
  setDoc: (d: FlowDoc) => void
  targets: Targets
  saved: { revision: number; savedMs: number } | null
  dirty: boolean
  canSave: boolean
  saving: boolean
  onSave: () => void
  onRevert: () => void
}) {
  const { doc, setDoc, targets } = props
  const [openId, setOpenId] = useState<string | null>(doc.flows[0]?.id ?? null)
  const open = doc.flows.find((f) => f.id === openId) ?? null
  useEffect(() => {
    if (!open && doc.flows[0]) setOpenId(doc.flows[0].id)
  }, [doc.flows.length])

  const updateFlow = (f: Flow) =>
    setDoc({ ...doc, flows: doc.flows.map((x) => (x.id === f.id ? f : x)) })
  const add = (key: string) => {
    const t = TEMPLATES.find((x) => x.key === key)
    if (!t) return
    const f = fromTemplate(t, { modules: targets.modules })
    setDoc({ ...doc, flows: [...doc.flows, f] })
    setOpenId(f.id)
  }
  const problems = open ? [...compileFlow(open).problems] : []
  if (
    open &&
    targets.shedOrder.length === 0 &&
    open.nodes.some(
      (n) => n.data.kind === 'action' && n.data.action.kind === 'shed',
    )
  )
    problems.push(
      'Shed has nothing to switch off: every module is Firm. Add modules to the shed order.',
    )

  return (
    <section className="panel flows">
      <div className="row between">
        <h2>Flows</h2>
        <div className="row small">
          <span className={props.dirty ? 'warn' : 'muted'}>
            {props.dirty
              ? 'Unsaved changes'
              : props.saved && props.saved.revision > 0
                ? `Saved on the creation (rev ${props.saved.revision}, ${new Date(props.saved.savedMs).toLocaleString()})`
                : 'Not saved on the creation yet'}
          </span>
          {!props.canSave && (
            <span className="muted">Connect the owner's wallet to save.</span>
          )}
          {props.dirty && props.saved && props.saved.revision > 0 && (
            <button type="button" onClick={props.onRevert}>
              Revert
            </button>
          )}
          <button
            type="button"
            className="primary"
            disabled={!props.canSave || !props.dirty || props.saving}
            onClick={props.onSave}
          >
            {props.saving ? 'Saving…' : 'Save on creation'}
          </button>
        </div>
      </div>

      <div className="templates">
        {TEMPLATES.map((t) => (
          <button
            type="button"
            key={t.key}
            className="tpl"
            onClick={() => add(t.key)}
          >
            <strong>{t.name}</strong>
            <span className="muted small">{t.blurb}</span>
          </button>
        ))}
      </div>

      {doc.flows.length > 0 && (
        <div className="tabs">
          {doc.flows.map((f) => (
            <button
              type="button"
              key={f.id}
              className={`tab ${f.id === openId ? 'on' : ''}`}
              onClick={() => setOpenId(f.id)}
            >
              <span className={f.enabled ? 'ok' : 'muted'}>●</span> {f.name}
            </button>
          ))}
        </div>
      )}

      {open ? (
        <>
          <div className="row small flow-head">
            <input
              value={open.name}
              onChange={(e) => updateFlow({ ...open, name: e.target.value })}
            />
            <label>
              <input
                type="checkbox"
                checked={open.enabled}
                onChange={(e) =>
                  updateFlow({ ...open, enabled: e.target.checked })
                }
              />{' '}
              Running
            </label>
            <label>
              Wait{' '}
              <input
                type="number"
                min={10}
                value={open.cooldownSec}
                onChange={(e) =>
                  updateFlow({
                    ...open,
                    cooldownSec: Number(e.target.value) || 60,
                  })
                }
              />{' '}
              s between runs
            </label>
            <button
              type="button"
              onClick={() =>
                setDoc({
                  ...doc,
                  flows: doc.flows.filter((x) => x.id !== open.id),
                })
              }
            >
              Delete flow
            </button>
          </div>
          {problems.length > 0 && (
            <div className="small warn">{problems.join(' ')}</div>
          )}
          <ReactFlowProvider>
            <Canvas
              key={`${open.id}:${props.epoch}`}
              flow={open}
              targets={targets}
              onChange={updateFlow}
            />
          </ReactFlowProvider>
        </>
      ) : (
        <p className="muted">Pick a template above to start a flow.</p>
      )}
      <p className="muted small">
        Running flows are checked every 20 s while this page is open; each step
        asks your wallet. Saving writes the flows to the creation on chain (the
        owner pays a little gas); anyone can read them.
      </p>
    </section>
  )
}
