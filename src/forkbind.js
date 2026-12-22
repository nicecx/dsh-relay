/**
 * 分叉会话自动跟绑。
 *
 * DSH 普通 fork 不记录 parentSession（0.2.1-rc.3 起是有意的），所以不能直接看
 * 父会话 id。这里用 fork 的 `header.isSeeded`（无 origin 表示普通 fork）识别，
 * 再用 `inheritedEventCount` 指向的继承前缀边界事件，和当前绑定的 live 源会话比对，
 * 匹配成功才把通道绑定/最近上下文移到新 fork。
 */

function eventsOf(session) {
  try {
    return typeof session?.snapshotEvents === 'function'
      ? session.snapshotEvents()
      : (session?.events ?? [])
  } catch {
    return []
  }
}

/** 普通 fork：有 fork 继承前缀，但没有 subagent/side/rewind 的 origin。 */
export function isOrdinaryFork(session) {
  const header = session?.header
  if (header === undefined || header === null) return false
  return header.isSeeded === true && header.origin === undefined && !header.delegationDepth
}

/**
 * 子会话的继承前缀是否来自这个源会话。
 * 比较前缀最后一事件（seq/time/type/data 的 JSON）；fork 必须复制同一前缀。
 */
export function forkMatchesSource(child, source) {
  if (!isOrdinaryFork(child) || source === undefined || source === null) return false
  const cut = Number(child.inheritedEventCount)
  if (!Number.isSafeInteger(cut) || cut <= 0) return false
  const childEvents = eventsOf(child)
  const sourceEvents = eventsOf(source)
  if (childEvents.length < cut || sourceEvents.length < cut) return false
  const childBoundary = childEvents[cut - 1]
  const sourceBoundary = sourceEvents[cut - 1]
  if (childBoundary === undefined || sourceBoundary === undefined) return false
  try {
    return JSON.stringify(childBoundary) === JSON.stringify(sourceBoundary)
  } catch {
    return childBoundary.seq === sourceBoundary.seq
      && childBoundary.time === sourceBoundary.time
      && childBoundary.type === sourceBoundary.type
  }
}

/**
 * 监听新的 live 会话；普通 fork 的继承前缀命中某条通道的绑定/最近会话时，
 * 把该通道的 boundSessions 和 channelContexts 平移到子会话。
 */
export function attachForkBinding(ctx, relay) {
  const { store, log } = relay
  const startedAt = Date.now()

  return ctx.on('session/created', (session) => {
    if (!isOrdinaryFork(session)) return
    // 忽略启动/热重载时恢复的旧 fork，只跟随插件本次加载之后新创建的分叉。
    if (!(Number(session.header?.createdAt ?? 0) >= startedAt)) return

    const childId = String(session.id)
    const bound = store.state.boundSessions ?? {}
    const contexts = store.state.channelContexts ?? {}
    const candidates = new Set()
    for (const sid of Object.values(bound)) if (sid) candidates.add(String(sid))
    for (const sid of Object.values(contexts)) if (sid) candidates.add(String(sid))
    candidates.delete(childId)

    const matched = new Set()
    for (const sid of candidates) {
      let source
      try {
        source = ctx.sessions?.get?.(sid)
      } catch {
        source = undefined
      }
      if (source !== undefined && forkMatchesSource(session, source)) matched.add(sid)
    }
    if (matched.size === 0) return

    for (const [channel, sid] of Object.entries(bound)) {
      if (matched.has(String(sid))) store.setBoundSession(channel, childId)
    }
    for (const [channel, sid] of Object.entries(contexts)) {
      if (matched.has(String(sid))) store.setChannelContext(channel, childId)
    }
    try {
      log?.info?.('dsh-relay: 会话 %s 从绑定会话 %s 分叉，自动跟绑', childId, [...matched].join(','))
    } catch { /* 日志失败不影响绑定 */ }
  }, { global: true })
}
