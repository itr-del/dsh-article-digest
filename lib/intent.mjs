/**
 * 微信消息 → 意图
 * ============================================================================
 * 支持的说法（实测过的原话也在里面）：
 *   「去ima知识库：解析文章，里，解析第一篇」   → 知识库=解析文章，第 1 篇
 *   「ima 解析文章 第2篇」                     → 知识库=解析文章，第 2 篇
 *   「解析第三篇」                             → 默认知识库（解析文章），第 3 篇
 *   「在ima知识库里，把 B站 的第12篇 解析一下」 → 知识库=B站，第 12 篇
 *   「ima 列表」/「知识库里有什么」             → 列目录
 *   「ima B站 搜 加息」                        → 在 B站 库里搜「加息」
 *   「https://…」                              → 直接解读链接
 *   「正文：<粘的文章>」                        → 直接解读粘过来的正文
 *
 * 知识库名不在这里校验：一次消息可能给出多个候选，由调用方拿真实知识库列表去认。
 * ============================================================================
 */
import { cnToInt } from './ima.mjs'

const URL_RE = /https?:\/\/[^\s<>"'）)】\]]+/i
const INDEX_RE = /第\s*([零〇一二三四五六七八九十两百\d]+)\s*[篇条个]/u

/** 是指令的一部分、不能当知识库名的词 */
const SKIP_WORDS = new Set([
  '知识库', '知识库里', '里', '中', '内', '的', '把', '和', '以及', '给', '帮我', '请',
  'ima', 'IMA', 'Ima', '解析', '解读', '看', '读', '去', '从', '在', '打开', '查看', '发',
])

/** 列表/搜索这类「不是名字」的尾巴 */
const NOT_NAME_RE = /有什么|有哪些|都有啥|列表|清单|目录|多少|几个|里|呢|吗|下|一下/u
const LIST_RE = /(?:列表|清单|目录|有什么|有哪些|都有啥|list|ls)/i
const SEARCH_RE = /(?:搜|查找|找一下|search)\s*[:：]?\s*(.+)$/i

const LEAD_STRIP_RE = /^(?:在|去|从|把|到|给|打开|查看|请|帮我|去把|从)/u
const TAIL_STRIP_RE = /(?:知识库里|知识库|文件夹里|文件夹|里|中|内|的)$/u

function clean(s) {
  return String(s || '').replace(/[\u200b-\u200f]/g, '').trim()
}

/** 归一化一个候选名字，不像名字就返回 '' */
function normName(raw) {
  let t = String(raw || '').trim()
  t = t.replace(LEAD_STRIP_RE, '')
  t = t.replace(TAIL_STRIP_RE, '')
  t = t.trim()
  if (!t || t.length > 24) return ''
  if (SKIP_WORDS.has(t)) return ''
  if (NOT_NAME_RE.test(t)) return ''
  if (/^[，,。;；：:\s]+$/.test(t)) return ''
  return t
}

/**
 * 按优先级收集知识库名候选
 * @returns {string[]} 可能为空
 */
function kbCandidates(text, indexMatch) {
  const head = indexMatch ? text.slice(0, text.indexOf(indexMatch[0])) : text
  const out = []
  const push = (v) => {
    const n = normName(v)
    if (n && !out.includes(n)) out.push(n)
  }

  // 1) 冒号写法：「去ima知识库：解析文章，里，解析第一篇」
  const colon = /(?:ima|IMA)?\s*知识库?\s*[：:]\s*([^，,。;；：:\s]{1,24})/u.exec(head)
  if (colon) push(colon[1])

  // 2) ima/知识库 后面第一个像名字的词
  const after = /(?:ima|IMA)\s*([^，,。;；：:]{1,30})/u.exec(head)
  if (after) for (const tok of after[1].split(/[\s，,、。;；：:]+/)) push(tok)

  // 3) 「知识库X」连写
  const glued = /知识库([^\s，,。;；：:]{1,20})/u.exec(head)
  if (glued) push(glued[1])

  // 4) 兜底：把整句切成词，去掉指令词后剩下的中英文词组都当候选
  for (const tok of head.split(/[\s，,、。;；：:（）()【】]+/)) push(tok)

  return out
}

/**
 * @returns {{kind:'url'|'ima'|'ima-list'|'ima-search'|'text'|'help',
 *            url?:string, kbCandidates?:string[], kb?:string, index?:number,
 *            keyword?:string, text?:string}}
 */
export function parseIntent(rawText, { defaultKb = '解析文章' } = {}) {
  const text = clean(rawText)
  if (!text) return { kind: 'help' }

  // 粘正文优先（正文里可能带链接，别被当成链接）
  const pasted = /^(?:正文|内容|全文)\s*[：:]\s*([\s\S]+)$/u.exec(text)
  if (pasted && pasted[1].length > 200) {
    return { kind: 'text', text: pasted[1].trim() }
  }

  const wantsIma = /ima|IMA|知识库/u.test(text)
  const idx = INDEX_RE.exec(text)

  if (wantsIma && LIST_RE.test(text) && !idx) {
    const cands = kbCandidates(text, null)
    return { kind: 'ima-list', kbCandidates: cands, kb: cands[0] || defaultKb }
  }

  const searchHit = wantsIma ? SEARCH_RE.exec(text) : null
  if (searchHit) {
    const cands = kbCandidates(text, null)
    return {
      kind: 'ima-search',
      kbCandidates: cands,
      kb: cands[0] || defaultKb,
      keyword: searchHit[1].replace(/[的篇条个]\s*$/u, '').trim(),
    }
  }

  // 第 N 篇：带 ima/知识库，或者干脆只说「解析第2篇」
  if (idx) {
    const n = cnToInt(idx[1])
    if (Number.isFinite(n) && n > 0) {
      const cands = kbCandidates(text, idx)
      return { kind: 'ima', kbCandidates: cands, kb: cands[0] || defaultKb, index: n }
    }
  }

  const urlMatch = URL_RE.exec(text)
  if (urlMatch) {
    return { kind: 'url', url: urlMatch[0].replace(/[.,，。;；、]+$/, '') }
  }

  return { kind: 'help' }
}
