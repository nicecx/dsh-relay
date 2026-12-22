/**
 * dsh-relay：DSH 宿主级"远程诉求中转"插件（跨会话共享）。
 *
 * 基于 dsh-im-bridge (MIT) 的桥接模式扩展：
 * - 通道层：iMessage（AppleScript 发送 + chat.db 轮询）/ Email（IMAP+SMTP）/
 *   微信（iLink，默认禁用），Channel 契约见 channels/types.js，可继续接入
 *   Telegram / 钉钉 / 飞书 等。
 * - 编号诉求：#N 贯穿推送与应答（批准/拒绝/回答/回复），跨会话并发。
 * - 开关与会话配置：全部通过 IM 命令完成（开启/关闭、全部开启/全部关闭、
 *   /enable <sid>、/disable <sid>）。
 * - 关键修正：approval/request 与 tools/execute 监听均 { prepend: true }，
 *   排在本机答案器（api-proxy）之前；超时/未启用 → next() 转回网页 UI。
 *   上游 im-bridge 缺 prepend，在 web profile 中拿不到审批，这里修正。
 */

import { homedir } from 'node:os'
import { join, dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync, renameSync, readdirSync } from 'node:fs'
import { RelayStore } from './store.js'
import { RequestRegistry } from './requests.js'
import { routeText, HELP } from './router.js'
import { attachApprovalRelay } from './approval.js'
import { attachQuestionRelay } from './questions.js'
import { splitReply } from './chunk.js'
import { SessionMerger } from './merge.js'
import { redactSecrets, GUARDRAIL_PREFIX } from './secure.js'
import { createSemanticRouter } from './semantic.js'
import { createImessageChannel } from './channels/imessage.js'
import { createEmailChannel } from './channels/email.js'
import { createWechatChannel } from './channels/wechat.js'
import { attachTurnEndRelay } from './turnpush.js'
import { attachForkBinding } from './forkbind.js'
import { createInboxService, scanSessionRegistry, INBOX_GUARDRAIL, AUDIT_FILE } from './inbox.js'

export const name = 'dsh-relay'

/** 测试钩子：apply 后可用 testHooks.get(ctx) 取到 { dispatch, store, requests }（仅测试用） */
export const testHooks = new WeakMap()
export const inject = ['agents', 'jobs', 'sessions', 'tools']
apply.inject = ['agents', 'jobs', 'sessions', 'tools']

/** 兜底回执：可信发送者的消息没有匹配到命令时，明确说明是 dsh-relay 的回执 */
export const FALLBACK_ACK = '✅ 消息已收到（dsh-relay）。未识别到命令，发「帮助」查看用法。'

const LAST_TEXT_SNIPPET_CHARS = 600
const LONG_INPUT_ACK_CHARS = 180

const DEFAULTS = {
  enabled: true,
  approvalTimeoutSecs: 600,
  questionTimeoutSecs: 1800,
  chunkMaxChars: 1200,
  mergeTimeoutSecs: 5,
  imessagePollSecs: 5,
  emailPollSecs: 20,
  statePath: '',
  channels: {},
  /** 会话间 inbox（session-inbox）：会话间轻量消息渠道（session_send 工具 + 轮询投递） */
  inboxEnabled: true,
  inboxPollSecs: 5,
  inboxMaxBytes: 1024 * 1024,
  /** 轮次结束推送：默认关闭；turnEndPushAll=true 时所有会话都推，否则仅绑定会话 */
  turnEndPush: false,
  turnEndPushAll: false,
  /** 通道内 /sessions 回复策略：pointer=只给数量+指引（默认，防暴露）；full=完整列表；silent=不回复 */
  sessionsInChannel: 'pointer',
  /** 安全开关：允许文本注入 / 外发脱敏 */
  security: { allowInjection: false, redactSecrets: true },  // 裸文本注入默认关闭（共享通道共存安全）
}

/** 通道行是否显式启用：缺省/未写一律按禁用，避免把未配置的通道默认拉起。 */
export function channelRowEnabled(cfg, id) {
  return cfg?.channels?.[id]?.enabled === true
}

