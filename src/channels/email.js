/**
 * Email 通道：IMAP 轮询收信（imapflow）+ SMTP 发信（nodemailer）。
 *
 * - 推送：主题 [DSH] 前缀 + 诉求正文；记录 Message-Id 供回信匹配。
 * - 收信：轮询 INBOX 未读增量（UID 游标持久化），mailparser 解出纯文本。
 *   用户直接回复邮件即可：正文按「#N 批准」等语法应答；
 *   若邮件 In-Reply-To 命中某条推送，正文可省略编号自动补 #N。
 * - 凭据：优先 deps.resolveSecret(passRef)（DSH credentials 服务），
 *   其次配置里的明文 pass。
 * - 安全：只接受白名单发件人（from/to/allowedFrom）。
 */

import { ImapFlow } from 'imapflow'
import nodemailer from 'nodemailer'
import { simpleParser } from 'mailparser'
import { parseEmailAuth, emailAuthVerdict } from '../secure.js'

/**
 * 单封邮件的处理决策（纯函数，可单测）：
 * - 正文为空 → skip；发件人认证失败/严格模式无认证头 → reject；
 * - In-Reply-To 命中本插件推送且正文未带编号 → 自动补 #N。
 */
export function processEmailMessage({ uid, parsed, cfg, sentIds }) {
  const address = parsed?.from?.value?.[0]?.address ?? ''
  const text = String(parsed?.text ?? '').trim()
  if (!text) return { action: 'skip', uid }
  // from/to 指向同一个邮箱时，自己发出的推送也会进 INBOX。用出站标记 header 跳过，
  // 否则推送文本会被当成本地入站再次处理，形成回执循环。
  if (String(parsed?.headers?.get?.('x-dsh-relay-outbound') ?? '') === '1') {
    return { action: 'skip', uid, reason: 'outbound' }
  }
  const verdict = emailAuthVerdict(parseEmailAuth(parsed?.headers))
  if (verdict === 'fail' || (verdict === 'unknown' && cfg?.strictAuth === true)) {
    return { action: 'reject', reason: verdict, address, uid }
  }
  let body = text
  const replyTo = String(parsed?.inReplyTo ?? '').toLowerCase()
  const hinted = sentIds.get(replyTo)
  if (hinted !== undefined && !/^\s*#\d+/.test(body) && !/^(批准|拒绝|回复|开启|关闭)/.test(body)) {
    body = `#${hinted} ${body}`
  }
  return { action: 'push', body, address, uid }
}

