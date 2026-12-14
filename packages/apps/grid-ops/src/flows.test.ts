import { describe, expect, it } from 'vitest'
import {
  compileDoc,
  compileFlow,
  decodeDoc,
  encodeDoc,
  type Flow,
  fromTemplate,
  TEMPLATES,
} from './flows'

const ctx = { modules: ['7', '8'] }

describe('compileFlow', () => {
  it('turns every template into at least one rule, without problems', () => {
    for (const t of TEMPLATES.filter((x) => x.key !== 'blank')) {
      const r = compileFlow(fromTemplate(t, ctx))
      expect(r.problems).toEqual([])
      expect(r.rules.length).toBeGreaterThan(0)
    }
  })
  it('gives night mode two rules, one per branch', () => {
    const f = fromTemplate(TEMPLATES.find((t) => t.key === 'night-mode')!, ctx)
    const r = compileFlow({ ...f, enabled: true })
    expect(r.rules).toHaveLength(2)
    expect(r.rules[0].enabled).toBe(true)
    expect(r.rules[0].actions[0]).toEqual({
      kind: 'switch',
      target: 'module',
      componentId: '8',
      on: false,
    })
  })
  it('keeps actions in path order', () => {
    const f = fromTemplate(
      TEMPLATES.find((t) => t.key === 'trip-recovery')!,
      ctx,
    )
    const r = compileFlow(f)
    expect(r.rules[0].actions.map((a) => a.kind)).toEqual(['shed', 'switch'])
  })
  it('skips a path with a condition after an action', () => {
    const f: Flow = {
      id: 'f',
      name: 'x',
      enabled: true,
      cooldownSec: 60,
      nodes: [
        { id: 's', position: { x: 0, y: 0 }, data: { kind: 'start' } },
        {
          id: 'a',
          position: { x: 0, y: 0 },
          data: { kind: 'action', action: { kind: 'shed' } },
        },
        {
          id: 'c',
          position: { x: 0, y: 0 },
          data: { kind: 'condition', condition: { kind: 'gridTripped' } },
        },
      ],
      edges: [
        { id: '1', source: 's', target: 'a' },
        { id: '2', source: 'a', target: 'c' },
      ],
    }
    const r = compileFlow(f)
    expect(r.rules).toHaveLength(0)
    expect(r.problems.length).toBeGreaterThan(0)
  })
  it('survives a loop', () => {
    const f: Flow = {
      id: 'f',
      name: 'x',
      enabled: true,
      cooldownSec: 60,
      nodes: [
        { id: 's', position: { x: 0, y: 0 }, data: { kind: 'start' } },
        {
          id: 'c',
          position: { x: 0, y: 0 },
          data: { kind: 'condition', condition: { kind: 'gridTripped' } },
        },
        {
          id: 'a',
          position: { x: 0, y: 0 },
          data: { kind: 'action', action: { kind: 'shed' } },
        },
      ],
      edges: [
        { id: '1', source: 's', target: 'c' },
        { id: '2', source: 'c', target: 'a' },
        { id: '3', source: 'a', target: 'c' },
      ],
    }
    expect(() => compileFlow(f)).not.toThrow()
  })
})

describe('doc encoding', () => {
  it('round-trips and stays well under the 32 kB limit with every template', () => {
    const doc = {
      v: 1 as const,
      flows: TEMPLATES.map((t) => fromTemplate(t, ctx)),
    }
    const bytes = encodeDoc(doc)
    expect(bytes.length).toBeLessThan(32_000)
    expect(decodeDoc(bytes)).toEqual(doc)
    expect(compileDoc(doc).length).toBeGreaterThan(0)
  })
  it('reads empty bytes as no doc', () => {
    expect(decodeDoc(new Uint8Array())).toBeNull()
  })
})
