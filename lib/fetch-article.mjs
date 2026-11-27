/**
 * 抓正文：把链接变成纯文本，再交给 dsh 解读
 * ============================================================================
 * 为什么要自己抓：直接把链接丢给 agent 的 WebFetch，公众号文章有一半会被拦。
 * 实测（2026-11-27）：
 *   == 手机微信 UA ==  → 302 到「未知错误」页
 *   == 桌面 Chrome UA == → 200，3.9 MB 正常正文
 * 所以这里固定用桌面 UA，并自己把 HTML 拆成纯文本，agent 只负责读文件。
 * ============================================================================
 */

const DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36'

/** 页面被拦 / 被删 / 需要验证的特征串 */
const BLOCK_PATTERNS = [
  '未知错误',
  '环境异常',
  '访问过于频繁',
  '该内容已被发布者删除',
  '此内容因违规无法查看',
  '请在微信客户端打开',
]

const ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  mdash: '—', ndash: '–', hellip: '…', middot: '·', ldquo: '“', rdquo: '”',
  lsquo: '‘', rsquo: '’', copy: '©', reg: '®', trade: '™', times: '×', divide: '÷',
}

function decodeEntities(s) {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => safeChar(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => safeChar(parseInt(d, 10)))
    .replace(/&([a-z]+);/gi, (m, n) => ENTITIES[n.toLowerCase()] ?? m)
}

function safeChar(code) {
  try { return String.fromCodePoint(code) } catch { return '' }
}

/** HTML → 纯文本（保留段落换行，去掉脚本样式导航） */
export function htmlToText(html) {
  let h = String(html || '')
  h = h.replace(/<!--[\s\S]*?-->/g, '')
  h = h.replace(/<(script|style|noscript|svg|iframe|head)\b[\s\S]*?<\/\1>/gi, '')
  // 块级标签换行
  h = h.replace(/<(br|hr)\s*\/?>/gi, '\n')
  h = h.replace(/<\/(p|div|section|article|li|h[1-6]|tr|blockquote|pre)>/gi, '\n')
  h = h.replace(/<(p|div|section|article|li|h[1-6]|tr|blockquote|pre)\b[^>]*>/gi, '\n')
  h = h.replace(/<[^>]+>/g, '')
  h = decodeEntities(h)
  // 归一空白：行内多空格压成一个，空行压成一个
  h = h.split('\n').map((l) => l.replace(/[ \t\u00a0\u3000]+/g, ' ').trim()).join('\n')
  h = h.replace(/\n{3,}/g, '\n\n').trim()
  return h
}

/** 从整页里挑正文容器，挑不到就用整页 */
function pickBody(html) {
  const wx = /<div[^>]+id="js_content"[^>]*>([\s\S]*?)<\/div>\s*<\/div>/i.exec(html)
  if (wx) return wx[1]
  const rich = /<div[^>]+class="[^"]*rich_media_content[^"]*"[^>]*>([\s\S]*?)<\/div>\s*<\/div>/i.exec(html)
  if (rich) return rich[1]
  const art = /<article[^>]*>([\s\S]*?)<\/article>/i.exec(html)
  if (art) return art[1]
  const main = /<main[^>]*>([\s\S]*?)<\/main>/i.exec(html)
  if (main) return main[1]
  const body = /<body[^>]*>([\s\S]*?)<\/body>/i.exec(html)
  return body ? body[1] : html
}

function pickTitle(html) {
  const cands = [
    /<meta[^>]+property="og:title"[^>]+content="([^"]*)"/i,
    /<meta[^>]+name="twitter:title"[^>]+content="([^"]*)"/i,
    /<h1[^>]+class="[^"]*rich_media_title[^"]*"[^>]*>([\s\S]*?)<\/h1>/i,
    /<h1[^>]*>([\s\S]*?)<\/h1>/i,
    /<title[^>]*>([\s\S]*?)<\/title>/i,
  ]
  for (const re of cands) {
    const m = re.exec(html)
    if (m) {
      const t = htmlToText(m[1]).trim()
      if (t) return t
    }
  }
  return ''
}

/**
 * 抓一篇文章
 * @returns {Promise<{ok:boolean, reason?:string, url:string, finalUrl?:string, title?:string,
 *                    text?:string, chars?:number, truncated?:boolean, status?:number}>}
 */
export async function fetchArticle(url, { timeoutMs = 30000, maxChars = 14000, minChars = 300 } = {}) {
  let res
  try {
    res = await fetch(url, {
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        'User-Agent': DESKTOP_UA,
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      },
    })
  } catch (e) {
    return { ok: false, url, reason: `抓取失败：${e.message}` }
  }

  const ctype = res.headers.get('content-type') || ''
  if (!/text\/html|application\/xhtml|text\/plain/i.test(ctype)) {
    return { ok: false, url, status: res.status, reason: `不是网页（${ctype.split(';')[0] || '未知类型'}），PDF/图片这类暂时读不了` }
  }
  if (!res.ok) {
    return { ok: false, url, status: res.status, reason: `HTTP ${res.status}` }
  }

  let html = ''
  try { html = await res.text() } catch (e) {
    return { ok: false, url, reason: `读取正文失败：${e.message}` }
  }

  const blocked = BLOCK_PATTERNS.find((p) => html.includes(p))
  if (blocked && html.length < 60000) {
    return { ok: false, url, status: res.status, reason: `页面被拦（命中「${blocked}」）` }
  }

  const title = pickTitle(html)
  let text = htmlToText(pickBody(html))
  if (text.length < minChars) {
    // 正文容器没抠对时退回整页
    const whole = htmlToText(html)
    if (whole.length > text.length) text = whole
  }
  if (text.length < minChars) {
    return { ok: false, url, status: res.status, title, reason: `正文太短（${text.length} 字），可能是 JS 渲染页` }
  }

  const truncated = text.length > maxChars
  if (truncated) text = text.slice(0, maxChars) + '\n\n…（正文过长，已截断）'

  return {
    ok: true, url, finalUrl: res.url || url, title,
    text, chars: text.length, truncated, status: res.status,
  }
}