export function createEmailChannel(cfg, deps) {
  let client
  let transport
  // 循环代际：同 imessage——共享 running 布尔会被 spawn 重建（stop→start）竞争，
  // 旧循环重新"复活"成僵尸；stop 递增代际让旧循环失效。
  let runSeq = 0
  let connected = false
  /** sentMessageId -> request number */
  const sentIds = new Map()

  const fromAddr = String(cfg.from ?? '')
  const toAddr = String(cfg.to ?? '')
  const allowed = new Set(
    [fromAddr, toAddr, String(cfg.replyTo ?? ''), ...(Array.isArray(cfg.allowedFrom) ? cfg.allowedFrom.map(String) : [])]
      .filter(Boolean)
      .map((a) => a.toLowerCase()),
  )

  async function resolvePass(ref, fallback) {
    if (ref) {
      try {
        const resolved = await deps.resolveSecret(ref)
        if (resolved) return resolved
      } catch (err) {
        deps.log.warn('email: 凭据解析失败（%s）:', ref, err)
      }
    }
    return fallback ?? ''
  }

  /** 创建带 error 监听的 ImapFlow：IMAP 超时/断连会 emit 'error'，无监听会导致进程崩溃 */
  const createImapClient = async () => {
    const imapPass = await resolvePass(cfg.imap?.passRef, cfg.imap?.pass)
    const c = new ImapFlow({
      host: cfg.imap.host,
      port: Number(cfg.imap.port ?? 993),
      secure: cfg.imap.secure !== false,
      auth: { user: cfg.imap.user, pass: imapPass },
      logger: false,
    })
    c.on('error', (err) => {
      connected = false
      deps.log.warn('email: IMAP error 事件（已捕获，避免进程崩溃）:', err?.message ?? err)
    })
    return c
  }

  return {
    id: 'email',
    label: 'Email',
    configured() {
      return Boolean(
        cfg.imap?.host && cfg.imap?.user && cfg.smtp?.host && cfg.smtp?.user && fromAddr && toAddr,
      )
    },
    async start() {
      const myRun = ++runSeq
      const signal = deps.signal // 局部捕获：重建时 deps.signal 会被替换，旧循环必须监听自己的信号
      // 连接失败不退出：定期重试（如 credentials 服务晚于插件加载），
      // 一旦就绪自动连上；重试期间也上报心跳，避免 watchdog 误判 start-hang。
      while (myRun === runSeq && !signal.aborted) {
        const smtpPass = await resolvePass(cfg.smtp?.passRef, cfg.smtp?.pass)
        try {
          client = await createImapClient()
          await client.connect()
          connected = true
          transport = nodemailer.createTransport({
            host: cfg.smtp.host,
            port: Number(cfg.smtp.port ?? 465),
            secure: cfg.smtp.secure !== false,
            auth: { user: cfg.smtp.user, pass: smtpPass },
          })
          await transport.verify()
          break // 连接成功，退出重试循环
        } catch (err) {
          deps.log.warn('email: 启动连接失败（60s 后重试）:', err?.message ?? err)
          deps.watchdog?.beat(deps.jobId?.value ?? 'dsh-relay:email') // 重试期间保持心跳
          try { await client?.logout() } catch { /* 忽略 */ }
          client = undefined
          transport = undefined
          connected = false
          await sleep(60_000, signal)
        }
      }
      if (signal.aborted) return
      deps.log.info('email: SMTP/IMAP 已连接（%s → %s）', fromAddr, toAddr)
      while (myRun === runSeq && !signal.aborted) {
        await sleep(deps.pollSecs * 1000, signal)
        if (myRun !== runSeq || signal.aborted) return
        await poll(signal)
      }
    },
    async stop() {
      runSeq += 1
      try { transport?.close() } catch { /* 忽略 */ }
      try { await client?.logout() } catch { /* 忽略 */ }
      connected = false
    },
    async send(text) {
      if (!transport) throw new Error('email: SMTP 未连接')
      const firstLine = text.split('\n')[0].slice(0, 60)
      const info = await transport.sendMail({
        from: fromAddr,
        to: toAddr,
        headers: { 'X-DSH-Relay-Outbound': '1' },
        // Reply-To 指向接收邮箱：用户回复邮件时自动回到轮询的收件箱
        ...(cfg.replyTo ? { replyTo: cfg.replyTo } : {}),
        subject: `[DSH] ${firstLine}`,
        text,
      })
      // 记住 Message-Id，回信命中时自动补编号
      const numberMatch = text.match(/#(\d+)/)
      if (info.messageId && numberMatch) {
        sentIds.set(info.messageId.toLowerCase(), Number(numberMatch[1]))
        if (sentIds.size > 100) sentIds.delete(sentIds.keys().next().value)
      }
    },
    isTrusted(senderId) {
      return allowed.has(String(senderId).toLowerCase())
    },
    status() {
      return `Email(${fromAddr || '未配置'}${connected ? ' ✓' : ' ✗'})`
    },
  }

  async function poll(signal) {
    if (!client || !connected) return
    // 心跳：watchdog 据此检测轮询停滞
    deps.watchdog?.beat(deps.jobId?.value ?? 'dsh-relay:email')
    // 活动脉冲（诊断）
    try { deps.store.touchPulse?.('email') } catch { /* 诊断字段非必需 */ }
    let lock
    try {
      lock = await client.getMailboxLock('INBOX')
      const status = await client.status('INBOX', { uidNext: true })
      const last = deps.store.emailCursor
      const from = Math.max(1, last + 1)
      if (status.uidNext <= from) return
      let maxUid = last
      // UID 范围必须通过第三个 options 参数标记，写成 query.uid 会被当作序号范围
      // （UID 通常远大于 mailbox 的消息数，结果永远 fetch 不到新邮件）。
      for await (const msg of client.fetch(`${from}:*`, { source: true }, { uid: true })) {
        if (signal.aborted) return
        try {
          const uid = Number(msg.uid)
          if (uid > maxUid) maxUid = uid
          const parsed = await simpleParser(msg.source)
          const decision = processEmailMessage({ uid, parsed, cfg, sentIds })
          if (decision.action === 'skip') continue
          if (decision.action === 'reject') {
            deps.log.warn('email: 发件人验证 %s（%s），消息被拒绝', decision.reason, decision.address || '未知')
            continue
          }
          deps.pushInbound({
            channelId: 'email',
            senderId: decision.address.toLowerCase(),
            messageId: `uid:${decision.uid}`,
            text: decision.body,
          })
        } catch (err) {
          if (!signal.aborted) deps.log.warn('email: 单封解析失败（跳过）:', err)
        }
      }
      deps.store.setEmailCursor(maxUid)
    } catch (err) {
      if (!signal.aborted) {
        connected = false
        deps.log.warn('email: 轮询失败，5s 后尝试重连:', err)
        try { await client?.logout() } catch { /* 忽略 */ }
        client = undefined
        await sleep(5000, signal)
        if (runSeq > 0 && !signal.aborted) {
          try {
            client = await createImapClient()
            await client.connect()
            connected = true
          } catch (err2) {
            if (!signal.aborted) deps.log.warn('email: 重连失败:', err2)
          }
        }
      }
    } finally {
      lock?.release()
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
