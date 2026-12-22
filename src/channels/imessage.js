/**
 * iMessage 通道（macOS）。
 *
 * - 发送：AppleScript 驱动 Messages.app（send ... to chat id ...；macOS 26 上
 *   已移除 message 类与 buddy key form，chat id 形式仍可用）。目标 chat 通过
 *   参与者句柄匹配；若无既有会话，提示用户先用 iMessage 给本机发一条消息。
 * - 接收：轮询 ~/Library/Messages/chat.db（sqlite3 -readonly）。macOS 26 的
 *   Messages 不再暴露 message 类给 AppleScript，chat.db 是唯一可靠的收信途径。
 *
 * 权限要求（一次授权）：
 *   1) 自动化：允许宿主进程控制 Messages.app（首次发送时系统会弹窗）；
 *   2) 完全磁盘访问：System Settings → Privacy & Security → Full Disk Access，
 *      加入运行 DSH 的终端/进程，否则 chat.db 读取被 TCC 拒绝。
 *
 * 安全：只应答白名单句柄（imessage.handle + extraHandles）。
 *
 * 收信口径（同账号手机/电脑设备）：手机与 Mac 同 Apple ID 时，手机发出的
 * 消息在本机 chat.db 里是 is_from_me=1、文本只存在 attributedBody 列——
 * 因此轮询同时收 is_from_me=0 与 1，用「不可见标记」排除插件自己推送的
 * 消息、用 ignorePrefixes（默认【）排除其他机器人的消息（如 【ops-agent】）。
 *
 * 已读标注（cfg.markRead=true，默认关）：轮询读到并处理白名单消息后，用
 * rw 模式把对应 ROWID 标 is_read=1/date_read（Apple 纪元纳秒），让手机上
 * 显示已读。只标实际处理过的行，不碰其他会话/其他发送者；失败仅记日志，
 * 下一轮 poll 会重试同批 ROWID。
 */

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { homedir } from 'node:os'
import { join } from 'node:path'

const execFileAsync = promisify(execFile)
const CHAT_DB = join(homedir(), 'Library', 'Messages', 'chat.db')

/**
 * 本插件出站消息的不可见自标记：轮询据此排除自己的推送（防止回灌成命令）。
 * 只使用零宽字符，避免用户在消息里看到 D5HR42 之类的尾巴。
 */
export const SELF_MARKER = '\u200b\u200c\u200d\u2060'
/** 旧版可见自标记：继续识别历史消息/回灌，兼容已有 chat.db 记录。 */
const LEGACY_SELF_MARKER = 'D5HR42'

/** 判断若干候选文本中是否带自标记（同时检查 text 列与 attributedBody 解码结果）。 */
export function hasSelfMarker(...parts) {
  return parts.some((p) => typeof p === 'string' && (p.includes(SELF_MARKER) || p.includes(LEGACY_SELF_MARKER)))
}

/** 入站文本归一化：去掉零宽/格式控制符和对象替换符，避免污染命令匹配。 */
export function normalizeInboundText(raw) {
  return String(raw ?? '')
    .replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff\ufffc]/g, '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .trim()
}

/**
 * AppleScript chat id 规范化（2026-08-25 实测修因）：
 * `send msg to chat id "any;-;X"` 会落入"参与者=X"的会话——实测
 * any;-;+8615021614862 的发送落到了 nicecx@msn.com 自我会话（手机收不到）；
 * `iMessage;-;X`（X=邮箱或 +86 手机号）可靠落到 chat_identifier=X 的会话，
 * 无既有会话时也能正确创建。规范化：any;-;X → 优先 iMessage;-;X。
 */
export function normalizeMessageChatId(id) {
  const s = String(id ?? '').trim()
  if (!s) return s
  if (/^(iMessage|SMS);-;/.test(s)) return s
  return `iMessage;-;${s.replace(/^any;-;/, '')}`
}

/** chat id → handle（AppleScript buddy 发送目标用）：`any;-;X`/`iMessage;-;X`/`SMS;-;X` → X；其他形式原样返回 */
export function extractHandleFromChatId(id) {
  return String(id ?? '').replace(/^(any|iMessage|SMS);-;/, '')
}

