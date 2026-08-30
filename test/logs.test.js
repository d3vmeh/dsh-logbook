import { describe, it, expect } from 'vitest'
import { Config, allowed, apply, formatLine, name, parseArgs } from '../src/index.js'
import { Context } from '@deepseek-ai/cordis'

describe('scaffolding', () => {
  it('exports the plugin name', () => {
    expect(name).toBe('logs')
  })
})

describe('Config', () => {
  it('defaults', () => {
    const c = new Config({})
    expect(c.ring).toBe(2000)
    expect(c.stderr.enabled).toBe(true)
    expect(c.stderr.types).toEqual({})
  })
  it('accepts type overrides and rejects junk', () => {
    expect(new Config({ stderr: { types: { default: 'debug', hmr: 'off' } } }).stderr.types.hmr).toBe('off')
    expect(() => new Config({ stderr: { types: { x: 'loud' } } })).toThrow()
    expect(() => new Config({ ring: 10 })).toThrow()
  })
})

describe('allowed', () => {
  it('severity order error < warn < info < debug', () => {
    expect(allowed({}, 'p', 'error')).toBe(true)
    expect(allowed({}, 'p', 'warn')).toBe(true)
    expect(allowed({}, 'p', 'info')).toBe(false)
    expect(allowed({}, 'p', 'debug')).toBe(false)
  })
  it('per-name override, off, and default fallthrough', () => {
    const t = { default: 'error', chatty: 'debug', hmr: 'off' }
    expect(allowed(t, 'chatty', 'debug')).toBe(true)
    expect(allowed(t, 'hmr', 'error')).toBe(false)
    expect(allowed(t, 'other', 'warn')).toBe(false)
    expect(allowed(t, 'other', 'error')).toBe(true)
  })
  it('unknown type is shown', () => {
    expect(allowed({}, 'p', 'success')).toBe(true)
  })
})

describe('formatLine', () => {
  it('renders time, name, type and util.format text', () => {
    const line = formatLine({ ts: new Date('2026-08-30T14:02:11').getTime(), name: 'llm-gate', type: 'warn', args: ['queue %s (depth %d)', 'full', 3] })
    expect(line).toBe('14:02:11 llm-gate warn queue full (depth 3)')
  })
  it('falls back when args are hostile', () => {
    const bad = { toString() { throw new Error('x') } }
    expect(() => formatLine({ ts: 0, name: 'p', type: 'info', args: [bad] })).not.toThrow()
  })
})

describe('parseArgs', () => {
  it('defaults to limit 50, no filters', () => {
    expect(parseArgs('')).toEqual({ limit: 50 })
    expect(parseArgs(undefined)).toEqual({ limit: 50 })
  })
  it('parses every flag', () => {
    expect(parseArgs('--level warn --name llm-gate --grep Queue --since 5m --limit 10')).toEqual(
      { level: 'warn', name: 'llm-gate', grep: 'queue', sinceMs: 300000, limit: 10 })
  })
  it('since units s m h', () => {
    expect(parseArgs('--since 30s').sinceMs).toBe(30000)
    expect(parseArgs('--since 2h').sinceMs).toBe(7200000)
  })
  it('errors name the offender', () => {
    expect(parseArgs('--level loud').error).toContain('--level')
    expect(parseArgs('--since tomorrow').error).toContain('--since')
    expect(parseArgs('--bogus').error).toContain('--bogus')
    expect(parseArgs('--limit 0').error).toContain('--limit')
    expect(parseArgs('--name').error).toContain('--name')
  })
  it('limit clamps to 500', () => {
    expect(parseArgs('--limit 9999').error).toContain('--limit')
  })
})

