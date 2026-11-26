/**
 * 微信 iLink BOT 最小客户端（跟 wechat-claude-code 同一套协议）
 *   POST {base}/ilink/bot/getupdates   { get_updates_buf }  → 长轮询 35s
 *   POST {base}/ilink/bot/sendmessage  { msg: {...} }
 * 请求头：Authorization: Bearer <botToken> / AuthorizationType: ilink_bot_token / X-WECHAT-UIN
 */
import { randomBytes } from 'node:crypto'

export const DEFAULT_BASE = 'https://ilinkai.weixin.qq.com'

const T = { TEXT: 1 }
const MT = { BOT: 2 }
const MS = { FINISH: 2 }

function uin() {
  return randomBytes(4).toString('base64')
}

export function createClient({ token, baseUrl = DEFAULT_BASE, log = () => {} }) {
  const base = baseUrl.replace(/\/+$/, '')
  const xuin = uin()
  let clientSeq = 0
  const lastSend = new Map()

  const headers = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${token}`,
    AuthorizationType: 'ilink_bot_token',
    'X-WECHAT-UIN': xuin,
  }

  async function post(path, body, timeoutMs = 15000) {
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), timeoutMs)
    try {
      const res = await fetch(`${base}/${path}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: ac.signal,
      })
      const text = await res.text()
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`)
      return JSON.parse(text)
    } catch (e) {
      if (e?.name === 'AbortError') throw new Error(`请求超时 ${timeoutMs}ms（${path}）`)
      throw e
    } finally {
      clearTimeout(timer)
    }
  }

  /** 长轮询收消息 */
  async function getUpdates(buf) {
    const body = buf ? { get_updates_buf: buf } : {}
    return post('ilink/bot/getupdates', body, 40000)
  }

  /** 发一条纯文本（同一用户 2.5s 间隔，防限流） */
  async function sendText({ fromUserId, toUserId, contextToken = '', text }) {
    const now = Date.now()
    const ready = (lastSend.get(toUserId) || 0) + 2500
    const wait = Math.max(0, ready - now)
    lastSend.set(toUserId, Math.max(now, ready))
    if (wait > 0) await new Promise((r) => setTimeout(r, wait))

    const msg = {
      from_user_id: fromUserId,
      to_user_id: toUserId,
      client_id: `adg-${Date.now()}-${++clientSeq}`,
      message_type: MT.BOT,
      message_state: MS.FINISH,
      context_token: contextToken,
      item_list: [{ type: T.TEXT, text_item: { text } }],
    }
    for (let attempt = 0; attempt < 3; attempt++) {
      const res = await post('ilink/bot/sendmessage', { msg }, 20000)
      if (res?.ret === -2) {
        await new Promise((r) => setTimeout(r, 3000 * (attempt + 1)))
        continue
      }
      if (res?.ret !== undefined && res.ret !== 0) {
        log(`sendmessage ret=${res.ret} ${res.retmsg || ''}`)
      }
      return res
    }
    throw new Error('sendmessage 被限流，重试 3 次仍失败')
  }

  return { getUpdates, sendText }
}

/** 从消息里取出文字（只认纯文本） */
export function textOf(msg) {
  const items = msg?.item_list || []
  for (const it of items) {
    if (it?.type === 1 && it.text_item?.text) return String(it.text_item.text)
  }
  return ''
}

/** 长文本按段落切成适合微信的块 */
export function chunkText(text, max = 1400) {
  const blocks = String(text || '').split(/\n{2,}/).filter((s) => s.trim())
  const out = []
  let cur = ''
  for (const b of blocks) {
    if (!cur) cur = b
    else if ((cur + '\n\n' + b).length <= max) cur += '\n\n' + b
    else {
      out.push(cur)
      cur = b
    }
    while (cur.length > max) {
      out.push(cur.slice(0, max))
      cur = cur.slice(max)
    }
  }
  if (cur.trim()) out.push(cur)
  return out.length ? out : [String(text || '').slice(0, max)]
}