export function apply(ctx, config = {}) {
  const cfg = { ...DEFAULTS, ...config }
  const statePath = cfg.statePath || join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'dsh-relay', 'state.json')
  const stateDir = dirname(statePath)
  const store = new RelayStore(statePath)
  if (store.state.relayEnabled === undefined) {
    store.setRelayEnabled(cfg.enabled)
    store.flush() // 首次默认值立即落盘
  }
  // 会话范围：配置可显式限定（如"仅当前对话"），未提供时保持持久化状态（默认全部开启）
  if (typeof cfg.allSessions === 'boolean') {
    store.setAllSessions(cfg.allSessions)
    store.clearSessionOverrides()
  }
  for (const [sid, on] of Object.entries(cfg.sessionOverrides ?? {})) {
    store.setSessionEnabled(sid, on)
  }
  // 轮次结束推送：首次启动取配置默认值，之后由 /relay turn-end 持久修改
  if (typeof store.state.turnEndPush !== 'boolean') {
    store.state.turnEndPush = cfg.turnEndPush === true
    store.saveSoon()
  }
  if (typeof store.state.turnEndPushAll !== 'boolean') {
    store.state.turnEndPushAll = cfg.turnEndPushAll === true
    store.saveSoon()
  }

  const security = { ...(DEFAULTS.security), ...(cfg.security ?? {}) }

  const logger = ctx.logger(name)
  const log = {
    debug: (...a) => logger.debug(...a),
    info: (...a) => logger.info(...a),
    warn: (...a) => logger.warn(...a),
  }

  // ---- 待办快照持久化（命令行罗列/重启恢复共用） ----
  const pendingPath = join(stateDir, 'pending.json')
  const persistPending = (snapshot) => {
    try {
      mkdirSync(stateDir, { recursive: true })
      const tmp = `${pendingPath}.tmp`
      writeFileSync(tmp, JSON.stringify({ updatedAt: Date.now(), pending: snapshot }))
      renameSync(tmp, pendingPath)
    } catch (err) {
      log.warn('pending 快照写盘失败:', err)
    }
  }
  let restored = []
  try {
    const raw = JSON.parse(readFileSync(pendingPath, 'utf8'))
    if (Array.isArray(raw.pending)) restored = raw.pending
  } catch { /* 无快照或损坏：忽略 */ }

  const requests = new RequestRegistry(persistPending)
  requests.restore(restored)

  // ---- 会话工具 ----

  let lastActiveSessionId = ''
  let lastChannelId = ''

  const sessionTitle = (session) => {
    try {
      const t = ctx.get('sessionTitle')?.get(session)?.title
      if (t) return t
    } catch { /* 忽略 */ }
    return String(session.id)
  }

  const sessionLabel = (session) => `${sessionTitle(session)}（${session.id}）`

  const lastAssistantText = (session) => {
    let events = []
    try {
      events = typeof session.snapshotEvents === 'function'
        ? session.snapshotEvents()
        : (session.events ?? [])
    } catch { return '' }
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i]
      if (ev.type !== 'assistant/message') continue
      const text = ev.data.message.content
        .filter((b) => b.type === 'text')
        .map((b) => b.text ?? '')
        .join('')
        .trim()
      if (text) return [...text].slice(0, LAST_TEXT_SNIPPET_CHARS).join('')
    }
    return ''
  }

  // ---- 消息注入 ----

  const injectToSession = async (sid, text) => {
    if (!security.allowInjection) return '文本注入已禁用（security.allowInjection=false，仅可批准/拒绝/回答诉求）。'
    const id = String(sid)
    if (!id) return '还没有活跃会话。请先开始一个任务，或用 /bind <会话id> 绑定。'
    const agent = ctx.agents.get(id)
    if (!agent) return `会话 ${id} 当前没有运行中的 agent，无法注入。`
    agent.followup({
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text: `${GUARDRAIL_PREFIX}\n${text}` }],
      source: { kind: 'plugin', plugin: name, form: 'relay' },
    })
    log.info(`通道消息已注入会话 ${id}`)
    return text.length >= LONG_INPUT_ACK_CHARS ? '收到，处理中，稍后给你完整回复。' : ''
  }

  /**
   * 注入目标：只返回**显式绑定**的会话（/bind 或配置 boundSessions）。
   * 不再跟随"最近活跃会话"——否则通道消息会注入到用户正在使用的任何对话
   * （如科幻小说对话），造成跨对话污染。
   */
  const boundSessionFor = (channelId) => store.boundSession(channelId)

  // 配置可预设绑定（如 boundSessions: { imessage: 'session-xxx' }）
  for (const [ch, sid] of Object.entries(cfg.boundSessions ?? {})) {
    store.setBoundSession(ch, sid)
  }

  // ---- 通道注册 ----

  const channels = []

  const pushInbound = ({ channelId, senderId, messageId, text, alreadySeen = false }) => {
    // 去重：已 mark 过则跳过。iMessage 通道在 poll 里已先 mark（含自身推送/前缀排除的消息，
    // 保证水位推进），因此 imessage 传 alreadySeen=true 跳过这里的二次查重；
    // 其他通道（email/wechat）仍在此处统一去重。
    if (!alreadySeen && store.checkAndMark(channelId, messageId)) return
    const channel = channels.find((c) => c.id === channelId)
    if (channel === undefined) return
    if (!channel.isTrusted(senderId)) {
      log.warn('%s: 忽略未授权发送方消息: %s', channelId, senderId)
      return
    }
    void dispatch(text, channelId, senderId).then((reply) => {
      // 回执兜底（2026-08-20）：可信发送者的消息绝不静默——dispatch 返回空时
      // 也给一条轻量确认，让用户知道已收到（纯聊天文本/无操作命令均覆盖）。
      if (reply === undefined || reply === '') {
        reply = FALLBACK_ACK
      }
      channel.send(reply).catch((err) => log.warn('%s: 回执发送失败:', channelId, err))
    })
  }

  const resolveSecret = async (ref) => {
    const credentials = ctx.get('credentials')
    if (credentials === undefined || !ref) return undefined
    try {
      const resolved = await credentials.resolve(ref)
      return resolved?.value
    } catch { /* 无效引用或不可用：返回未配置 */ }
    return undefined
  }

  /** 每个通道一个可变 deps（signal 在启动时注入；watchdog 服务由 dsh-task-watchdog 提供） */
  const channelDeps = Object.fromEntries(['imessage', 'email', 'wechat'].map((id) => [id, {
    store,
    log,
    pushInbound,
    chunkMaxChars: cfg.chunkMaxChars,
    stateDir,
    resolveSecret,
    watchdog: ctx.get('watchdog'),
    pollSecs: id === 'imessage' ? cfg.imessagePollSecs : cfg.emailPollSecs,
    signal: undefined,
  }]))

  channels.push(
    createImessageChannel(cfg.channels?.imessage ?? {}, channelDeps.imessage),
    createEmailChannel(cfg.channels?.email ?? {}, channelDeps.email),
    createWechatChannel(cfg.channels?.wechat ?? {}, channelDeps.wechat),
  )

  // 启动条件：行配置 enabled && 状态开关 && 配置完备。
  // 必须显式 enabled: true；缺省（例如 profile 覆盖 config 时没写 wechat）按禁用处理，
  // 否则微信的 configured() 恒为 true，会被意外拉起扫码登录轮询。
  const channelActive = (ch) => {
    const rowEnabled = channelRowEnabled(cfg, ch.id)
    return rowEnabled && store.channelEnabled(ch.id, true) && ch.configured()
  }

  /** 当前可用的通道（用于诉求推送与应答） */
  const activeChannels = () => channels.filter(channelActive)

  const hasActiveChannels = () => activeChannels().length > 0

  /** 把一条文本推送到所有活动通道（失败仅记日志） */
  const pushAll = (text, meta) => {
    for (const channel of activeChannels()) {
      // 记录该通道的最近对话：无编号回复默认续接这个会话（iMessage 语义）
      if (meta.sessionId) store.setChannelContext(channel.id, meta.sessionId)
      channel.send(text).catch((err) => log.warn('%s: 推送失败（诉求 #%s）:', channel.id, meta.number, err))
    }
  }

  /** LLM 语义理解兜底（llm/agentDefaultModel 服务可用时） */
  const semantic = createSemanticRouter({ ctx, log })

  // ---- 命令调度 ----

  const staleReply = (number, kind) => `已收到你对 #${number} 的回答，但该诉求已因服务重启失效（原${kind === 'question' ? '提问' : '审批'}任务已中断），回答未能投递。如需继续，请重新发起或在本机处理。当前待办：${pendingListText()}`

  /**
   * 外来编号判定：编号既不在 pending 也不是本插件历史诉求、且当前没有任何待办时，
   * 消息大概率是发给同通道其他 agent（如 ops-agent）的，应静默忽略，
   * 避免在别人的对话里插嘴。
   */
  const foreignNumber = (number) => !requests.has(number) && !requests.hasHint(number) && requests.size === 0

  /** 诉求已结束（已应答/超时/电脑端处理）后的迟到回复提示（不注入，避免污染会话） */
  const closedRequestReply = (number) => `诉求 #${number} 已结束（已在电脑端处理或超时），无需再应答。如需继续，请发普通文本或「回复 #${number} <文本>」。`

  const pendingListText = () => {
    if (requests.size === 0) return '无'
    const lines = []
    for (const entry of requests.list('approval')) lines.push(`  #${entry.number} 审批（会话 ${entry.sessionId}）`)
    for (const entry of requests.list('question')) lines.push(`  #${entry.number} 提问（会话 ${entry.sessionId}）`)
    for (const entry of requests.snapshot().filter((e) => e.stale)) {
      lines.push(`  #${entry.number} ${entry.kind === 'approval' ? '审批' : '提问'}（会话 ${entry.sessionId}，已随重启失效）`)
    }
    return '\n' + lines.join('\n')
  }

  /** 给语义理解用的待办摘要（短文本） */
  const pendingSummary = () => {
    const items = requests.snapshot().filter((e) => !e.stale)
    if (items.length === 0) return '无'
    return items.map((e) => `#${e.number}=${e.kind === 'approval' ? '审批' : '提问'}`).join(' ')
  }

  const settleApprovalEntry = (entry, verdict, label) => {
    const result = requests.answer(entry.number, verdict)
    if (result === 'stale') return staleReply(entry.number)
    if (result === 'missing') return `编号 #${entry.number} 不存在或已过期。当前待办：${pendingListText()}`
    return `${label} #${entry.number}`
  }

  const handleApprove = (number, word) => {
    if (number !== undefined) {
      const entry = requests.get(number)
      if (entry === undefined) {
        if (foreignNumber(number)) return undefined
        return closedRequestReply(number)
      }
      if (entry.kind === 'question') return settleApprovalEntry(entry, { text: word ?? '批准' }, '✅ 已回答')
      return settleApprovalEntry(entry, 'allow', '✅ 已批准')
    }
    const approvals = requests.list('approval')
    if (approvals.length === 0) return '当前没有待批准的诉求。'
    if (approvals.length === 1) return settleApprovalEntry(approvals[0], 'allow', '✅ 已批准')
    return `有多条待审批诉求，请指明编号：${pendingListText()}`
  }

  const handleReject = (number, word) => {
    if (number !== undefined) {
      const entry = requests.get(number)
      if (entry === undefined) {
        if (foreignNumber(number)) return undefined
        return closedRequestReply(number)
      }
      if (entry.kind === 'question') return settleApprovalEntry(entry, { text: word ?? '拒绝' }, '✅ 已回答')
      return settleApprovalEntry(entry, 'reject', '❌ 已拒绝')
    }
    const approvals = requests.list('approval')
    if (approvals.length === 0) return '当前没有待批准的诉求。'
    if (approvals.length === 1) return settleApprovalEntry(approvals[0], 'reject', '❌ 已拒绝')
    return `有多条待审批诉求，请指明编号：${pendingListText()}`
  }

  const handleApproveAll = () => {
    const approvals = requests.list('approval')
    if (approvals.length === 0) return '当前没有待批准的诉求。'
    const numbers = approvals.map((e) => e.number)
    for (const entry of approvals) requests.answer(entry.number, 'allow')
    return `✅ 已全部批准：${numbers.map((n) => `#${n}`).join(' ')}`
  }

  const handleRejectAll = () => {
    const approvals = requests.list('approval')
    if (approvals.length === 0) return '当前没有待批准的诉求。'
    const numbers = approvals.map((e) => e.number)
    for (const entry of approvals) requests.answer(entry.number, 'reject')
    return `❌ 已全部拒绝：${numbers.map((n) => `#${n}`).join(' ')}`
  }

  const handleAnswer = async (number, text) => {
    const entry = requests.get(number)
    if (entry === undefined) {
      // 外来编号（发给同通道其他 agent 的）静默忽略
      if (foreignNumber(number)) return undefined
      // 诉求已结束（已应答/超时/电脑端处理）：**不再自动注入**——迟到回复若注入
      // 会污染该诉求所属会话（历史教训：回复「#N 批准」被塞进别的对话）。
      // 明确提示用户；如需继续，可用普通文本或「回复 #N <文本>」显式注入。
      return closedRequestReply(number)
    }
    if (entry.stale) return staleReply(number, entry.kind)
    if (entry.kind === 'approval') {
      // 审批诉求收到自由文本 → 视为"回复"注入会话
      const ack = await injectToSession(entry.sessionId, text)
      return ack || `✅ 已把回复注入会话 ${entry.sessionId}（审批 #${number} 仍待批准/拒绝）`
    }
    const result = requests.answer(number, { text })
    if (result === 'stale') return staleReply(number)
    return `✅ 已回答 #${number}`
  }

  const handleReply = async (number, text) => {
    const sid = requests.sessionOf(number)
    if (sid === undefined) return foreignNumber(number) ? undefined : `找不到编号 #${number} 对应的会话。`
    if (requests.isStale(number)) return staleReply(number)
    // 显式注入后，通道"最近对话"跟随该会话（续接一致性）
    if (lastChannelId) store.setChannelContext(lastChannelId, sid)
    const ack = await injectToSession(sid, text)
    return ack || `✅ 已注入会话 ${sid}`
  }

  const statusText = () => {
    const lines = [
      `总开关：${store.relayEnabled ? '开启' : '关闭'}`,
      `会话策略：${store.allSessions ? '全部开启' : '按白名单'}`,
    ]
    const overrides = store.sessionOverrides()
    if (Object.keys(overrides).length > 0) {
      lines.push(`单会话覆盖：${Object.entries(overrides).map(([k, v]) => `${k}=${v ? '开' : '关'}`).join(' ')}`)
    }
    for (const ch of channels) {
      lines.push(`${channelActive(ch) ? '🟢' : '⚪'} ${ch.status()}`)
    }
    lines.push(`轮次推送：${store.state.turnEndPush
      ? (store.state.turnEndPushAll ? '开启（全部会话）' : '开启（仅绑定会话）')
      : '关闭'}`)
    const bound = Object.entries(store.state.boundSessions ?? {}).filter(([, sid]) => sid)
    if (bound.length > 0) lines.push(`绑定会话：${bound.map(([ch, sid]) => `${ch} → ${sid}`).join(' ')}`)
    lines.push(`最近活跃：${lastActiveSessionId || '（无）'}`)
    lines.push(`待办诉求：${pendingListText()}`)
    return lines.join('\n')
  }

  /**
   * 全量会话列表（活跃 + 持久化，含标题/开关/状态）。
   * 通过 sessionQuery.listSessions 取全部（不只活跃），批量读标题；
   * 无 sessionQuery 时退回活跃列表。
   */
  /** 收集全量会话（活跃+持久化），返回 [{id, live}] */
  /** 收集全量会话（活跃+持久化），返回 [{id, live}] */
  const collectSessions = async () => {
    const live = new Map(ctx.sessions.list().map((s) => [String(s.id), s]))
    const rows = []
    const seen = new Set()
    const query = ctx.get('sessionQuery')
    const persistence = ctx.get('sessionPersistence')
    try {
      if (query !== undefined && typeof query.listSessions === 'function') {
        for (const r of await query.listSessions()) {
          const id = String(r.header?.id ?? r.sessionId ?? r.id)
          if (!seen.has(id)) { seen.add(id); rows.push({ id, live: Boolean(r.live) }) }
        }
      } else if (persistence !== undefined && typeof persistence.list === 'function') {
        for (const h of await persistence.list()) {
          const id = String(h.id)
          if (!seen.has(id)) { seen.add(id); rows.push({ id, live: live.has(id) }) }
        }
      }
    } catch (err) {
      log.warn('sessions 全量列表获取失败，退回活跃列表:', err)
    }
    for (const s of live.values()) {
      const id = String(s.id)
      if (!seen.has(id)) { seen.add(id); rows.push({ id, live: true }) }
    }
    return rows
  }

  /** 完整会话列表文本（供网页 /relay sessions 与 full 策略；含标题/开关/活跃） */
  const sessionsText = async () => {
    const rows = await collectSessions()
    const live = new Map(ctx.sessions.list().map((s) => [String(s.id), s]))
    const titles = new Map()
    try {
      const query = ctx.get('sessionQuery')
      if (query !== undefined && typeof query.readTitleSnapshots === 'function' && rows.length > 0) {
        for (const o of await query.readTitleSnapshots(rows.map((r) => r.id))) {
          if (o?.title?.title) titles.set(String(o.sessionId), o.title.title)
        }
      }
    } catch { /* 标题可缺省 */ }
    const lines = rows
      .sort((a, b) => Number(b.live) - Number(a.live))
      .slice(0, 40)
      .map((r) => {
        const title = titles.get(r.id) || (live.get(r.id) ? sessionTitle(live.get(r.id)) : '')
        const short = r.id.replace(/^session-/, '').slice(0, 8)
        return `${short}\t${title || '（无标题）'}\t${store.sessionEnabled(r.id) ? '开' : '关'}${r.live ? '\t●活跃' : ''}`
      })
    if (lines.length === 0) lines.push('（无会话）')
    return ['会话列表（短id\t标题\t开关\t状态）——「绑定会话 <短id>」即可切换：', ...lines, rows.length > 40 ? `…共 ${rows.length} 个会话，仅显示前 40` : ''].filter(Boolean).join('\n')
  }

  /** 通道内 /sessions 回复：按策略隔离（默认只给数量+指引，不暴露 id/标题） */
  const channelSessionsReply = async () => {
    const policy = cfg.sessionsInChannel ?? 'pointer'
    if (policy === 'silent') return undefined
    if (policy === 'full') return sessionsText()
    const rows = await collectSessions()
    const enabled = rows.filter((r) => store.sessionEnabled(r.id)).length
    return `共 ${rows.length} 个会话，其中启用 ${enabled} 个。为避免在共享通道暴露会话 id/标题，请在网页输入框执行 /relay sessions 查看完整列表。`
  }

  /**
   * 会话引用解析：last/latest = 最近活跃；完整 id；或 ≥4 位前缀（唯一匹配）。
   * 返回 undefined 表示无法唯一确定。
   */
  const resolveSessionRef = (ref) => {
    const input = String(ref ?? '').trim()
    if (input === '') return undefined
    if (input === 'last' || input === 'latest' || input === '最近') {
      if (lastActiveSessionId) return lastActiveSessionId
      return undefined
    }
    if (input.startsWith('session-') || input.length >= 12) {
      // 完整 id 或接近完整：直接按给定值处理（可能是新会话尚未进 live 列表）
      return input
    }
    const live = ctx.sessions.list().map((s) => String(s.id))
    const matches = live.filter((id) => id.startsWith(input) || id.replace(/^session-/, '').startsWith(input))
    if (matches.length === 1) return matches[0]
    if (matches.length > 1) {
      log.info('会话前缀 %s 命中多个：%s', input, matches.join(','))
      return undefined
    }
    return undefined
  }

  const dispatch = async (rawText, channelId, senderId) => {
    lastChannelId = channelId
    let r = routeText(rawText)
    // LLM 语义兜底：确定性路由判为普通文本、但疑似与诉求相关时，用小模型再解析一次
    if ((r.kind === 'chat' || r.kind === 'noop') && semantic !== undefined) {
      if (semantic.looksRequestRelated(rawText, requests.size)) {
        const classified = await semantic.classify(rawText, pendingSummary())
        if (classified !== undefined && classified.kind !== 'chat') {
          r = { ...classified, text: classified.text ?? (r.kind === 'chat' ? r.text : undefined) }
        }
      }
    }
    switch (r.kind) {
      case 'noop': return undefined
      case 'approve': return handleApprove(r.number, r.word)
      case 'reject': return handleReject(r.number, r.word)
      case 'approveAll': return handleApproveAll()
      case 'rejectAll': return handleRejectAll()
      case 'answer': return handleAnswer(r.number, r.text)
      case 'reply': return handleReply(r.number, r.text)

      case 'enable':
        store.setRelayEnabled(true)
        return '✅ 已开启 dsh-relay 诉求中转'
      case 'disable':
        store.setRelayEnabled(false)
        return '🛑 已关闭 dsh-relay（不再推送/应答诉求，命令仍可用）'
      case 'enableChannel': {
        const ch = channels.find((c) => c.id === r.channel)
        if (ch === undefined) return `未知通道 ${r.channel}（可用：imessage/email/wechat）。`
        if (!ch.configured()) return `通道 ${ch.label} 尚未配置完整，请先填写 profile 配置。`
        if (cfg.channels?.[r.channel]?.enabled === false) return `通道 ${ch.label} 未在 profile 配置中启用（需修改 cordis.patch.yml 后重启）。`
        store.setChannelEnabled(r.channel, true)
        // 重新开启：若通道曾主动停止，恢复轮询并重新注册到 watchdog
        const runner = channelRunners.get(r.channel)
        if (!runner) {
          startChannelJob(ch)
          registerChannelToWatchdog(ch)
        }
        return `✅ 已开启 ${ch.label} 通道`
      }
      case 'disableChannel': {
        const ch = channels.find((c) => c.id === r.channel)
        if (ch === undefined) return `未知通道 ${r.channel}。`
        store.setChannelEnabled(r.channel, false)
        // 主动关闭：停止通道轮询 + 通知 watchdog 停止监控（避免心跳停滞误判重启）
        const runner = channelRunners.get(r.channel)
        try { runner?.controller.abort() } catch { /* 忽略 */ }
        try { ch.stop?.() } catch { /* 忽略 */ }
        const wdOff = ctx.get('watchdog')
        if (wdOff !== undefined) {
          const jobId = channelRunners.get(r.channel)?.jobId
          if (jobId) wdOff.stop(jobId) // 用真实 jobId 通知 watchdog 主动停止
        }
        return `⏸ 已关闭 ${ch.label} 通道`
      }
      case 'enableAll':
        store.setAllSessions(true)
        store.clearSessionOverrides()
        return '✅ 全部会话开启（清空单会话覆盖）'
      case 'disableAll':
        store.setAllSessions(false)
        store.clearSessionOverrides()
        return '🛑 全部会话关闭（清空单会话覆盖）'
      case 'enableSession':
      case 'disableSession': {
        const sid = resolveSessionRef(r.sessionId)
        if (sid === undefined) return '找不到匹配的会话。用 /sessions 看列表，或用 /enable last（最近活跃）或 /enable <前缀>'
        store.setSessionEnabled(sid, r.kind === 'enableSession')
        return r.kind === 'enableSession' ? `✅ 会话 ${sid} 已开启` : `🛑 会话 ${sid} 已关闭`
      }
      case 'bind': {
        const sid = resolveSessionRef(r.sessionId)
        if (sid === undefined) return '找不到匹配的会话。用 /sessions 看列表，或用 /bind last（最近活跃）或 /bind <前缀>'
        const exists = ctx.sessions.get(sid) !== undefined
        store.setBoundSession(channelId, sid)
        store.setChannelContext(channelId, sid) // 绑定即成为该通道的续接目标
        return `✅ 已绑定会话 ${sid}${exists ? '' : '（当前非活跃会话，注入时需其 agent 在运行）'}。`
      }
      case 'unbind':
        store.setBoundSession(channelId, '')
        return '✅ 已解绑，将跟随最近活跃会话。'
      case 'sessions': return channelSessionsReply()
      case 'status': return statusText()
      case 'help': return HELP
      case 'chat': {
        // 裸文本注入默认关闭（allowInjection=false）：共享通道上其他机器人的
        // 会话里，用户发给别的 bot 的普通文本不应被本插件截胡/注入/回复——静默放过。
        if (!security.allowInjection) return undefined
        const action = merger.ingest(`${channelId}:${senderId}`, r.text)
        if (action.kind !== 'flush') return undefined
        // 无编号回复默认续接该通道的"最近对话"（诉求推送记录），其次显式绑定会话
        const target = store.channelContext(channelId) || boundSessionFor(channelId)
        return injectToSession(target, action.text)
      }
      default: return undefined
    }
  }

  // ---- 合并窗口（.. / !! / 超时合并），按 通道:发送方 隔离 ----

  const merger = new SessionMerger({
    mergeTimeoutMs: cfg.mergeTimeoutSecs * 1000,
    onSnapshot: (key, buffer) => {
      const [channelId, ...rest] = key.split(':')
      store.setMergeBuffer(channelId, rest.join(':'), buffer)
    },
    onTimeoutFlush: (key, text) => {
      const [channelId] = key.split(':')
      if (!security.allowInjection) return
      const target = store.channelContext(channelId) || boundSessionFor(channelId)
      void injectToSession(target, text)
    },
  })
  for (const [channelId, senders] of Object.entries(store.mergeBuffers())) {
    for (const [senderId, buffer] of Object.entries(senders)) {
      merger.restore(`${channelId}:${senderId}`, buffer)
    }
  }

  // ---- 诉求监听（prepend：排在本机答案器之前） ----

  const disposers = [
    attachApprovalRelay(ctx, {
      store,
      requests,
      hasActiveChannels,
      pushAll,
      sessionLabel,
      cfg,
    }),
    attachQuestionRelay(ctx, {
      store,
      requests,
      hasActiveChannels,
      pushAll,
      sessionLabel,
      cfg,
    }),
  ]

  // ---- turn/end 推送（默认关闭：轮次结束通知会把整段回复文本推到通道，易造成打扰/污染；需要时配置 turnEndPush: true） ----

  disposers.push(attachTurnEndRelay(ctx, {
    store,
    cfg,
    hasActiveChannels,
    pushAll,
    sessionLabel,
    lastAssistantText,
    turnEndPushEnabled: () => store.state.turnEndPush === true,
    turnEndPushAll: () => store.state.turnEndPushAll === true,
    trackActive: (session) => { lastActiveSessionId = String(session.id) },
    redact: (s) => (security.redactSecrets ? redactSecrets(s) : s),
    snippetMaxChars: 120,
  }))

  // ---- 分叉会话自动跟绑（普通 fork 无 parentSession，用继承前缀匹配 live 绑定源） ----

  disposers.push(attachForkBinding(ctx, { store, log }))

  // ---- 通道启动（每个通道一个 jobs 任务，便于在 UI 中查看） ----

  try {
    ctx.effect(() => ctx.jobs.attachController(name))
  } catch (err) {
    log.warn('jobs.attachController 失败（忽略）:', err)
  }

  const recent = []
  const pushLine = (line) => {
    recent.push(`${new Date().toISOString()} ${line}`)
    if (recent.length > 200) recent.splice(0, recent.length - 200)
  }
  const rawInfo = log.info
  log.info = (m, ...a) => {
    pushLine(`INFO ${m} ${a.map(String).join(' ')}`)
    rawInfo(m, ...a)
  }
  const rawWarn = log.warn
  log.warn = (m, ...a) => {
    pushLine(`WARN ${m} ${a.map(String).join(' ')}`)
    rawWarn(m, ...a)
  }

  const jobs = ctx.jobs
  /** 本实例启动的轮询 job；卸载时必须停止，否则每次热重载都会泄漏容量。 */
  const relayJobIds = new Set()

  /** 每个通道的运行句柄（watchdog 恢复时替换） */
  const channelRunners = new Map()

  /**
   * 启动单个通道的轮询 job，返回 { jobId, stop }。
   * 也是 watchdog 恢复机制的 spawn：重建通道任务时再次调用，
   * 用新 controller 替换旧句柄（旧 controller 由 watchdog kill 触发 abort）。
   */
  const startChannelJob = (channel) => {
    const controller = new AbortController()
    channelDeps[channel.id].signal = controller.signal
    // jobs.start 会同步执行 run（channel.start 在那里启动），其返回的 jobId
    // 只有 start 返回后才可知。poll 在 start() 内部循环时 beat 需要真实 jobId——
    // 用闭包 jobIdRef：先填 undefined（首次 poll 可能拿不到，beat 有 ?? 兜底），
    // start 返回后立即赋值，后续 poll 均读到真实 jobId。
    const jobIdRef = { value: undefined }
    // ctx.jobs.start 返回真实 jobId（dsh-relay-N），watchdog 用它对接任务生命周期
    const jobId = jobs.start({
      kind: 'dsh-relay',
      label: `${channel.label} 通道轮询`,
      run: () => {
        const done = channel.start().then(
          () => ({ status: 'completed' }),
          (err) => ({ status: 'failed', detail: String(err) }),
        )
        return {
          cancel: () => controller.abort(),
          done,
          readOutput: () => recent.splice(0).join('\n'),
        }
      },
    })
    relayJobIds.add(jobId)
    jobIdRef.value = jobId
    channelDeps[channel.id].jobId = jobIdRef // poll 里 beat(deps.jobId?.value ?? 兜底)
    channelRunners.set(channel.id, { controller, channel, jobId })
    return {
      jobId,
      stop: () => {
        try { controller.abort() } catch { /* 忽略 */ }
        channelRunners.delete(channel.id)
      },
    }
  }

  for (const channel of channels) {
    if (!channelActive(channel)) {
      log.info('通道 %s 未启用或未配置，跳过启动', channel.id)
      continue
    }
    startChannelJob(channel)
  }

  // ---- 通道健康监控（2026-08-20）：委托给 dsh-task-watchdog 插件 ----
  // 每个通道在 poll 循环里调用 deps.watchdog.beat(channel.id) 上报心跳；
  // 停滞/启动失败由 watchdog 插件统一诊断、自动重启、失败告警。
  // 本插件不再内置 watchdog 逻辑（单一职责，见 README 推荐）。
  // 注意：watchdog 是可选依赖（ctx.get），dsh-relay 可能先于它 apply——
  // 因此延迟到事件循环后获取，并支持短暂重试（cordis 插件按 inject 依赖解析，
  // 不依赖 watchdog 的行会先执行，需等 watchdog 的 provide 完成）。
  let watchdogSvc = undefined
  const acquireWatchdog = () => {
    watchdogSvc = ctx.get('watchdog')
    try {
      store.state.watchdogConnected = watchdogSvc !== undefined
      store.saveSoon()
    } catch { /* 忽略 */ }
    if (watchdogSvc === undefined) {
      // 未就绪：500ms 后重试（最多 5 次 = 2.5s，通常 watchdog 在此窗口内 apply）
      if ((acquireWatchdog.retries = (acquireWatchdog.retries ?? 0) + 1) <= 5) {
        setTimeout(acquireWatchdog, 500)
      } else {
        log.warn('dsh-relay: watchdog 服务 2.5s 内未就绪，通道健康监控不可用（dsh-task-watchdog 未安装？）')
      }
    } else {
      // 关键：把服务回填到通道 deps——channelDeps 在 apply 同步段取过
      // ctx.get('watchdog')（可能 undefined，watchdog 尚未 provide），不回填的话
      // poll 循环里的 watchdog?.beat 永远空转：监控只产生诊断、永远不会健康。
      for (const id of Object.keys(channelDeps)) channelDeps[id].watchdog = watchdogSvc
      // 就绪后补注册已启动的通道
      for (const channel of channels) {
        if (channelActive(channel) && !channelRunners.get(channel.id)?.registered) {
          registerChannelToWatchdog(channel)
        }
      }
    }
  }
  setTimeout(acquireWatchdog, 0)

  /** 把单个通道注册到 watchdog（启动循环与「开启通道」命令共用） */
  const registerChannelToWatchdog = (channel) => {
    if (watchdogSvc === undefined) return
    if (channelRunners.get(channel.id)?.registered) return // 已注册防重复
    const runner = channelRunners.get(channel.id)
    const jobId = runner?.jobId
    if (!jobId) {
      log.warn('watchdog: 通道 %s 尚无 jobId（jobs.start 未返回？），跳过监控注册', channel.id)
      return
    }
    const unreg = watchdogSvc.monitor({
      jobId, // 对接 ctx.jobs 的真实任务 id：任务终结/被 kill → watchdog 自动移除监控
      label: `${channel.label} 通道轮询`,
      // 恢复机制由 watchdog 全权处理（kill 旧 job → spawn 重建 → 自动重新 monitor）。
      // 消费方只提供 spawn：怎么"建一个新通道任务"。若通道已被用户主动关闭，
      // 返回空让 watchdog 停止监控（区分主动停止与意外停滞）。
      spawn: () => {
        if (!channelActive(channel) || !store.relayEnabled) {
          log.info('watchdog: 通道 %s 已被主动关闭，恢复时不再重建', channel.id)
          return undefined
        }
        log.warn('watchdog: 重建通道 %s（spawn）…', channel.id)
        // 停旧通道（旧 job 由 watchdog kill）
        try { channel.stop?.() } catch { /* 忽略 */ }
        const spawned = startChannelJob(channel)
        return spawned.jobId
      },
      persist: (diag) => {
        // 诊断快照落盘到 store（跨重启保留，供根因分析）
        try {
          const prev = Array.isArray(store.state.channelDiag) ? store.state.channelDiag : []
          store.state.channelDiag = [...prev.slice(-9), { ...diag, channelId: channel.id }]
          store.saveSoon()
        } catch (err) {
          log.warn('watchdog: 诊断落盘失败（%s）:', channel.id, err)
        }
      },
      alertSink: (msg) => {
        const alive = activeChannels().filter((c) => c.id !== channel.id)
        for (const ch of alive) {
          ch.send(msg).catch((err) => log.warn('watchdog: 告警推送失败（%s）:', ch.id, err))
        }
      },
    })
    disposers.push(unreg)
    // 标记已注册（spawn 重建后 startChannelJob 会创建新 runner，registered 随新 runner 重置）
    if (channelRunners.get(channel.id)) channelRunners.get(channel.id).registered = true
  }

  // 通道注册到 watchdog 由 acquireWatchdog（延迟获取服务）统一触发，
  // 不再在 apply 同步段注册（watchdog 可能尚未 provide）。

  // ---- 会话间 inbox（session-inbox，20260902-020 设计落地）----
  // DSH 会话间轻量消息：session_send 工具写入 <target>.jsonl（严格 append-only），
  // 独立轮询 job（jobs.start，默认 5s，复用宿主 job 机制——不新增裸定时器）检查
  // 各 inbox，目标会话活跃（ctx.agents.get 命中）即投递（role:user 帧 + INBOX_GUARDRAIL），
  // 非活跃则留存（水位不推进），激活后自然 drain。审计落 inboxDir/audit.jsonl。

  const dshHome = cfg.inboxHome || join(process.env.DSH_HOME ?? join(homedir(), '.dsh'))
  const inbox = createInboxService({ homeDir: dshHome, log, maxBytes: cfg.inboxMaxBytes })
  const deferredThrottle = new Map() // sid → 上次 deliver-deferred 审计 ts（60s 节流）
  const inboxMessageText = (msg) => {
    const head = `[会话间消息｜${msg.kind}｜来自 ${msg.from}]`
    return msg.ref ? `${head}\n${msg.text}\n（回复关联 ${msg.ref}）` : `${head}\n${msg.text}`
  }

  /** 单个 inbox tick：对每个 *.jsonl 增量读 → 活跃目标投递 + 水位推进；超限归档。 */
  const inboxTick = async () => {
    let files = []
    try {
      // 只扫会话 inbox 文件（<sid>.jsonl）：排除 audit.jsonl（025：审计文件非消息、
      // 无水位——误扫会导致每 tick 全量读 + 超限被归档改名，审计链断裂）
      files = readdirSync(inbox.inboxDir).filter(
        (f) => f.endsWith('.jsonl') && !f.startsWith('.') && f !== AUDIT_FILE,
      )
    } catch { return } // 目录不存在：无消息
    for (const f of files) {
      const sid = f.slice(0, -'.jsonl'.length)
      let got
      try { got = inbox.readNew(sid) } catch { continue }
      if (got.msgs.length === 0) {
        if (got.size > cfg.inboxMaxBytes) {
          try { inbox.archive(sid) } catch (err) { log.warn('inbox: 归档失败 (%s):', sid, err) }
        }
        continue
      }
      // 文件按目标会话分文件：该文件全部消息投给 sid 这一个目标
      const agent = ctx.agents.get(sid)
      if (!agent) {
        // 非活跃：留存不丢（水位不推进）；审计节流 60s/目标
        const last = deferredThrottle.get(sid) || 0
        if (Date.now() - last > 60_000) {
          deferredThrottle.set(sid, Date.now())
          inbox.emit({ action: 'deliver-deferred', to: sid, msgId: got.msgs[0].id, pending: got.msgs.length })
        }
        continue
      }
      deferredThrottle.delete(sid)
      let deliveredAll = true
      for (const msg of got.msgs) {
        try {
          agent.followup({
            id: randomUUID(),
            role: 'user',
            content: [{ type: 'text', text: `${INBOX_GUARDRAIL}\n${inboxMessageText(msg)}` }],
            source: { kind: 'plugin', plugin: name, form: 'session-inbox' },
          })
          inbox.emit({ action: 'deliver-ok', to: sid, msgId: msg.id, from: msg.from, kind: msg.kind })
        } catch (err) {
          deliveredAll = false
          inbox.emit({ action: 'deliver-fail', to: sid, msgId: msg.id, note: String(err) })
          break // 停止推进：剩余消息下轮自然再试（不设重试循环）
        }
      }
      if (deliveredAll) {
        // 全有全无推进：全部成功才推进水位（部分失败重投 = 宁可重复不可丢）
        inbox.advanceWater(sid, { offset: got.offset, lastReadId: got.msgs[got.msgs.length - 1].id })
      }
      if (got.size > cfg.inboxMaxBytes) {
        try { inbox.archive(sid) } catch (err) { log.warn('inbox: 归档失败 (%s):', sid, err) }
      }
    }
  }

  const inboxToolDefs = [
    {
      name: 'session_send',
      description: 'Send a message to another DSH session through the session inbox channel (20260902-020). Use for cross-session coordination/notification (e.g. tell another running session to pause work, ask it a question, or reply to its earlier message). Args: to (target session id, session-<uuid>), text (message content), kind (notice|request|coordinate, default notice), ref (optional: original msg id when replying). The from id is taken from the calling session server-side (not client-supplied). If the target session is inactive the message stays in its inbox and is delivered automatically when it becomes active. Recipient treats the message as a normal user message and decides on its own.',
      parameters: {
        type: 'object',
        properties: {
          to: { type: 'string', description: 'Target session id, e.g. session-xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx' },
          text: { type: 'string', description: 'Message text (plain text only, no command semantics)' },
          kind: { type: 'string', enum: ['notice', 'request', 'coordinate'], description: 'Message kind (default notice)' },
          ref: { type: 'string', description: 'Original msg id when replying to a received session-inbox message' },
        },
        required: ['to', 'text'],
        additionalProperties: false,
      },
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
      async execute(args, exec) {
        if (!cfg.inboxEnabled) return '会话间 inbox 已禁用（配置 inboxEnabled=false）。'
        const from = String(exec?.agent?.id || '') // M4：from 服务端取自调用会话，不接受客户端传参
        if (!from) return '❌ 无法确定当前会话 id（from 缺失），拒绝发送。'
        const registry = scanSessionRegistry(inbox.sessionsDir) // N1：持久化注册表为校验源
        const r = inbox.send({ to: args.to, from, text: args.text, kind: args.kind, ref: args.ref, registry })
        if (!r.ok) {
          if (r.reason === 'format') return `❌ 目标会话 id 格式非法（${r.to}）：应为 session-<uuid>。`
          if (r.reason === 'unknown') return `❌ 目标会话不在持久化注册表（${r.to}，磁盘 ~/.dsh/sessions 无此会话）。用会话上下文里的真实会话 id 重试。`
          return `❌ 发送失败: ${r.reason}`
        }
        return `✅ 已写入会话 ${r.msg.to} 的 inbox（msg ${r.msg.id}）。目标活跃时 ~5s 内送达；非活跃则留存，激活后自动送达。`
      },
    },
  ]

  if (cfg.inboxEnabled) {
    // 工具注册
    try {
      const disposersInboxTools = inboxToolDefs.map((def) => ctx.tools.register(def))
      disposers.push(...disposersInboxTools)
    } catch (err) {
      log.warn('inbox: 工具注册失败（忽略）:', err)
    }
    // 轮询 job（宿主 job 机制——004 纪律：不新增裸定时器）
    try {
      const inboxController = new AbortController()
      const inboxJobIdRef = { value: undefined }
      const inboxJobId = jobs.start({
        kind: 'dsh-relay-inbox',
        label: '会话间 inbox 轮询',
        run: () => {
          const done = (async () => {
            const signal = inboxController.signal
            const sleep = (ms) => new Promise((resolve) => {
              const t = setTimeout(resolve, ms)
              signal.addEventListener('abort', () => { clearTimeout(t); resolve() }, { once: true })
            })
            while (!signal.aborted) {
              await sleep((cfg.inboxPollSecs ?? 5) * 1000)
              if (signal.aborted) return
              try {
                await inboxTick()
              } catch (err) {
                log.warn('inbox: 轮询 tick 失败:', err)
              }
            }
          })().then(
            () => ({ status: 'completed' }),
            (err) => ({ status: 'failed', detail: String(err) }),
          )
          return {
            cancel: () => inboxController.abort(),
            done,
            readOutput: () => '',
          }
        },
      })
      relayJobIds.add(inboxJobId)
      inboxJobIdRef.value = inboxJobId
    } catch (err) {
      log.warn('inbox: 轮询 job 启动失败（忽略）:', err)
    }
  }

  // ---- /relay 命令（网页命令输入行：罗列未回复诉求/状态） ----

  const commands = ctx.get('commands')
  if (commands !== undefined) {
    try {
      const dispose = commands.register({
        name: 'relay',
        description: 'dsh-relay 远程诉求中转：状态、会话、轮次推送开关与绑定（/relay、/relay turn-end、/relay bind）',
        input: { hint: 'status | sessions | turn-end [on|off|all|status] | bind [imessage|email|wechat] <会话> | unbind [channel]' },
        handler: async ({ rawInput, agent }) => {
          const arg = String(rawInput ?? '').trim()
          if (arg === '' || arg === 'list' || arg === '列表') return { kind: 'success', text: `待回复诉求：${pendingListText()}` }
          if (arg === 'status' || arg === '状态') return { kind: 'success', text: statusText() }
          if (arg === 'sessions') return { kind: 'success', text: await sessionsText() }
          if (arg === 'help') return { kind: 'success', text: HELP }
          const [headRaw, ...rest] = arg.split(/\s+/)
          const head = headRaw.toLowerCase()
          if (head === 'turn-end' || head === 'turnend' || head === '轮次推送') {
            const mode = (rest[0] ?? 'status').toLowerCase()
            if (mode === 'on' || mode === '开启') {
              const sid = String(agent?.id ?? '')
              if (sid) {
                // 在会话里开启 on 时直接绑定当前会话，省掉额外的 /relay bind。
                for (const ch of channels) {
                  store.setBoundSession(ch.id, sid)
                  store.setChannelContext(ch.id, sid)
                }
              }
              store.state.turnEndPush = true
              store.state.turnEndPushAll = false
              store.saveSoon()
              return { kind: 'success', text: sid
                ? `✅ 轮次结束推送已开启：仅当前会话 ${sid}（已自动绑定）。用 /relay turn-end all 改为全部会话。`
                : '✅ 轮次结束推送已开启：仅绑定会话。用 /relay turn-end all 改为全部会话。' }
            }
            if (mode === 'all' || mode === '全部') {
              store.state.turnEndPush = true
              store.state.turnEndPushAll = true
              store.saveSoon()
              return { kind: 'success', text: '✅ 轮次结束推送已开启：全部会话，无需绑定。' }
            }
            if (mode === 'off' || mode === '关闭') {
              store.state.turnEndPush = false
              store.saveSoon()
              return { kind: 'success', text: '⏸ 轮次结束推送已关闭。' }
            }
            if (mode === 'status' || mode === '状态') {
              return { kind: 'success', text: `轮次推送：${store.state.turnEndPush
                ? (store.state.turnEndPushAll ? '开启（全部会话）' : '开启（仅绑定会话）')
                : '关闭'}` }
            }
            return { kind: 'error', text: '用法：/relay turn-end on|off|all|status' }
          }
          if (head === 'bind' || head === '绑定') {
            let channel = 'imessage'
            let refParts = rest
            if (['imessage', 'email', 'wechat'].includes((rest[0] ?? '').toLowerCase())) {
              channel = rest[0].toLowerCase()
              refParts = rest.slice(1)
            }
            if (refParts.length === 0) return { kind: 'error', text: '用法：/relay bind [imessage|email|wechat] <会话id或前缀>' }
            const sid = resolveSessionRef(refParts.join(' '))
            if (sid === undefined) return { kind: 'error', text: '找不到匹配的会话。先用 /relay sessions 查看，或使用完整会话 id。' }
            store.setBoundSession(channel, sid)
            store.setChannelContext(channel, sid)
            return { kind: 'success', text: `✅ 已把 ${channel} 绑定到 ${sid}。` }
          }
          if (head === 'unbind' || head === '解绑') {
            const channel = rest[0]?.toLowerCase()
            const targets = channel !== undefined ? [channel] : ['imessage', 'email', 'wechat']
            for (const ch of targets) store.setBoundSession(ch, '')
            return { kind: 'success', text: `✅ 已解绑：${targets.join(' / ')}` }
          }
          return { kind: 'error', text: '用法：/relay | /relay status | /relay sessions | /relay turn-end on|off|all|status | /relay bind [channel] <会话> | /relay unbind [channel]' }
        },
      })
      disposers.push(dispose)
    } catch (err) {
      log.warn('commands 注册失败（忽略）:', err)
    }
  }

  // 清理：停通道、关合并器、清理 pending、落盘
  ctx.effect(() => () => {
    for (const jobId of relayJobIds) {
      try { jobs.kill(jobId, undefined, 'dsh-relay unloaded') } catch (err) { log.warn('dsh-relay: 停止轮询 job 失败（忽略）:', err) }
    }
    for (const d of disposers) d()
    merger.dispose()
    requests.dispose()
    store.flush()
  })
  try { testHooks.set(ctx, { dispatch, store, requests, boundSessionFor, pushInbound, inboxTick }) } catch { /* 测试钩子失败不影响运行 */ }
  log.info('dsh-relay loaded（状态文件 %s）', statePath)
}