/**
 * 发送尝试序列（2026-08-25 实测路由矩阵固化）：
 * 1. buddy 形式（macOS 26 上唯一稳定正确：`send to buddy H of (first service whose service type is iMessage)`）
 * 2. chat id 形式回退（any;-;X 的旧行为，部分环境/目标仍可用；先 iMessage;-;X 后原样）
 * 返回 { buddyHandle, idAttempts }。纯函数，供 sendAppleScript 与单测使用。
 */
export function buildSendAttempts(rawChatId) {
  const raw = String(rawChatId ?? '')
  if (raw === '') return { buddyHandle: '', idAttempts: [] }
  const normalized = normalizeMessageChatId(raw)
  const idAttempts = normalized === raw ? [raw] : [normalized, raw]
  return { buddyHandle: extractHandleFromChatId(raw), idAttempts }
}

/**
 * send() 的目标优先级（2026-08-25 实测调整）：
 *   1. 最近可信入站所在会话（用户刚回复在哪，回执回哪）
 *   2. 白名单 +86 手机号 handle（移动端可见会话优先）
 * 返回 [{label, chatId}]。fallback（findChats/chat.db）由调用方追加。纯函数，供单测。
 */
export function sendTargetOrder(handles, lastInboundChat) {
  const out = []
  if (lastInboundChat) out.push({ label: '原会话', chatId: `any;-;${lastInboundChat}` })
  const phone = (handles ?? []).filter((h) => /^\+\d{5,}$/.test(String(h)))
  for (const h of phone) out.push({ label: '手机号', chatId: `iMessage;-;${h}` })
  return out
}

/** 忽略以这些前缀开头的消息（其他机器人的消息，如 【ops-agent】） */
const DEFAULT_IGNORE_PREFIXES = ['【']

/** 纯 ASCII 命令词表（attributedBody 提取兜底用；首词匹配） */
const COMMAND_WORDS = new Set([
  'sessions', 'status', 'help', 'enable', 'disable', 'bind', 'unbind',
  'on', 'off', 'list', 'approve', 'reject', 'yes', 'no', 'ok', 'y', 'n',
  '状态', '帮助', '开启', '关闭', '待办', '列表',
])

/**
 * 从 attributedBody（NSKeyedArchiver 私有格式）提取消息文本：
 * 无法结构化解码，用可打印 UTF-8 分段 + CJK/数字/指令词评分挑出真实文本。
 */
/** 剥离 attributedBody 解码产生的 U+FFFD 替换符与控制字符（否则命令/正文会被污染成聊天消息） */
const cleanSeg = (s) => s.replace(/[\uFFFD\u0000-\u001f\u007f]/g, '')