function fakeCtx(buffer = []) {
  const commands = []
  const state = {}
  const disposers = []
  return {
    disposers,
    ctx: {
      effect: (f) => { disposers.push(f()) },
      logger: { buffer, exporter: (e) => { state.exporter = e } },
      commands: { register: (c) => { commands.push(c); return () => {} } },
    },
    commands, state,
  }
}
const msg = (sn, type, name = 'p', args = ['m' + sn], ts = sn) => ({ sn, ts, name, type, level: 0, args })

describe('apply', () => {
  it('registers a full-capture exporter (levels default 3) and seeds from the buffer', async () => {
    const { ctx, state, commands } = fakeCtx([msg(1, 'info'), msg(2, 'error')])
    apply(ctx, {}, { write: () => {} })
    expect(state.exporter.levels).toEqual({ default: 3 })
    state.exporter.export(msg(3, 'warn'))
    const text = (await commands[0].handler({ rawInput: '--level debug' })).text
    expect(text).toContain('m1'); expect(text).toContain('m2'); expect(text).toContain('m3')
    expect(text).toContain('buffer seeded 2')
  })
  it('stderr default: warn and error only, write errors swallowed', () => {
    const { ctx, state } = fakeCtx()
    const writes = []
    apply(ctx, {}, { write: (l) => writes.push(l) })
    state.exporter.export(msg(1, 'info'))
    state.exporter.export(msg(2, 'warn'))
    state.exporter.export(msg(3, 'error'))
    expect(writes).toHaveLength(2)
    const broken = fakeCtx()
    apply(broken.ctx, {}, { write: () => { throw new Error('EPIPE') } })
    expect(() => broken.state.exporter.export(msg(1, 'error'))).not.toThrow()
  })
  it('stderr disabled writes nothing', () => {
    const { ctx, state } = fakeCtx()
    const writes = []
    apply(ctx, { stderr: { enabled: false } }, { write: (l) => writes.push(l) })
    state.exporter.export(msg(1, 'error'))
    expect(writes).toHaveLength(0)
  })
  it('per-name off silences a plugin on stderr', () => {
    const { ctx, state } = fakeCtx()
    const writes = []
    apply(ctx, { stderr: { types: { p: 'off' } } }, { write: (l) => writes.push(l) })
    state.exporter.export(msg(1, 'error'))
    state.exporter.export(msg(2, 'error', 'other'))
    expect(writes).toHaveLength(1)
  })
  it('ring caps and evicts oldest', async () => {
    const { ctx, state, commands } = fakeCtx()
    apply(ctx, { ring: 100 }, { write: () => {} })
    for (let i = 1; i <= 150; i += 1) state.exporter.export(msg(i, 'info'))
    const text = (await commands[0].handler({ rawInput: '--limit 500 --level debug' })).text
    expect(text).not.toContain('m50\n')
    expect(text).toContain('m150')
    expect(text).toContain('100 of 100')
  })
  it('duplicate sn from the seeded buffer is not double counted', async () => {
    const { ctx, state, commands } = fakeCtx([msg(5, 'info')])
    apply(ctx, {}, { write: () => {} })
    state.exporter.export(msg(5, 'info'))
    state.exporter.export(msg(6, 'info'))
    const text = (await commands[0].handler({ rawInput: '--level debug' })).text
    expect(text).toContain('2 of 2')
  })
  it('missing buffer tolerated', () => {
    const { ctx } = fakeCtx()
    delete ctx.ctx?.logger?.buffer
    const f = fakeCtx(); delete f.ctx.logger.buffer
    expect(() => apply(f.ctx, {}, { write: () => {} })).not.toThrow()
  })
})

