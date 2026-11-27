/**
 * 微信 BOT 主体：长轮询收消息 → 判断意图 → 跑 dsh 解读 → 回微信
 * ============================================================================
 * 两条入口：
 *   1. 发链接      → 自己先把正文抓成纯文本（桌面 UA，绕开公众号拦截），再让 dsh 读文件
 *   2. 让我去 IMA  → 「ima 解析文章 第1篇」→ 知识库取条目 → 拿原文链接 → 同上
 * 抓不到正文时：把链接存进 IMA 知识库（让 IMA 服务端去抓），并告诉用户去哪看。
 * ============================================================================
 */
import { spawn } from 'node:child_process'
import { readFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { createClient, textOf, chunkText } from './wechat.mjs'
import { parseIntent } from './intent.mjs'
import { fetchArticle } from './fetch-article.mjs'
import { resolveFromIma, findKb, listItems, searchKb, importUrl, listKbs } from './ima.mjs'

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

const HELP = [
  '发我文章，我按四段式给你读：',
  '',
  '① 主要内容（结论先行）',
  '② 亮点金句（原文摘 + 为什么亮）',
  '③ 关键词',
  '④ 联想（跟你关注的方向有什么关系）',
  '',
  '四种用法：',
  '· 直接发链接 —— 公众号文章也能读',
  '· 「ima 解析文章 第1篇」—— 从 IMA 知识库取第 N 篇来读',
  '· 「ima 列表」/「ima B站 搜 加息」—— 看知识库里有什么、搜一下',
  '· 「正文：…」—— 把文章粘给我（读不了的链接用这个）',
].join('\n')

export function createBot({ account, config, log, onDigest }) {
  const api = createClient({ token: account.botToken, baseUrl: account.baseUrl, log })
  const q = []
  let busy = false
  let stopped = false
  const seen = new Set()
  const tmpDir = join(config.homeDir || join(homedir(), '.dsh', 'article-digest'), 'tmp')

  function say(from, ctx, text) {
    return api.sendText({ fromUserId: account.accountId, toUserId: from, contextToken: ctx, text })
  }

  /**
   * 起一个 headless dsh 做解读
   * @param {{url?:string, title?:string, text?:string, note?:string}} src
   */
  async function runDigest({ url = '', title = '', text = '', note = '' }) {
    const skillDir = config.skillDir
    const lines = [
      '请用 article-digest 技能做四段式解读，直接把结果输出到标准输出。',
      '',
    ]

    let textFile = ''
    if (text) {
      mkdirSync(tmpDir, { recursive: true })
      textFile = join(tmpDir, `digest-${Date.now()}.txt`)
      writeFileSync(textFile, text, 'utf8')
      lines.push(
        `正文已经抓好了，在本地文件：${textFile}（${text.length} 字）`,
        '直接读这个文件，不要再去抓网页、不要用 WebFetch。',
      )
    } else {
      lines.push(`链接：${url}`)
    }
    if (title) lines.push(`标题：${title}`)
    if (url) lines.push(`原文链接：${url}`)
    if (note) lines.push(`补充：${note}`)

    lines.push(
      '',
      '要求：',
      '- 微信版格式：【主要内容】【亮点金句】【关键词】【联想与关联】【自检】，纯文本，不要表格、不要代码块',
      '- 全篇 1500 字以内',
      `- 关注点配置在 ${skillDir}/references/interests.json，先读它再做匹配`,
      '- 只输出解读内容本身：不要寒暄、不要"好的，我来帮你"、不要复述我的要求',
    )
    const prompt = lines.join('\n')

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
        const t = cleanOutput(out)
        if (t) resolve(t)
        else reject(new Error(`没拿到输出（exit ${code}）${err ? '：' + err.slice(-300) : ''}`))
      })
    })
  }

  /** 去掉 agent 常见的开场白 / 收尾 / ANSI */
  function cleanOutput(s) {
    let t = String(s || '').replace(/\u001b\[[0-9;]*m/g, '').trim()
    t = t.replace(/^(好的|好|OK|ok|收到)[^\n]{0,40}\n+/, '')
    t = t.replace(/\n+(以上|希望)[^\n]{0,60}$/u, '')
    return t.trim()
  }

  /** 按候选名找知识库（候选来自意图解析，最后兜底默认库） */
  async function resolveKb(candidates, dflt) {
    const tries = [...(candidates || [])]
    if (dflt && !tries.includes(dflt)) tries.push(dflt)
    for (const c of tries) {
      try {
        const kb = await findKb(c)
        if (kb) return kb
      } catch (e) {
        log(`找知识库「${c}」出错：${e.message}`)
      }
    }
    return null
  }

  async function kbHint(errMsg) {
    try {
      const names = (await listKbs()).map((k) => k.name).slice(0, 15)
      return `${errMsg}\n\n能用的知识库：${names.join('、')}`
    } catch {
      return errMsg
    }
  }

  /** 抓正文 → 解读 → 回消息 */
  async function digestAndReply({ from, ctx, url, title, text, note, source }) {
    let body = text
    let why = ''
    if (!body && url) {
      const f = await fetchArticle(url)
      if (f.ok) {
        body = f.text
        title = title || f.title
        log(`抓到正文 ${f.chars} 字${f.truncated ? '（截断）' : ''}：${url}`)
      } else {
        why = f.reason || '抓不到正文'
        log(`抓正文失败（${why}）：${url}`)
      }
    }

    if (!body && why && config.imaFallback !== false) {
      // 读不了：存进 IMA，用户还能在客户端里看
      const saved = await saveToIma(url)
      await say(from, ctx,
        `这个链接我读不了（${why}）。\n\n` +
        (saved
          ? `已经存进 IMA 知识库「${saved}」，你在 IMA 里能直接看。\n想让我读，可以在 IMA 打开后把正文复制给我，前面加「正文：」。`
          : '把正文复制给我，前面加「正文：」，我就能读。'))
      onDigest?.({ url, ok: false, error: why })
      return
    }

    try {
      const t0 = Date.now()
      const digest = await runDigest({ url, title, text: body, note })
      log(`解读完成：${digest.length} 字，用时 ${Math.round((Date.now() - t0) / 1000)}s（${source}）`)
      const parts = chunkText(digest, 1400)
      log(`分成 ${parts.length} 条发回`)
      for (let i = 0; i < parts.length; i++) {
        const head = parts.length > 1 ? `（${i + 1}/${parts.length}）\n` : ''
        await say(from, ctx, head + parts[i])
      }
      onDigest?.({ url, source, title, chars: digest.length, ok: true })
    } catch (e) {
      log(`解读失败：${e.message}`)
      await say(from, ctx, `没读成：${String(e.message).slice(0, 200)}\n\n换个公开链接，或者把正文粘给我（前面加「正文：」）。`)
      onDigest?.({ url, source, ok: false, error: String(e.message) })
    }
  }

  /** 把链接存进 IMA，返回知识库名（失败返回 ''） */
  async function saveToIma(url) {
    if (!config.imaSaveKb) return ''
    try {
      const kb = await findKb(config.imaSaveKb)
      if (!kb) return ''
      const r = await importUrl(kb.id, url)
      log(`已存进 IMA「${kb.name}」ret=${r.retCode} media=${r.mediaId ? r.mediaId.slice(0, 20) : '无'}`)
      return r.retCode === 0 ? kb.name : ''
    } catch (e) {
      log(`存进 IMA 失败：${e.message}`)
      return ''
    }
  }

  async function handleImaList(intent, from, ctx) {
    const kb = await resolveKb(intent.kbCandidates, intent.kb || config.imaDefaultKb)
    if (!kb) return say(from, ctx, await kbHint(`找不到知识库「${intent.kb}」。`))
    const { items, folders } = await listItems(kb.id, { maxItems: 60 })
    if (!items.length) return say(from, ctx, `「${kb.name}」里还没有内容。`)
    const lines = [`「${kb.name}」共 ${items.length} 篇：`, '']
    items.slice(0, 20).forEach((it, i) => {
      lines.push(`${i + 1}. ${it.title || '(无标题)'}`)
    })
    if (items.length > 20) lines.push(`…还有 ${items.length - 20} 篇`)
    if (folders.length) lines.push('', `另有 ${folders.length} 个文件夹：${folders.slice(0, 6).map((f) => f.name).join('、')}`)
    lines.push('', '说「第2篇」就解读第 2 篇。')
    return say(from, ctx, lines.join('\n'))
  }

  async function handleImaSearch(intent, from, ctx) {
    const kb = await resolveKb(intent.kbCandidates, intent.kb || config.imaDefaultKb)
    if (!kb) return say(from, ctx, await kbHint(`找不到知识库「${intent.kb}」。`))
    const hits = await searchKb(kb.id, intent.keyword)
    if (!hits.length) return say(from, ctx, `「${kb.name}」里搜不到「${intent.keyword}」。`)
    const lines = [`「${kb.name}」里搜到 ${hits.length} 条：`, '']
    hits.forEach((h, i) => lines.push(`${i + 1}. ${h.title || '(无标题)'}`))
    lines.push('', '说「第1篇」我就解读搜到的第 1 条。')
    return say(from, ctx, lines.join('\n'))
  }

  async function handleImaPick(intent, from, ctx) {
    const kb = await resolveKb(intent.kbCandidates, intent.kb || config.imaDefaultKb)
    if (!kb) return say(from, ctx, await kbHint(`找不到知识库「${intent.kb}」。`))

    let picked
    try {
      picked = await resolveFromIma({ kb: kb.name, index: intent.index })
    } catch (e) {
      return say(from, ctx, `去知识库取的时候出错：${String(e.message).slice(0, 200)}`)
    }
    if (!picked.ok) return say(from, ctx, picked.reason)
    if (!picked.url) {
      return say(from, ctx,
        `「${picked.item.title}」在知识库里没有可访问的原文（${picked.mediaType === 11 ? '这是笔记类型' : '媒体不可访问'}）。\n` +
        '在 IMA 客户端打开这篇，把正文复制给我，前面加「正文：」。')
    }

    await say(from, ctx, `从「${kb.name}」取第 ${intent.index} 篇：${picked.item.title}\n正在读…（一般 1–3 分钟）`)
    log(`IMA 取到第 ${intent.index}/${picked.total} 篇：${picked.item.title} → ${picked.url}`)
    return digestAndReply({
      from, ctx, url: picked.url, title: picked.item.title,
      source: `ima:${kb.name}#${intent.index}`,
    })
  }

  async function handle(msg, text) {
    const from = msg.from_user_id
    if (!from) return
    if (account.userId && from !== account.userId) {
      log(`忽略非本人消息：${from}`)
      return
    }
    const ctx = msg.context_token || ''
    const intent = parseIntent(text, { defaultKb: config.imaDefaultKb || '解析文章' })
    log(`意图：${intent.kind}${intent.kb ? ` kb=${intent.kb}` : ''}${intent.index ? ` #${intent.index}` : ''}${intent.keyword ? ` kw=${intent.keyword}` : ''}`)

    if (intent.kind === 'help') {
      await say(from, ctx, HELP)
      log(`回了使用说明（${HELP.length} 字）`)
      return
    }

    if (intent.kind === 'ima-list') return handleImaList(intent, from, ctx)
    if (intent.kind === 'ima-search') return handleImaSearch(intent, from, ctx)
    if (intent.kind === 'ima') return handleImaPick(intent, from, ctx)

    if (intent.kind === 'text') {
      await say(from, ctx, '收到正文，正在读…（一般 1–3 分钟）')
      return digestAndReply({ from, ctx, text: intent.text, source: 'paste' })
    }

    if (intent.kind === 'url') {
      await say(from, ctx, '收到，正在读…（一般 1–3 分钟）')
      return digestAndReply({ from, ctx, url: intent.url, source: 'url' })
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
    // 给测试用
    _handle: handle,
  }
}
