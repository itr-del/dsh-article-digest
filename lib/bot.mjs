/**
 * 微信 BOT 主体：长轮询收消息 → 跑 dsh 解读 → 回微信
 */
import { spawn } from 'node:child_process'
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { createClient, textOf, chunkText } from './wechat.mjs'

/** dsh headless 要 DEEPSEEK_API_KEY；从现有 .env 里捞（跟刷B站同一份） */
function loadApiKey() {
  if (process.env.DEEPSEEK_API_KEY) return process.env.DEEPSEEK_API_KEY
  const cands = [
    join(homedir(), '.dsh', '.env'),
    join(homedir(), '.dsh', 'bili-duty', '.env'),
    join(homedir(), '.env'),
  ]
  for (const f of cands) {
    if (!existsSync(f)) continue
    // ⚠️ 不能用 \s* 包住 '='：\s 会吃掉换行，把下一行（比如 FEISHU_APP_ID=）当成值
    const m = /^[ \t]*DEEPSEEK_API_KEY[ \t]*=[ \t]*["']?([^"'\s]+)["']?/m.exec(readFileSync(f, 'utf8'))
    if (m) return m[1].trim()
  }
  return ''
}

const URL_RE = /https?:\/\/[^\s<>"'）)】\]]+/i

const HELP = [
  '发我一个文章链接，我按四段式给你读：',
  '',
  '① 主要内容（结论先行）',
  '② 亮点金句（原文摘 + 为什么亮）',
  '③ 关键词',
  '④ 联想（跟你关注的方向有什么关系）',
  '',
  '公众号文章、普通网页都行。一次发一个链接。',
].join('\n')

export function createBot({ account, config, log, onDigest }) {
  const api = createClient({ token: account.botToken, baseUrl: account.baseUrl, log })
  const q = []
  let busy = false
  let stopped = false
  const seen = new Set()

  async function runDigest(url) {
    const skillDir = config.skillDir
    const prompt = [
      '用户在微信里发来一个链接，请用 article-digest 技能做四段式解读，直接把结果输出到标准输出。',
      '',
      `链接：${url}`,
      '',
      '要求：',
      '- 微信版格式：【主要内容】【亮点金句】【关键词】【联想与关联】【自检】，纯文本，不要表格、不要代码块',
      '- 全篇 1500 字以内',
      `- 关注点配置在 ${skillDir}/references/interests.json，先读它再做匹配`,
      '- 只输出解读内容本身：不要寒暄、不要"好的，我来帮你"、不要复述我的要求',
    ].join('\n')

    return await new Promise((resolve, reject) => {
      const args = [...(config.dshArgs || []), '--profile', config.headlessProfile || 'headless', prompt]
      const child = spawn(config.dshBin, args, {
        cwd: config.workdir || process.env.HOME,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          ARTICLE_DIGEST_SKILL: skillDir,
          ...(loadApiKey() ? { DEEPSEEK_API_KEY: loadApiKey() } : {}),
        },
      })
      let out = ''
      let err = ''
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL') } catch {}
        reject(new Error(`解读超时（${Math.round(config.timeoutMs / 1000)}s）`))
      }, config.timeoutMs || 300000)
      child.stdout.on('data', (d) => { out += d.toString('utf8') })
      child.stderr.on('data', (d) => { err += d.toString('utf8') })
      child.on('error', (e) => { clearTimeout(timer); reject(e) })
      child.on('close', (code) => {
        clearTimeout(timer)
        const text = cleanOutput(out)
        if (text) resolve(text)
        else reject(new Error(`没拿到输出（exit ${code}）${err ? '：' + err.slice(-300) : ''}`))
      })
    })
  }

  /** 去掉 agent 常见的开场白 / 收尾 / ANSI */
  function cleanOutput(s) {
    let t = String(s || '').replace(/\u001b\[[0-9;]*m/g, '').trim()
    // 去掉最前面的 "好的，我来..." 之类
    t = t.replace(/^(好的|好|OK|ok|收到)[^\n]{0,40}\n+/, '')
    // 去掉 trailing 提示
    t = t.replace(/\n+(以上|希望)[^\n]{0,60}$/u, '')
    return t.trim()
  }

  async function handle(msg, text) {
    const from = msg.from_user_id
    if (!from) return
    if (account.userId && from !== account.userId) {
      log(`忽略非本人消息：${from}`)
      return
    }
    const ctx = msg.context_token || ''

    const m = URL_RE.exec(text || '')
    if (!m) {
      await api.sendText({ fromUserId: account.accountId, toUserId: from, contextToken: ctx, text: HELP })
      log(`回了使用说明（${HELP.length} 字）`)
      return
    }
    const url = m[0].replace(/[.,，。;；]+$/, '')
    log(`收到链接：${url}`)
    await api.sendText({
      fromUserId: account.accountId, toUserId: from, contextToken: ctx,
      text: '收到，正在读…（一般 1–3 分钟）',
    })
    try {
      const t0 = Date.now()
      const digest = await runDigest(url)
      log(`解读完成：${digest.length} 字，用时 ${Math.round((Date.now() - t0) / 1000)}s`)
      const parts = chunkText(digest, 1400)
      log(`分成 ${parts.length} 条发回`)
      for (let i = 0; i < parts.length; i++) {
        const head = parts.length > 1 ? `（${i + 1}/${parts.length}）\n` : ''
        await api.sendText({ fromUserId: account.accountId, toUserId: from, contextToken: ctx, text: head + parts[i] })
      }
      onDigest?.({ url, chars: digest.length, ok: true })
    } catch (e) {
      log(`解读失败：${e.message}`)
      await api.sendText({
        fromUserId: account.accountId, toUserId: from, contextToken: ctx,
        text: `没读成：${String(e.message).slice(0, 200)}\n\n换个公开链接，或者把正文粘给我。`,
      })
      onDigest?.({ url, ok: false, error: String(e.message) })
    }
  }

  async function drain() {
    if (busy || stopped) return
    busy = true
    while (q.length && !stopped) {
      const { msg, text } = q.shift()
      try { await handle(msg, text) } catch (e) { log(`处理消息出错：${e.message}`) }
    }
    busy = false
  }

  async function loop() {
    let failures = 0
    while (!stopped) {
      try {
        const resp = await api.getUpdates(config.buf || undefined)
        if (resp?.get_updates_buf) {
          config.buf = resp.get_updates_buf
          config.saveBuf?.(resp.get_updates_buf)
        }
        if (resp?.ret === -14) {
          log('微信会话过期（ret=-14），暂停 1 小时')
          await new Promise((r) => setTimeout(r, 3600000))
          continue
        }
        if (resp?.ret !== undefined && resp.ret !== 0) {
          log(`getupdates ret=${resp.ret} ${resp.retmsg || ''}`)
        }
        for (const msg of resp?.msgs || []) {
          const id = msg.message_id
          if (id && seen.has(id)) continue
          if (id) {
            seen.add(id)
            if (seen.size > 800) {
              const drop = [...seen].slice(0, 400)
              for (const d of drop) seen.delete(d)
            }
          }
          const text = textOf(msg)
          if (!text) continue
          log(`来消息：${text.slice(0, 60)}`)
          q.push({ msg, text })
        }
        drain()
        failures = 0
      } catch (e) {
        if (stopped) break
        failures++
        const wait = failures >= 3 ? 30000 : 3000
        log(`轮询出错（第 ${failures} 次）：${e.message}，${wait / 1000}s 后重试`)
        await new Promise((r) => setTimeout(r, wait))
      }
    }
  }

  return {
    runDigest,
    start() { log('微信 BOT 开始轮询'); loop() },
    stop() { stopped = true; log('微信 BOT 已停止') },
    help: HELP,
  }
}
