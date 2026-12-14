// Flow charts for the rules engine. A flow is a small graph:
//   Start -> condition -> condition -> action -> action
// Every path from Start through one or more conditions to one or more actions
// becomes one Rule: all its conditions must hold, then its actions run in order.
import type { Condition, Rule, RuleAction } from './grid'

export type FlowNodeData =
  | { kind: 'start' }
  | { kind: 'condition'; condition: Condition }
  | { kind: 'action'; action: RuleAction }

export interface FlowNode {
  id: string
  position: { x: number; y: number }
  data: FlowNodeData
}

export interface FlowEdge {
  id: string
  source: string
  target: string
}

export interface Flow {
  id: string
  name: string
  enabled: boolean
  cooldownSec: number
  nodes: FlowNode[]
  edges: FlowEdge[]
}

/** What is stored on chain and in the browser. */
export interface FlowDoc {
  v: 1
  flows: Flow[]
}

export const EMPTY_DOC: FlowDoc = { v: 1, flows: [] }

export interface CompileResult {
  rules: Rule[]
  /** Problems a user should fix; the flow still runs the paths that are valid */
  problems: string[]
}

/** Turn one flow into rules, one per Start-to-last-action path. */
export function compileFlow(f: Flow): CompileResult {
  const problems: string[] = []
  const byId = new Map(f.nodes.map((n) => [n.id, n]))
  const out = new Map<string, string[]>()
  for (const e of f.edges) {
    if (!byId.has(e.source) || !byId.has(e.target)) continue
    out.set(e.source, [...(out.get(e.source) ?? []), e.target])
  }
  const starts = f.nodes.filter((n) => n.data.kind === 'start')
  if (starts.length === 0) problems.push('No Start node.')
  const rules: Rule[] = []
  const walk = (id: string, path: FlowNode[], seen: Set<string>) => {
    if (seen.has(id)) {
      problems.push('A loop was ignored.')
      return
    }
    const node = byId.get(id)
    if (!node) return
    const nextPath = node.data.kind === 'start' ? path : [...path, node]
    const nexts = out.get(id) ?? []
    if (nexts.length === 0) {
      const conditions: Condition[] = []
      const actions: RuleAction[] = []
      let ok = true
      for (const n of nextPath) {
        if (n.data.kind === 'condition') {
          if (actions.length > 0) ok = false
          else conditions.push(n.data.condition)
        } else if (n.data.kind === 'action') actions.push(n.data.action)
      }
      if (!ok)
        problems.push(
          'A condition comes after an action; that path was skipped.',
        )
      else if (conditions.length === 0 && actions.length > 0)
        problems.push('A path has actions but no condition; it was skipped.')
      else if (actions.length === 0 && conditions.length > 0)
        problems.push('A path has conditions but no action.')
      else if (actions.length > 0)
        rules.push({
          id: `${f.id}:${rules.length}`,
          name: f.name,
          enabled: f.enabled,
          conditions,
          actions,
          cooldownSec: f.cooldownSec,
        })
      return
    }
    const s = new Set(seen).add(id)
    for (const n of nexts) walk(n, nextPath, s)
  }
  for (const s of starts) walk(s.id, [], new Set())
  return { rules, problems: [...new Set(problems)] }
}

export function compileDoc(doc: FlowDoc): Rule[] {
  return doc.flows.flatMap((f) => compileFlow(f).rules)
}

export const encodeDoc = (doc: FlowDoc): Uint8Array =>
  new TextEncoder().encode(JSON.stringify(doc))

export function decodeDoc(bytes: Uint8Array): FlowDoc | null {
  if (bytes.length === 0) return null
  try {
    const d = JSON.parse(new TextDecoder().decode(bytes)) as FlowDoc
    return d && d.v === 1 && Array.isArray(d.flows) ? d : null
  } catch {
    return null
  }
}

// ---------- templates ----------

let seq = 0
const nid = () => `n${Date.now().toString(36)}${(seq++).toString(36)}`