export function extractFromAttributedBody(buf) {
  if (!buf || buf.length === 0) return ''
  const text = Buffer.from(buf).toString('utf8')
  const segs = (text.match(/[\u0020-\u007e\u00a0-\uffff]{2,}/g) ?? []).map(cleanSeg).filter(Boolean)
  // 真实消息：含 CJK 或数字/编号的连续段（类名如 NSString 全是 ASCII）
  const real = segs.filter((s) =>
    /[\u4e00-\u9fff]/.test(s)          // 中文
    || /[0-9#№]/.test(s)                // 编号/数字
    || /[\u{1F000}-\u{1FAFF}\u2600-\u27BF\uFE0F]/u.test(s) // emoji
    || s.length >= 40)                  // 较长 ASCII 正文（类名通常 < 40）
  if (real.length > 0) return real.join('')
  // 纯 ASCII 命令兜底：/sessions、/enable last、approve、status 等（逐段匹配，避开类名噪音）
  const cmd = segs.find((s) => {
    const m2 = s.trim().match(/^(\/?[a-zA-Z][a-zA-Z0-9]*)([\s\S]*)$/)
    return m2 && COMMAND_WORDS.has(m2[1].toLowerCase().replace(/^\//, ''))
  })
  if (cmd) {
    const m2 = cmd.trim().match(/^(\/?[a-zA-Z][a-zA-Z0-9]*)([\s\S]*)$/)
    const rest = (m2?.[2] ?? '').replace(/[\uFFFD\u0000-\u001f\u007f]/g, ' ').trim()
    return m2[1] + (rest ? ' ' + rest : '')
  }
  return ''
}

/** 执行 osascript（支持 on run argv 传参），返回 stdout 或抛错 */
async function runAppleScript(lines, args = []) {
  const opts = lines.flatMap((line) => ['-e', line])
  const { stdout } = await execFileAsync('osascript', [...opts, ...args], { timeout: 20_000, maxBuffer: 1 << 20 })
  return stdout
}

/** 找到包含任一目标句柄的 chat 列表 → [{chatId, serviceType}] */
async function findChats(handles) {
  const script = [
    'on run argv',
    '  set targets to items 1 thru (count of argv) of argv',
    '  set out to ""',
    '  tell application "Messages"',
    '    repeat with c in chats',
    '      try',
    '        set hit to false',
    '        repeat with p in participants of c',
    '          if targets contains (handle of p as text) then set hit to true',
    '        end repeat',
    '        if hit then',
    '          set svcType to "?"',
    '          try',
    '            set svcType to (service type of (service of c) as text)',
    '          end try',
    '          set out to out & (id of c as text) & tab & svcType & linefeed',
    '        end if',
    '      end try',
    '    end repeat',
    '  end tell',
    '  return out',
    'end run',
  ]
  const out = await runAppleScript(script, handles)
  const rows = out.split('\n').map((l) => l.trim()).filter(Boolean)
  const seen = new Set()
  const chats = []
  for (const row of rows) {
    const [chatId, serviceType = '?'] = row.split('\t')
    if (seen.has(chatId)) continue
    seen.add(chatId)
    chats.push({ chatId, serviceType })
  }
  return chats
}

/** 归一化句柄：纯数字（不带 +）补 +86 形式，匹配 chat.db 与 Messages 的两种记法 */
function expandHandles(raw) {
  const out = []
  for (const h of raw) {
    const s = String(h).trim()
    if (!s) continue
    out.push(s)
    if (/^\d{5,}$/.test(s) && !s.startsWith('+')) out.push(`+86${s}`)
  }
  return [...new Set(out)]
}

/** 通用会话范围判定：chatScope 为空=全部会话；否则按子串匹配会话标识（any;-;xxx / xxx / +86xxx） */
export function chatInScope(chatId, scope) {
  const sc = String(scope ?? '').trim()
  if (!sc) return true
  return String(chatId).includes(sc)
}

/**
 * 构造"chat.db 查找白名单 handle 最近会话"的 SQL（纯函数，供单测）。
 * chatScope 为空=全部会话（手机号会话/msn 会话都收）；否则子串过滤。
 * 用于 AppleScript findChats 找不到会话（Messages 隐藏/归档但仍收信）时的发送兜底。
 */
export function buildFindChatSql(handlesList, scope) {
  const sqlSafe = handlesList.map((h) => `'${String(h).replaceAll("'", "''")}'`).join(',')
  const scopeSql = scope
    ? ` AND c.chat_identifier LIKE '%${String(scope).replaceAll("'", "''").replaceAll('%', '\\%').replaceAll('_', '\\_')}%' ESCAPE '\\'`
    : ''
  return [
    'SELECT c.chat_identifier FROM chat c',
    'JOIN chat_message_join cm ON cm.chat_id = c.ROWID',
    'JOIN message m ON m.ROWID = cm.message_id',
    'JOIN handle h ON h.ROWID = m.handle_id',
    `WHERE h.id IN (${sqlSafe})${scopeSql}`,
    'GROUP BY c.chat_identifier ORDER BY MAX(m.date) DESC LIMIT 1',
  ].join(' ')
}

/**
 * 构造"标注已读"的 SQL（纯函数，供单测）：
 * 只更新给定 ROWID（poll 实际处理过、来自白名单发送者的消息），
 * 不触碰其他会话/其他发送者的未读状态。
 * date_read 用 Apple 纪元纳秒（(unix秒+978307200)*1e9，与 message.date 同口径）。
 * 空输入返回 ''（调用方应跳过执行）。
 */
export function buildMarkReadSql(rowids) {
  const ids = [...new Set((rowids ?? []).map((r) => String(r).trim()).filter((r) => /^\d+$/.test(r)))]
  if (ids.length === 0) return ''
  return `PRAGMA busy_timeout=5000; UPDATE message SET is_read = 1, date_read = (strftime('%s','now') + 978307200) * 1000000000 WHERE ROWID IN (${ids.join(', ')});`
}

export function createImessageChannel(cfg, deps) {
  const chatScope = String(cfg.chatScope ?? '').trim()
  const handles = expandHandles([
    ...(cfg.handle ? [String(cfg.handle)] : []),
    ...(Array.isArray(cfg.extraHandles) ? cfg.extraHandles.map(String) : []),
  ])
  // ⚠️ 安全守卫（配置时的安全原则）：白名单必须明确列出具体身份。
  // 拒绝通配/全放行形式（'*'、'any'、空串被当白名单），防止误配置导致任意人都能驱动审批。
  const DANGEROUS = ['*', 'any', 'all', 'everyone', '']
  for (const h of handles) {
    const low = h.toLowerCase()
    if (DANGEROUS.includes(low) || low.includes('*')) {
      throw new Error(`imessage: 白名单配置危险（不允许 "${h}"——必须列出具体手机号/邮箱）`)
    }
  }
  let chatCache = []
  // 循环代际：每次 start 递增；stop 递增使旧循环失效。
  // 不用共享 running 布尔：spawn 重建（watchdog 恢复）会先 stop() 再 start()，
  // 共享布尔会让旧循环被新 start 重新"激活"而永不退出（僵尸 job）。
  let runSeq = 0
  let lastChatRefresh = 0
  let lastTccWarnAt = 0
  /** 最近一条可信入站来自的会话（chat_identifier）：回执优先发回该会话 */
  let lastInboundChat = ''
  /** 启动时的最大 rowid 水位：只处理启动后的新消息，避免历史消息冲刷 */
  let floorRowid = 0

  const trusted = () => new Set(handles.map((h) => h.toLowerCase()))

  /** 优先 iMessage 服务会话，其次任意可用会话 */
  async function resolveSendTarget(forceRefresh = false) {
    if (!forceRefresh && chatCache.length > 0 && Date.now() - lastChatRefresh < 60_000) return chatCache[0].chatId
    chatCache = (await findChats(handles)).filter((c) => chatInScope(c.chatId, chatScope))
    // AppleScript 找不到会话（macOS Messages 隐藏/归档但仍收信的会话）时，
    // 回退 chat.db：按白名单 handle 找最近的 chat_identifier 构造发送目标。
    if (chatCache.length === 0) {
      try {
        const viaDb = await findChatViaDb(handles, chatScope)
        if (viaDb) chatCache = [{ chatId: viaDb, serviceType: 'iMessage' }]
      } catch (err) {
        deps.log.debug('iMessage: chat.db 会话回退失败:', err)
      }
    }
    lastChatRefresh = Date.now()
    if (chatCache.length === 0) return undefined
    const preferred = chatCache.find((c) => c.serviceType === 'iMessage') ?? chatCache[0]
    return preferred.chatId
  }

  /** 从 chat.db 找白名单 handle 的最近会话 chat_identifier（AppleScript 找不到时兜底） */
  async function findChatViaDb(handlesList, scope) {
    const sql = buildFindChatSql(handlesList, scope)
    const { stdout } = await execFileAsync('sqlite3', [
      '-readonly', `file:${CHAT_DB}?mode=ro`, sql,
    ], { timeout: 10_000 })
    const id = stdout.trim()
    return id || undefined
  }

  /** 通过 AppleScript 发送到指定目标（附加自标记防回灌） */
  async function sendAppleScript(text, chatId) {
    const { buddyHandle, idAttempts } = buildSendAttempts(chatId)
    if (buddyHandle === '') throw new Error('iMessage: 空 chat id')
    // 首选 buddy 形式（2026-08-25 实测）：macOS 26 上 `send to chat id "X;-;H"` 时好时坏
    // （any;-;+8615021614862 落错到 msn 自我会话、iMessage;-; 常报 -1728 且不发送），
    // 而 `send to buddy H of (first service whose service type is iMessage)` 对
    // 手机号/邮箱目标全部稳定且落点正确。失败回退 chat id 形式（历史兼容）。
    const buddyScript = [
      'on run argv',
      '  set msg to item 1 of argv',
      '  set target to item 2 of argv',
      '  tell application "Messages"',
      '    set svc to first service whose service type is iMessage',
      '    send msg to buddy target of svc',
      '  end tell',
      'end run',
    ]
    try {
      await runAppleScript(buddyScript, [`${text}${SELF_MARKER}`, buddyHandle])
      return
    } catch (err) {
      deps.log.debug('iMessage: buddy 形式发送失败（%s），回退 chat id 形式', err?.message ?? err)
    }
    let lastErr
    for (const id of idAttempts) {
      const script = [
        'on run argv',
        '  set msg to item 1 of argv',
        '  set cid to item 2 of argv',
        '  tell application "Messages"',
        '    send msg to chat id cid',
        '  end tell',
        'end run',
      ]
      try {
        await runAppleScript(script, [`${text}${SELF_MARKER}`, id])
        return
      } catch (err) {
        lastErr = err
        deps.log.debug('iMessage: 发送到 chat id %s 失败，尝试备用形式', id)
      }
    }
    throw lastErr
  }

  return {
    id: 'imessage',
    label: 'iMessage',
    configured() {
      // 安全原则：白名单必须显式配置且最小化——handle/extraHandles 至少一个具体身份，
      // 且不得用通配/全放行形式（配置时明确列出的才是可信发送者，绝不放"任意人"进白名单）。
      return process.platform === 'darwin' && handles.length > 0
    },
    async start() {
      const myRun = ++runSeq
      // 局部捕获 signal：watchdog 恢复会经 startChannelJob 重建通道（覆盖
      // deps.signal 为新 controller）——若循环每次读 deps.signal，旧循环会
      // 永远无法被自己 controller 的 abort 终止（读的是新信号），导致僵尸任务。
      const signal = deps.signal
      // 水位 = 已处理过的最大 rowid（去重表里的最新一条），而不是启动时 MAX(ROWID)。
      // 这样停机/重启期间到达的消息（rowid 介于"最后处理"与"当前最大"之间）也会被补收，
      // 不会被启动水位误跳过。首次运行（无历史去重记录）才用 MAX(ROWID) 防历史冲刷。
      try {
        const seen = deps.store.seenRowids('imessage')
        if (seen.length > 0) {
          floorRowid = Math.max(...seen)
          deps.log.info('iMessage: 启动水位=最后处理 rowid %s（停机期间新消息将补收）', floorRowid)
        } else {
          const { stdout } = await execFileAsync('sqlite3', [
            '-readonly', `file:${CHAT_DB}?mode=ro`, 'SELECT MAX(ROWID) FROM message;',
          ], { timeout: 10_000 })
          floorRowid = Number(stdout.trim()) || 0
          deps.log.info('iMessage: 首次启动水位 rowid=%s（跳过既有历史）', floorRowid)
        }
      } catch (err) {
        deps.log.debug('iMessage: 读取水位失败（按 0 处理）:', err)
      }
      // 预解析会话（失败不致命：首次消息进来后回填）
      try {
        chatCache = await findChats(handles)
        lastChatRefresh = Date.now()
        if (chatCache.length === 0) {
          deps.log.warn('iMessage: 未找到与 %s 的既有会话；请先用 iMessage 给本机发一条消息', handles.join('/'))
        }
      } catch (err) {
        deps.log.warn('iMessage: 预解析会话失败（稍后重试）:', err)
      }
      while (myRun === runSeq && !signal.aborted) {
        await sleep(deps.pollSecs * 1000, signal)
        if (myRun !== runSeq || signal.aborted) return
        await poll(signal)
      }
    },
    async stop() {
      runSeq += 1
    },
    async send(text) {
      // 目标优先级（sendTargetOrder，纯函数）：
      //   1. 最近可信入站所在的会话（用户刚回复在哪里，回执回哪里）
      //   2. 白名单里的 +86 手机号 handle（移动端可见会话，手机是第一现场）
      //   3. AppleScript findChats / chat.db 兜底
      // 所有形式都经 sendAppleScript 的 buddy 优先路由（macOS 26 实测）。
      const trySendOne = async (label, rawChatId) => {
        try {
          await sendAppleScript(text, rawChatId)
          return true
        } catch (err) {
          deps.log.warn('iMessage: 发送到 %s（%s）失败（%s），尝试下一目标', label, rawChatId, err?.message ?? err)
          return false
        }
      }
      for (const { label, chatId } of sendTargetOrder(handles, lastInboundChat)) {
        if (await trySendOne(label, chatId)) return
      }
      const fallback = await resolveSendTarget()
      if (fallback === undefined) {
        throw new Error('iMessage: 无可用会话（请先给本机发一条 iMessage）')
      }
      if (!(await trySendOne('默认目标', fallback))) {
        throw new Error(`iMessage: 所有会话均发送失败（最后目标 ${fallback}）`)
      }
    },
    isTrusted(senderId) {
      return trusted().has(String(senderId).toLowerCase())
    },
    status() {
      return `iMessage(${handles.join('/') || '未配置'})${chatCache.length > 0 ? ' ✓' : '（无会话）'}`
    },
  }

  /** 把本轮实际处理过的消息（白名单发送者、已过过滤）标注为已读（cfg.markRead=true 时启用） */
  async function markRead(rowids) {
    const sql = buildMarkReadSql(rowids)
    if (sql === '') return
    try {
      await execFileAsync('sqlite3', [`file:${CHAT_DB}?mode=rw`, sql], { timeout: 10_000 })
      deps.log.info('iMessage: 已把 %s 条消息标注为已读', rowids.length)
    } catch (err) {
      // 写 chat.db 失败不影响收发（可能 Messages 正忙/被锁）；下一轮 poll 会重试同批 ROWID
      deps.log.warn('iMessage: 标注已读失败（不影响收发）:', String(err?.message ?? err))
    }
  }

  async function poll(signal) {
    if (handles.length === 0) return
    // 心跳：watchdog 据此检测轮询停滞
    deps.watchdog?.beat(deps.jobId?.value ?? 'dsh-relay:imessage')
    // 活动脉冲（诊断）：外部可据此确认 poll 真的在跑（state.json channelPulse）
    try { deps.store.touchPulse?.('imessage') } catch { /* 诊断字段非必需 */ }
    // 本轮实际处理（将交给 pushInbound）的消息 ROWID：cfg.markRead=true 时标注已读
    const processed = []
    // 系统 sqlite3 不支持位置参数绑定，句柄内联为转义后的字符串字面量；
    // 用 -json 输出（正确转义多行/制表符文本，避免按行解析被消息正文打乱）。
    // 同时收 is_from_me=0/1（同 Apple ID 的手机/电脑消息在 Mac 上记作 is_from_me=1），
    // 文本列与 attributedBody 二选一；自标记与 ignorePrefixes 用于排除机器人消息。
    const sqlSafe = handles.map((h) => `'${h.replaceAll("'", "''")}'`).join(',')
    const scopeSql = chatScope
      ? ` AND EXISTS (SELECT 1 FROM chat_message_join cm JOIN chat c ON c.ROWID = cm.chat_id WHERE cm.message_id = m.ROWID AND c.chat_identifier LIKE '%${chatScope.replaceAll("'", "''").replaceAll('%', '\%').replaceAll('_', '\_')}%' ESCAPE '\\')`
      : ''
    const sql = [
      'SELECT m.ROWID AS rowid, m.text AS text, hex(m.attributedBody) AS body, h.id AS sender, m.is_from_me AS me, m.date AS date,',
      '(SELECT c.chat_identifier FROM chat_message_join cm2 JOIN chat c ON c.ROWID = cm2.chat_id WHERE cm2.message_id = m.ROWID ORDER BY cm2.chat_id LIMIT 1) AS chat FROM message m JOIN handle h ON h.ROWID = m.handle_id',
      `WHERE ((m.text IS NOT NULL AND m.text != '') OR (m.attributedBody IS NOT NULL AND length(m.attributedBody) > 0)) AND h.id IN (${sqlSafe})${scopeSql}`,
      'ORDER BY m.ROWID DESC LIMIT 50',
    ].join(' ')
    try {
      const { stdout } = await execFileAsync('sqlite3', [
        '-readonly',
        '-json',
        `file:${CHAT_DB}?mode=ro`,
        sql,
      ], { timeout: 20_000, maxBuffer: 1 << 24 })
      let rows
      try {
        rows = JSON.parse(stdout)
      } catch {
        if (stdout.trim() !== '') deps.log.debug('imessage: chat.db 输出解析失败（跳过本轮）')
        return
      }
      for (const row of Array.isArray(rows) ? rows : []) {
        if (signal.aborted) return
        const rowid = String(row.rowid ?? '')
        const sender = String(row.sender ?? '')
        if (rowid === '' || sender === '') continue
        // 启动后的新消息才处理（避免历史消息冲刷进会话）
        if (floorRowid > 0 && Number(rowid) <= floorRowid) continue
        const messageId = `chatdb:${rowid}`
        // 已见过的消息（含插件自己发的、前缀排除的）直接跳过，且必须 mark——
        // 否则水位（seenRowids 最大）永远卡在最后一条"可处理"消息上，后续全部漏读。
        if (deps.store.checkAndMark('imessage', messageId)) continue
        const body = typeof row.body === 'string' && row.body !== '' ? Buffer.from(row.body, 'hex') : undefined
        const extracted = extractFromAttributedBody(body)
        const rawText = String(row.text ?? '').trim() || extracted
        if (rawText === '') continue
        // 排除本插件自己的推送：text 列与 attributedBody 都要查（同一条消息的两列
        // 可能只有一边带自标记；只查 text 会让回灌消息漏过，形成 ack 循环）。
        if (hasSelfMarker(rawText, extracted)) continue
        const text = normalizeInboundText(rawText)
        if (text === '') continue
        // 排除其他机器人的消息（如 【ops-agent】）
        const prefixes = Array.isArray(cfg.ignorePrefixes) && cfg.ignorePrefixes.length > 0 ? cfg.ignorePrefixes : DEFAULT_IGNORE_PREFIXES
        if (prefixes.some((p) => text.startsWith(p))) continue
        processed.push(rowid)
        // 记录来源会话：回执应发回用户回复的同一会话（避免"手机号会话回复→回执发到 msn 会话"）
        if (row.chat) lastInboundChat = String(row.chat)
        deps.pushInbound({
          channelId: 'imessage',
          senderId: sender,
          messageId,
          text,
          alreadySeen: true, // poll 已 mark，pushInbound 不二次查重
        })
      }
      // 读信后标注已读（可选，cfg.markRead=true）：只标本轮实际处理过的白名单消息
      if (cfg.markRead === true && processed.length > 0) {
        await markRead(processed)
      }
    } catch (err) {
      if (signal.aborted) return
      const msg = String(err?.message ?? err)
      if (/authorization denied|Operation not permitted|not authorized/i.test(msg)) {
        // TCC 拒绝：节流告警（每 10 分钟最多一次），避免刷屏
        if (Date.now() - (lastTccWarnAt ?? 0) > 600_000) {
          lastTccWarnAt = Date.now()
          deps.log.warn('iMessage: 无法读取 chat.db（TCC 未授权）。请在 系统设置 → 隐私与安全性 → 完全磁盘访问 中加入运行 DSH 的进程（%s）', process.execPath)
        }
      } else {
        deps.log.warn('iMessage: 轮询失败:', msg, err?.stack ?? '')
      }
    }
  }
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve()
    const t = setTimeout(resolve, ms)
    signal.addEventListener('abort', () => {
      clearTimeout(t)
      resolve()
    }, { once: true })
  })
}
