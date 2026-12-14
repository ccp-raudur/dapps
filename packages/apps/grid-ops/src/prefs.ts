// Local settings per creation, kept in the browser (localStorage).
import type { Rule, ShedSettings } from './grid'

export interface Prefs extends ShedSettings {
  auto: boolean
  rules: Rule[]
}

export interface LogEntry {
  at: number
  what: string
  reason: string
  digest?: string
  error?: string
}

const key = (tenant: string, creation: string, part: string) =>
  `grid-ops:${tenant}:${creation}:${part}`

export const DEFAULT_PREFS: Prefs = {
  priorities: [],
  minFuelMinutes: 0,
  firmOnly: false,
  auto: false,
  rules: [],
}

export function loadPrefs(tenant: string, creation: string): Prefs {
  try {
    const raw = localStorage.getItem(key(tenant, creation, 'prefs'))
    if (raw) return { ...DEFAULT_PREFS, ...(JSON.parse(raw) as Partial<Prefs>) }
  } catch {
    // unreadable settings: start fresh
  }
  return { ...DEFAULT_PREFS }
}

export function savePrefs(tenant: string, creation: string, p: Prefs): void {
  localStorage.setItem(key(tenant, creation, 'prefs'), JSON.stringify(p))
}

export function loadLog(tenant: string, creation: string): LogEntry[] {
  try {
    const raw = localStorage.getItem(key(tenant, creation, 'log'))
    if (raw) return JSON.parse(raw) as LogEntry[]
  } catch {
    // ignore
  }
  return []
}

export function saveLog(
  tenant: string,
  creation: string,
  log: LogEntry[],
): void {
  localStorage.setItem(
    key(tenant, creation, 'log'),
    JSON.stringify(log.slice(0, 200)),
  )
}