const start = (x = 0, y = 80): FlowNode => ({
  id: nid(),
  position: { x, y },
  data: { kind: 'start' },
})
const cond = (c: Condition, x: number, y: number): FlowNode => ({
  id: nid(),
  position: { x, y },
  data: { kind: 'condition', condition: c },
})
const act = (a: RuleAction, x: number, y: number): FlowNode => ({
  id: nid(),
  position: { x, y },
  data: { kind: 'action', action: a },
})
const chain = (nodes: FlowNode[]): FlowEdge[] =>
  nodes.slice(1).map((n, i) => ({
    id: `e${nodes[i].id}-${n.id}`,
    source: nodes[i].id,
    target: n.id,
  }))

export interface TemplateContext {
  /** Module ids on this creation, in shed order when one is set */
  modules: string[]
}

export interface Template {
  key: string
  name: string
  blurb: string
  build: (ctx: TemplateContext) => Omit<Flow, 'id' | 'enabled'>
}

export const TEMPLATES: Template[] = [
  {
    key: 'fuel-saver',
    name: 'Low fuel saver',
    blurb: 'When fuel lasts under 30 min, shed modules until it lasts 30 min.',
    build: () => {
      const n = [
        start(),
        cond({ kind: 'fuelBelow', minutes: 30 }, 260, 80),
        act({ kind: 'shed' }, 520, 80),
      ]
      return {
        name: 'Low fuel saver',
        cooldownSec: 120,
        nodes: n,
        edges: chain(n),
      }
    },
  },
  {
    key: 'overload-guard',
    name: 'Overload guard',
    blurb: 'When demand is above supply, shed modules until it fits.',
    build: () => {
      const n = [
        start(),
        cond({ kind: 'headroomBelow', mw: 0, firmOnly: false }, 260, 80),
        act({ kind: 'shed' }, 520, 80),
      ]
      return {
        name: 'Overload guard',
        cooldownSec: 60,
        nodes: n,
        edges: chain(n),
      }
    },
  },
  {
    key: 'trip-recovery',
    name: 'Trip recovery',
    blurb: 'If the grid trips, shed modules, then switch the grid back on.',
    build: () => {
      const n = [
        start(),
        cond({ kind: 'gridTripped' }, 260, 80),
        act({ kind: 'shed' }, 520, 80),
        act({ kind: 'switch', target: 'main', on: true }, 780, 80),
      ]
      return {
        name: 'Trip recovery',
        cooldownSec: 120,
        nodes: n,
        edges: chain(n),
      }
    },
  },
  {
    key: 'night-mode',
    name: 'Night mode',
    blurb:
      'Off at night (22:00 to 06:00 UTC), back on in the day, for one module.',
    build: ({ modules }) => {
      const m = modules[modules.length - 1] ?? '0'
      const s = start(0, 140)
      const night = cond(
        { kind: 'timeWindow', from: '22:00', to: '06:00' },
        260,
        40,
      )
      const off = act(
        { kind: 'switch', target: 'module', componentId: m, on: false },
        520,
        40,
      )
      const day = cond(
        { kind: 'timeWindow', from: '06:00', to: '22:00' },
        260,
        240,
      )
      const on = act(
        { kind: 'switch', target: 'module', componentId: m, on: true },
        520,
        240,
      )
      return {
        name: 'Night mode',
        cooldownSec: 300,
        nodes: [s, night, off, day, on],
        edges: [...chain([s, night, off]), ...chain([s, day, on])],
      }
    },
  },
  {
    key: 'last-fuel',
    name: 'Last fuel shutdown',
    blurb: 'With under 5 min of fuel left, switch the grid off cleanly.',
    build: () => {
      const n = [
        start(),
        cond({ kind: 'fuelBelow', minutes: 5 }, 260, 80),
        act({ kind: 'switch', target: 'main', on: false }, 520, 80),
      ]
      return {
        name: 'Last fuel shutdown',
        cooldownSec: 600,
        nodes: n,
        edges: chain(n),
      }
    },
  },
  {
    key: 'blank',
    name: 'Blank',
    blurb: 'Just a Start node. Drag in conditions and actions.',
    build: () => ({
      name: 'New flow',
      cooldownSec: 60,
      nodes: [start()],
      edges: [],
    }),
  },
]

export function fromTemplate(t: Template, ctx: TemplateContext): Flow {
  return { ...t.build(ctx), id: nid(), enabled: false }
}

export const newNode = (
  data: FlowNodeData,
  position: { x: number; y: number },
): FlowNode => ({
  id: nid(),
  position,
  data,
})
