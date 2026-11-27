// Wall time is kept at the host. Only an expired view becomes a replayable move.
export function createCardViews({ ruleFor, isCurrent, submit, now = () => performance.now(), schedule = setTimeout, cancel = clearTimeout }) {
  const sessions = new Map()
  const lastViews = new WeakMap()
  const leaseMs = 6000

  function remove(view) {
    cancel(view.timer)
    const views = sessions.get(view.session)
    if (views?.get(view.seat) !== view) return
    views.delete(view.seat)
    if (views.size === 0) sessions.delete(view.session)
  }

  function arm(view, delay) {
    cancel(view.timer)
    view.timer = schedule(() => expire(view), delay)
    view.timer?.unref?.()
  }

  function expire(view) {
    if (sessions.get(view.session)?.get(view.seat) !== view) return
    if (!isCurrent(view) || ruleFor(view.session, view.seat, view.enemyId)?.key !== view.rule.key) return remove(view)
    const left = view.deadline - now()
    if (left >= 0) return arm(view, Math.floor(left) + 1)
    if (!view.confirmed) {
      const grace = view.deadline + leaseMs - now()
      return grace > 0 ? arm(view, Math.ceil(grace)) : remove(view)
    }
    if (view.deadline - view.lastSeen > leaseMs) return remove(view)
    // A host command already inside the session lock finishes first. Once the
    // deadline has passed, a late close cannot erase the pending consequence.
    if (!submit(view)) return arm(view, 25)
    remove(view)
  }

  function update(session, seat, memberId, { viewing, viewId, enemyId }) {
    const old = sessions.get(session)?.get(seat)
    if (old && now() > old.deadline) {
      // Require a report from the still-open view or its close. A crashed or
      // abandoned tab cannot lose an investigator just by leaving a timer behind.
      if (old.viewId === viewId && now() <= old.deadline + leaseMs) old.confirmed = true
      expire(old)
    }
    const active = sessions.get(session)?.get(seat)
    if (!viewing) {
      if (active?.viewId === viewId && now() <= active.deadline) remove(active)
      return { ok: true }
    }
    if (active?.viewId === viewId || lastViews.get(session)?.get(seat) === viewId) {
      if (active?.viewId === viewId && now() <= active.deadline) active.lastSeen = now()
      return { ok: true, ...(active?.viewId === viewId ? { durationMs: Math.max(0, active.deadline - now()) } : {}) }
    }
    if (active?.confirmed) return { ok: true }
    if (active) remove(active)
    const rule = ruleFor(session, seat, enemyId)
    if (!rule || !Number.isSafeInteger(rule.durationMs) || rule.durationMs <= 0) return { ok: true }
    const views = sessions.get(session) || new Map()
    const last = lastViews.get(session) || new Map()
    const started = now()
    const view = { session, seat, viewId, enemyId, memberId, rule, deadline: started + rule.durationMs, lastSeen: started, timer: null }
    if (!isCurrent(view)) return { ok: true }
    views.set(seat, view)
    sessions.set(session, views)
    last.set(seat, viewId)
    lastViews.set(session, last)
    arm(view, rule.durationMs + 1)
    return { ok: true, durationMs: rule.durationMs }
  }

  function prune() {
    for (const views of sessions.values()) for (const view of views.values()) {
      if (!isCurrent(view) || ruleFor(view.session, view.seat, view.enemyId)?.key !== view.rule.key) remove(view)
    }
  }

  return { update, prune, clear() { for (const views of sessions.values()) for (const view of views.values()) remove(view) } }
}
