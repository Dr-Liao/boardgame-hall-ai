import test from 'node:test'
import assert from 'node:assert/strict'
import { createCardViews } from '../../lib/card-views.js'
import arkham from '../../games/arkhamhorror/index.js'
import { AGENDAS, scenario } from '../../games/arkhamhorror/content/campaigns/theFeastOfHemlockVale/scenarios/fateOfTheVale/definition.js'
import { enemy, fixture } from '../../games/arkhamhorror/tests/core-fixture.mjs'
import { createOnlineFixture, waitFor } from './helpers/online.mjs'

test('continuous card viewing uses a strict host deadline, restarts on a new view and submits once', () => {
  let now = 0, current = true, busy = false, sequence = 0
  const timers = new Map(), expired = []
  const session = {}, member = 'viewer', seat = 1
  const views = createCardViews({
    ruleFor: (_session, _seat, enemyId) => enemyId === 'emissary' ? { key: 'gaze', durationMs: 15_000 } : null,
    isCurrent: () => current,
    submit: view => { if (busy) return false; expired.push(view.viewId); return true },
    now: () => now,
    schedule: (callback, delay) => { timers.set(++sequence, { callback, time: now + delay }); return sequence },
    cancel: id => timers.delete(id),
  })
  const clock = (time) => {
    for (;;) {
      const next = [...timers.entries()].sort((a, b) => a[1].time - b[1].time)[0]
      if (!next || next[1].time > time) break
      timers.delete(next[0]); now = next[1].time; next[1].callback()
    }
    now = time
  }
  const set = (viewId, viewing = true, enemyId = 'emissary') => views.update(session, seat, member, { viewId, viewing, enemyId })
  assert.equal(set('different-card', true, 'other').durationMs, undefined)
  assert.equal(set('closed').durationMs, 15_000)
  clock(12_000); set('closed'); set('closed', false)
  clock(15_001)
  assert.deepEqual(expired, [])
  assert.equal(set('closed').durationMs, undefined, 'a delayed duplicate cannot reopen a view')
  set('reopened')
  clock(25_001); assert.equal(set('reopened').durationMs, 5000)
  clock(30_001); assert.deepEqual(expired, [], 'exactly fifteen seconds is safe')
  busy = true
  clock(30_002); set('reopened', false)
  busy = false
  clock(30_029); assert.deepEqual(expired, ['reopened'], 'late close cannot erase a confirmed timeout')
  clock(45_000); assert.deepEqual(expired, ['reopened'])
  set('lost-presence')
  clock(60_001); assert.deepEqual(expired, ['reopened'], 'an abandoned tab stops renewing its view')
  set('disconnect')
  clock(70_001); set('disconnect')
  current = false; views.prune()
  clock(75_002); assert.deepEqual(expired, ['reopened'])
  views.clear()
})

test('10652 10653 10654 联机客人凝视超时，由房主提交并广播，普通行动无法伪造', async t => {
  const mod = {
    ...arkham,
    createState() {
      const state = fixture('01001', 2)
      state.scenario = structuredClone(scenario)
      state.campaign.id = 'theFeastOfHemlockVale'
      state.agendas = structuredClone(AGENDAS)
      state.humanSeats = [0, 1]
      enemy(state, { code: '10662a', engagedSeat: null })
      return state
    },
    cardViewRule(state, seat, enemyId) {
      const rule = arkham.cardViewRule(state, seat, enemyId)
      return rule && { ...rule, durationMs: 450 }
    },
  }
  const { halls: [host, guest], relayUrl } = await createOnlineFixture(t, { mods: [mod] })
  const created = await host.call('create', { relayUrl, modId: mod.id, capacity: 2, fillAi: false })
  assert.equal(created.ok, true, created.error)
  const joined = await guest.call('join', { relayUrl, code: created.room.code })
  assert.equal(joined.ok, true, joined.error)
  assert.equal((await guest.call('ready', { ready: true })).ok, true)
  const started = await host.command('start')
  assert.equal(started.ok, true, started.error)
  const session = await waitFor(async () => (await guest.call('status')).session)
  assert.deepEqual(session.actingSeats, [0])
  const enemyId = session.state.enemies.find(item => item.viewDurationMs)?.id
  assert.ok(enemyId)
  const forged = await host.command('move', { revision: session.state.revision, sessionId: session.sessionId,
    move: { action: 'cardViewExpired', enemyId, ruleKey: 'cosmicEmissaryGaze' } })
  assert.equal(forged.ok, false)
  assert.match(forged.error, /仅由房主服务器提交/)

  const viewing = (viewId, open, extra = {}) => guest.command('prefs', { cardView: {
    sessionId: session.sessionId, enemyId, viewId, viewing: open, ...extra,
  } })
  assert.equal((await viewing('guest-closed', true)).durationMs, 450)
  assert.equal((await viewing('guest-closed', false)).ok, true)
  assert.equal((await viewing('guest-reopened', true, { seat: 0, elapsedMs: 30_000 })).durationMs, 450)
  await new Promise(resolve => setTimeout(resolve, 500))
  await viewing('guest-reopened', true)
  const updated = await waitFor(async () => {
    const value = await guest.call('status')
    return value.session?.state.investigators[1].defeated && value.session
  }, 10_000, '客人发疯快照')
  assert.equal(updated.state.revision, session.state.revision + 1)
  assert.equal(updated.state.investigators[0].defeated, false)
  assert.equal(updated.state.currentSeat, 0)
  assert.equal((await host.call('status')).session.state.investigators[1].defeated, true)
})