describe('/logs', () => {
  const load = (entries, opts) => {
    const f = fakeCtx()
    apply(f.ctx, opts ?? {}, { write: () => {}, now: () => 1000000 })
    for (const e of entries) f.state.exporter.export(e)
    return f
  }
  it('filters by level, name, grep, since; oldest first; header counts', async () => {
    const f = load([
      msg(1, 'info', 'a', ['alpha'], 100),
      msg(2, 'warn', 'b', ['beta'], 999000),
      msg(3, 'error', 'a', ['gamma'], 999500),
    ])
    const all = (await f.commands[0].handler({ rawInput: '--level debug --limit 500' })).text
    expect(all.indexOf('alpha')).toBeLessThan(all.indexOf('gamma'))
    expect(all).toContain('3 of 3')
    const warned = (await f.commands[0].handler({ rawInput: '--level warn' })).text
    expect(warned).not.toContain('alpha')
    const named = (await f.commands[0].handler({ rawInput: '--name a --level debug' })).text
    expect(named).not.toContain('beta')
    const grepped = (await f.commands[0].handler({ rawInput: '--grep GAM --level debug' })).text
    expect(grepped).toContain('gamma'); expect(grepped).not.toContain('beta')
    const recent = (await f.commands[0].handler({ rawInput: '--since 5s --level debug' })).text
    expect(recent).not.toContain('alpha')
  })
  it('bad flags return a command error', async () => {
    const f = load([])
    const res = await f.commands[0].handler({ rawInput: '--level loud' })
    expect(res.kind).toBe('error')
  })
  it('empty result says so', async () => {
    const f = load([])
    expect((await f.commands[0].handler({ rawInput: '' })).text).toContain('no matching records')
  })
})

describe('level trap regression (real cordis)', () => {
  it('our exporter sees warns that the built-in buffer drops', () => {
    const ctx = new Context()
    const seen = []
    ctx.logger.exporter({ levels: { default: 3 }, export: (m) => seen.push(m.type) })
    ctx.logger.warn('W'); ctx.logger.debug('D'); ctx.logger.error('E')
    expect(seen).toEqual(['warn', 'debug', 'error'])
    expect(ctx.logger.buffer.map((m) => m.type)).not.toContain('warn')
  })
})

describe('review fixes', () => {
  it('a logger named constructor still shows its errors', () => {
    expect(allowed({}, 'constructor', 'error')).toBe(true)
    expect(allowed({ constructor: 'off' }, 'constructor', 'error')).toBe(false)
  })
  it('cordis %C and %c templates render as substitutions', () => {
    const line = formatLine({ ts: 0, name: 'hmr', type: 'warn', args: ['reload failed at %C', '/x/plugin.js'] })
    expect(line).toContain('reload failed at /x/plugin.js')
    expect(line).not.toContain('%C')
  })
  it('missing ts renders a placeholder, not NaN', () => {
    expect(formatLine({ name: 'p', type: 'info', args: ['x'] })).toContain('??:??:?? p info x')
  })
  it('after disposal the exporter goes inert (stale-exporter guard)', () => {
    const f = fakeCtx()
    const writes = []
    apply(f.ctx, {}, { write: (l) => writes.push(l) })
    f.state.exporter.export(msg(1, 'error'))
    for (const d of f.disposers) if (typeof d === 'function') d()
    f.state.exporter.export(msg(2, 'error'))
    expect(writes).toHaveLength(1)
  })
  it('default write path attaches a stderr error listener and detaches on dispose', () => {
    const before = process.stderr.listenerCount('error')
    const f = fakeCtx()
    apply(f.ctx, { stderr: { enabled: false } })
    expect(process.stderr.listenerCount('error')).toBe(before + 1)
    for (const d of f.disposers) if (typeof d === 'function') d()
    expect(process.stderr.listenerCount('error')).toBe(before)
  })
})

describe('buffer seeding through a per-plugin Logger instance', () => {
  it('reads the service buffer when ctx.logger has none of its own', async () => {
    const f = fakeCtx()
    f.ctx.logger = { service: { buffer: [msg(1, 'info')] }, exporter: (e) => { f.state.exporter = e } }
    apply(f.ctx, {}, { write: () => {} })
    const text = (await f.commands[0].handler({ rawInput: '--level debug' })).text
    expect(text).toContain('m1')
    expect(text).toContain('buffer seeded 1')
  })
})
