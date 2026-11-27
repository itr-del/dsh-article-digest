/**
 * IMA 知识库（腾讯 ima.qq.com）OpenAPI 客户端
 * ============================================================================
 * 官方 10 个接口里，跟这个 BOT 有关的是这四个：
 *   get_addable_knowledge_base_list  → 我能往里写东西的知识库（拿 kb_id）
 *   get_knowledge_list               → 按目录列条目（拿 media_id + 标题）
 *   get_media_info                   → media_id → 原文链接 / 笔记 id
 *   import_urls                      → 把链接丢进知识库（让 IMA 服务端去抓）
 * 没有「取正文」的接口——正文始终要自己按 url 去抓（见 fetch-article.mjs）。
 *
 * 凭证两处任一：~/.config/ima/{client_id,api_key} 或 ~/.dsh/ima/，也认环境变量。
 * ============================================================================
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

const BASE = 'https://ima.qq.com/openapi/wiki/v1'

export function imaCreds() {
  let cid = (process.env.IMA_OPENAPI_CLIENTID || '').trim()
  let key = (process.env.IMA_OPENAPI_APIKEY || '').trim()
  for (const d of [join(homedir(), '.config', 'ima'), join(homedir(), '.dsh', 'ima')]) {
    if (!cid) {
      const p = join(d, 'client_id')
      if (existsSync(p)) cid = readFileSync(p, 'utf8').trim()
    }
    if (!key) {
      const p = join(d, 'api_key')
      if (existsSync(p)) key = readFileSync(p, 'utf8').trim()
    }
  }
  return { clientId: cid, apiKey: key, ok: Boolean(cid && key) }
}

export async function imaCall(path, body = {}, { timeoutMs = 20000 } = {}) {
  const { clientId, apiKey, ok } = imaCreds()
  if (!ok) throw new Error('缺少 IMA 凭证（~/.config/ima/client_id + api_key）')
  const res = await fetch(`${BASE}/${path}`, {
    method: 'POST',
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      'ima-openapi-clientid': clientId,
      'ima-openapi-apikey': apiKey,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  })
  const raw = await res.text()
  let d
  try { d = JSON.parse(raw) } catch {
    throw new Error(`${path} 返回非 JSON（HTTP ${res.status}）：${raw.slice(0, 160)}`)
  }
  const code = d.code ?? d.ErrorCode ?? d.errcode ?? 0
  if (Number(code) !== 0) {
    throw new Error(`${path} 失败 code=${code} ${d.msg || d.Message || ''}`.trim())
  }
  return d.data ?? {}
}

/** 可写入的知识库列表 */
export async function listKbs({ limit = 50 } = {}) {
  const out = []
  let cursor = ''
  for (let page = 0; page < 6; page++) {
    const d = await imaCall('get_addable_knowledge_base_list', { cursor, limit })
    const list = d.addable_knowledge_base_list || []
    out.push(...list.filter((k) => k && k.id))
    if (d.is_end !== false) break
    const next = d.next_cursor || ''
    if (!next || next === cursor) break
    cursor = next
  }
  return out
}

/** 按名字找知识库：先精确，再模糊 */
export async function findKb(name) {
  const want = String(name || '').trim()
  const kbs = await listKbs()
  if (!want) return null
  const exact = kbs.find((k) => String(k.name || '').trim() === want)
  if (exact) return exact
  const loose = kbs.filter((k) => String(k.name || '').includes(want) || want.includes(String(k.name || '')))
  if (loose.length === 1) return loose[0]
  if (loose.length > 1) {
    // 多个候选时取名字最短的（最贴近）
    return loose.sort((a, b) => String(a.name).length - String(b.name).length)[0]
  }
  return null
}

