import z from '@deepseek-ai/schemastery'
import { format as utilFormat } from 'node:util'

export const name = 'logs'
export const inject = ['commands']

export const Config = z.object({
  ring: z.number().step(1).min(100).max(20000).default(2000),
  stderr: z.object({
    enabled: z.boolean().default(true),
    types: z.dict(z.union(['error', 'warn', 'info', 'debug', 'off'])).default({}),
  }).default({}),
})

const SEVERITY = ['error', 'warn', 'info', 'debug']

/** Should a message from logger `name` of this `type` pass, under the `types` config map? */
export function allowed(types, name, type) {
  const own = (key) => (types !== null && typeof types === 'object' && Object.hasOwn(types, key) ? types[key] : undefined)
  const setting = own(name) ?? own('default') ?? 'warn'
  if (setting === 'off') return false
  const t = SEVERITY.indexOf(type)
  if (t === -1) return true
  return t <= SEVERITY.indexOf(setting)
}

const two = (n) => String(n).padStart(2, '0')

export function formatLine(m) {
  let text
  try {
    const args = [...m.args]
    // cordis templates use %C and %c, which util.format leaves literal; map both to %s.
    if (typeof args[0] === 'string') args[0] = args[0].replace(/%([Cc])/g, '%s')
    text = utilFormat(...args)
  } catch { try { text = String(m.args?.[0]) } catch { text = '[unprintable]' } }
  const clock = Number.isFinite(m.ts)
    ? ((d) => `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`)(new Date(m.ts))
    : '??:??:??'
  return `${clock} ${m.name} ${m.type} ${text}`
}

const SINCE = /^(\d+)([smh])$/
const UNIT_MS = { s: 1000, m: 60000, h: 3600000 }

export function parseArgs(rawInput = '') {
  const out = { limit: 50 }
  const words = String(rawInput ?? '').trim().split(/\s+/).filter(Boolean)
  for (let i = 0; i < words.length; i += 1) {
    const flag = words[i]
    const value = words[i + 1]
    const need = () => { if (value === undefined) throw `${flag} needs a value` }
    try {
      if (flag === '--level') { need(); if (!SEVERITY.includes(value)) throw `--level must be one of ${SEVERITY.join(', ')}`; out.level = value }
      else if (flag === '--name') { need(); out.name = value }
      else if (flag === '--grep') { need(); out.grep = value.toLowerCase() }
      else if (flag === '--since') { need(); const m = SINCE.exec(value); if (!m) throw '--since wants <n>s, <n>m or <n>h'; out.sinceMs = Number(m[1]) * UNIT_MS[m[2]] }
      else if (flag === '--limit') { need(); const n = Number(value); if (!Number.isInteger(n) || n < 1 || n > 500) throw '--limit must be 1 to 500'; out.limit = n }
      else throw `unknown flag ${flag}`
      i += 1
    } catch (msg) {
      return { error: `logs: ${msg}. Usage: /logs [--level warn] [--name x] [--grep text] [--since 5m] [--limit 50]` }
    }
  }
  return out
}

export function apply(ctx, config = {}, internals = {}) {
  const realStderr = internals.write === undefined
  const write = internals.write ?? ((line) => process.stderr.write(line + '\n'))
  const now = internals.now ?? Date.now
  const cfg = { ring: 2000, ...config, stderr: { enabled: true, types: {}, ...config?.stderr } }
  const ring = []
  let seeded = 0
  const push = (m) => { ring.push(m); if (ring.length > cfg.ring) ring.shift() }

  // Seed from the built-in buffer. Best effort: pre-mount records only ever
  // contain error and info, because the buffer exporter drops warn and debug
  // (cordis level trap, see the README).
  try {
    // Inside a plugin fiber ctx.logger is a per-plugin Logger instance; the
    // service (which owns the buffer) is reachable as .service. Try both.
    const buffer = ctx.logger.buffer ?? ctx.logger.service?.buffer
    if (Array.isArray(buffer)) {
      for (const m of [...buffer].sort((a, b) => a.sn - b.sn)) push(m)
      seeded = buffer.length
    }
  } catch { /* no buffer, start empty */ }
  let lastSn = ring.length ? ring[ring.length - 1].sn : -Infinity

  // process.stderr fails asynchronously (an 'error' event, not a throw) when the
  // pipe closes, e.g. the tee reading it dies; without a listener that kills the host.
  // Cordis's exporter disposer also deletes the most recently registered exporter
  // rather than its own (upstream bug, see README), so a stale copy of ours may
  // survive a reload: the active flag makes it inert.
  let active = true
  ctx.effect(() => {
    const swallow = () => {}
    if (realStderr) process.stderr.on('error', swallow)
    return () => {
      active = false
      if (realStderr) process.stderr.off('error', swallow)
    }
  }, 'logs: lifecycle')

  ctx.logger.exporter({
    levels: { default: 3 },
    export: (m) => {
      try {
        if (!active) return
        if (m.sn <= lastSn) return
        lastSn = m.sn
        push(m)
        if (cfg.stderr.enabled && allowed(cfg.stderr.types, m.name, m.type)) write(formatLine(m))
      } catch { /* a log sink must never throw */ }
    },
  })

  ctx.effect(() => ctx.commands.register({
    name: 'logs',
    description: 'Show recent plugin log lines',
    input: { hint: '[--level warn] [--name x] [--grep text] [--since 5m] [--limit 50]' },
    handler: (invocation) => {
      const q = parseArgs(invocation.rawInput)
      if (q.error) return { kind: 'error', text: q.error }
      const cutoff = q.sinceMs === undefined ? undefined : now() - q.sinceMs
      const level = { default: q.level ?? 'debug' }
      const matches = ring.filter((m) =>
        allowed(level, m.name, m.type)
        && (q.name === undefined || m.name === q.name)
        && (cutoff === undefined || m.ts >= cutoff)
        && (q.grep === undefined || formatLine(m).toLowerCase().includes(q.grep)))
      const shown = matches.slice(-q.limit)
      if (shown.length === 0) return { kind: 'success', text: 'logs: no matching records' }
      const header = `logs: ${shown.length} of ${matches.length} records shown (ring ${cfg.ring}, buffer seeded ${seeded})`
      return { kind: 'success', text: [header, ...shown.map(formatLine)].join('\n') }
    },
  }), 'logs: /logs command')
}