/** 列目录里的文件条目（跳过文件夹），最多取 maxItems 个 */
export async function listItems(kbId, { folderId = '', limit = 50, maxItems = 200 } = {}) {
  const items = []
  const folders = []
  let cursor = ''
  for (let page = 0; page < 8 && items.length < maxItems; page++) {
    const body = { knowledge_base_id: kbId, limit, cursor }
    if (folderId) body.folder_id = folderId
    const d = await imaCall('get_knowledge_list', body, { timeoutMs: 30000 })
    for (const k of d.knowledge_list || []) {
      if (!k) continue
      if (k.media_id) {
        items.push({
          mediaId: k.media_id,
          title: String(k.title || '').trim(),
          mediaType: k.media_type,
          folderId: k.parent_folder_id || '',
        })
      } else if (k.folder_id) {
        folders.push({ folderId: k.folder_id, name: String(k.name || '').trim() })
      }
    }
    if (d.is_end !== false) break
    const next = d.next_cursor || ''
    if (!next || next === cursor) break
    cursor = next
  }
  return { items: items.slice(0, maxItems), folders }
}

/** media_id → 原文链接（笔记类型返回 noteId） */
export async function mediaInfo(mediaId) {
  const d = await imaCall('get_media_info', { media_id: mediaId })
  return {
    mediaType: d.media_type,
    url: d.url_info?.url || '',
    headers: d.url_info?.headers || {},
    noteId: d.notebook_ext_info?.notebook_id || '',
  }
}

/** 把链接丢进知识库（IMA 服务端去抓，抓不着就是抓不着） */
export async function importUrl(kbId, url, folderId = '') {
  const d = await imaCall('import_urls', {
    knowledge_base_id: kbId,
    folder_id: folderId || kbId, // 根目录的 folder_id 就是 kb_id
    urls: [url],
  }, { timeoutMs: 45000 })
  const r = (d.results && d.results[url]) || {}
  return { retCode: r.ret_code ?? -1, mediaId: r.media_id || '' }
}

export async function searchKb(kbId, query, { limit = 10 } = {}) {
  const d = await imaCall('search_knowledge', { query, cursor: '', knowledge_base_id: kbId }, { timeoutMs: 30000 })
  return (d.info_list || []).slice(0, limit).map((k) => ({
    mediaId: k.media_id,
    title: String(k.title || '').trim(),
    folderId: k.parent_folder_id || '',
  }))
}

/** 中文数字 → 阿拉伯数字（一 / 十一 / 二十三 / 一百 / 3） */
export function cnToInt(s) {
  const t = String(s || '').trim()
  if (/^\d+$/.test(t)) return Number(t)
  const DIGIT = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 }
  const UNIT = { 十: 10, 百: 100 }
  let total = 0
  let num = 0
  for (const ch of t) {
    if (ch in DIGIT) num = DIGIT[ch]
    else if (ch in UNIT) {
      total += (num || 1) * UNIT[ch]
      num = 0
    } else if (ch === '零' || ch === '〇') continue
    else return NaN
  }
  return total + num
}

/**
 * 从知识库里取第 index 篇（1 起）
 * @returns {Promise<{ok:boolean, reason?:string, kb?:object, item?:object, url?:string, noteId?:string, total?:number}>}
 */
export async function resolveFromIma({ kb, index = 1, keyword = '' }) {
  const kbInfo = await findKb(kb)
  if (!kbInfo) {
    const names = (await listKbs()).map((k) => k.name).slice(0, 12).join('、')
    return { ok: false, reason: `找不到知识库「${kb}」。能写的有：${names}` }
  }

  let items
  if (keyword) {
    items = await searchKb(kbInfo.id, keyword)
    if (!items.length) return { ok: false, reason: `「${kbInfo.name}」里搜不到「${keyword}」` }
    if (index > items.length) index = items.length
  } else {
    const r = await listItems(kbInfo.id)
    items = r.items
    if (!items.length) return { ok: false, reason: `「${kbInfo.name}」里还没有内容` }
    if (index > items.length) {
      return { ok: false, reason: `「${kbInfo.name}」只有 ${items.length} 篇，没有第 ${index} 篇` }
    }
  }

  const item = items[index - 1]
  const info = await mediaInfo(item.mediaId)
  return {
    ok: true, kb: kbInfo, item, total: items.length,
    url: info.url, noteId: info.noteId, mediaType: info.mediaType,
  }
}
