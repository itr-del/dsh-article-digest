/**
 * dsh-article-digest —— host 半端
 * ============================================================================
 * 干两件事：
 *   1. **装技能**：把包里 `skills/article-digest/` 铺到 `~/.claude/skills/article-digest/`，
 *      DSH 的技能目录就能扫到它（SKILL.md + references/interests.json）。
 *   2. **微信 BOT**：长轮询 iLink（`ilinkai.weixin.qq.com`），收到链接就起一个
 *      `dsh --profile headless <prompt>` 按技能解读，结果切块发回微信。
 *
 * 家里（`$DSH_HOME/article-digest/`）：
 *   config.json        —— 开关 / dsh 路径 / 超时 / 白名单
 *   get_updates_buf    —— 微信轮询游标（断了能接上）
 *   bot.log            —— 谁发来什么、解读成没成
 * ============================================================================
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync, appendFileSync, cpSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { createBot } from './lib/bot.mjs'
import { acquire as acquireLock, release as releaseLock } from './lib/lock.mjs'
import { findAccount } from './lib/account.mjs'

export const name = 'article-digest'
export const inject = ['tools']

const PKG_DIR = dirname(fileURLToPath(import.meta.url))
const HOME = process.env.DSH_HOME
  ? join(process.env.DSH_HOME, 'article-digest')
  : join(homedir(), '.dsh', 'article-digest')
const SKILL_SRC = join(PKG_DIR, 'skills', 'article-digest')
const SKILL_DST = join(homedir(), '.claude', 'skills', 'article-digest')
const WCC_DIR = join(homedir(), '.wechat-claude-code')

function log(line) {
  try {
    mkdirSync(HOME, { recursive: true })
    appendFileSync(join(HOME, 'bot.log'), `${new Date().toISOString()}  ${line}\n`)
  } catch {}
}

function readJson(p, dflt) {
  try { return JSON.parse(readFileSync(p, 'utf8')) } catch { return dflt }
}

function writeJson(p, v) {
  mkdirSync(dirname(p), { recursive: true })
  writeFileSync(p, JSON.stringify(v, null, 2) + '\n')
}

/** 铺技能：包里有、目标没有或版本旧就覆盖；用户改过 interests.json 则保留 */
function installSkill({ force = false } = {}) {
  const interests = join(SKILL_DST, 'references', 'interests.json')
  const keepInterests = !force && existsSync(interests)
  const backup = keepInterests ? readFileSync(interests, 'utf8') : null
  mkdirSync(SKILL_DST, { recursive: true })
  cpSync(SKILL_SRC, SKILL_DST, { recursive: true, force: true })
  if (backup) writeFileSync(interests, backup)
  log(`技能已铺到 ${SKILL_DST}${keepInterests ? '（保留了你改过的 interests.json）' : ''}`)
  return { dir: SKILL_DST, keptInterests: keepInterests }
}


function dshBin(cfg) {
  if (cfg.dshBin) return cfg.dshBin
  const cand = [
    join(homedir(), '.npm-global', 'bin', 'dsh'),
    '/usr/local/bin/dsh',
    '/usr/bin/dsh',
  ].find((p) => existsSync(p))
  return cand || 'dsh'
}

export function apply(ctx, hostConfig = {}) {
  const cfgPath = join(HOME, 'config.json')
  // 优先级：默认 < 家目录 config.json < profile 里传进来的 config（patch 说了算）
  const cfg = {
    enabled: true,
    wechat: true,
    headlessProfile: 'headless',
    dshBin: '',
    dshArgs: [],
    timeoutMs: 300000,
    workdir: homedir(),
    onlyUserId: '',
    imaDefaultKb: '解析文章',   // 「解析第N篇」默认去哪个知识库
    imaSaveKb: '解析文章',      // 链接读不了时存进哪个知识库（空串=不存）
    imaFallback: true,          // 抓不到正文时是否走 IMA 兜底
    ...readJson(cfgPath, {}),
    ...(hostConfig && typeof hostConfig === 'object' ? hostConfig : {}),
  }
  if (!existsSync(cfgPath)) writeJson(cfgPath, cfg)

  const bufPath = join(HOME, 'get_updates_buf')
  const buf = existsSync(bufPath) ? readFileSync(bufPath, 'utf8').trim() : ''

  let skillInfo = null
  try {
    skillInfo = installSkill()
  } catch (e) {
    log(`铺技能失败：${e.message}`)
  }

  const account = cfg.wechat ? findAccount() : null
  let bot = null
  let botState = '未启动'

  let heldLock = false
  if (cfg.enabled && cfg.wechat && account) {
    const lock = acquireLock()
    if (!lock.ok) {
      botState = `已有实例在轮询（pid ${lock.pid}），本插件不重复起`
      log(botState)
    } else {
    heldLock = true
    try {
      bot = createBot({
        account: { ...account, userId: cfg.onlyUserId || account.userId },
        config: {
          ...cfg,
          skillDir: SKILL_DST,
          homeDir: HOME,
          dshBin: dshBin(cfg),
          buf,
          saveBuf: (b) => { try { writeFileSync(bufPath, b) } catch {} },
        },
        log,
        onDigest: (r) => log(`解读结果：${JSON.stringify(r)}`),
      })
      bot.start()
      botState = `运行中（${account.accountId}）`
    } catch (e) {
      botState = `启动失败：${e.message}`
      log(botState)
      releaseLock(); heldLock = false
    }
    }
  } else if (!cfg.wechat) {
    botState = '已关闭（config.wechat=false）'
  } else if (!account) {
    botState = '没有微信账号（先跑 wechat-claude-code 扫码绑定）'
  }

  ctx.tools.register({
    name: 'article_digest_status',
    description: '看 article-digest 插件状态：技能装没装、微信 BOT 在不在线、最近解读记录。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute() {
      let tail = ''
      try {
        const f = join(HOME, 'bot.log')
        if (existsSync(f)) tail = readFileSync(f, 'utf8').trim().split('\n').slice(-8).join('\n')
      } catch {}
      return [
        `技能目录：${SKILL_DST}`,
        `SKILL.md：${existsSync(join(SKILL_DST, 'SKILL.md')) ? '✓' : '✗'}`,
        `interests.json：${existsSync(join(SKILL_DST, 'references', 'interests.json')) ? '✓' : '✗'}`,
        `微信 BOT：${botState}`,
        `微信号：${account?.accountId || '（没找到）'}`,
        `家目录：${HOME}`,
        tail ? `\n最近日志：\n${tail}` : '',
      ].filter(Boolean).join('\n')
    },
  })

  ctx.tools.register({
    name: 'article_digest_install',
    description: '把 article-digest 技能重新铺到 ~/.claude/skills（默认保留你改过的 interests.json）。',
    parameters: {
      type: 'object',
      properties: { force: { type: 'boolean', description: 'true = 连 interests.json 也覆盖回默认' } },
      additionalProperties: false,
    },
    async execute({ force } = {}) {
      const r = installSkill({ force: !!force })
      return `已铺到 ${r.dir}${r.keptInterests ? '（保留了你的 interests.json）' : '（含默认 interests.json）'}`
    },
  })

  ctx.tools.register({
    name: 'article_digest_wechat_test',
    description: '往你自己的微信发一条测试消息，验证 BOT 通道通不通。',
    parameters: {
      type: 'object',
      properties: { text: { type: 'string', description: '要发的内容（默认一句测试）' } },
      additionalProperties: false,
    },
    async execute({ text } = {}) {
      if (!account) return '没有微信账号，先用 wechat-claude-code 扫码绑定'
      const { createClient } = await import('./lib/wechat.mjs')
      const api = createClient({ token: account.botToken, baseUrl: account.baseUrl, log })
      await api.sendText({
        fromUserId: account.accountId,
        toUserId: cfg.onlyUserId || account.userId,
        text: text || 'article-digest 测试消息：通道正常 ✅',
      })
      return `已发送到 ${cfg.onlyUserId || account.userId}`
    },
  })

  log(`插件就绪：技能=${SKILL_DST} 微信=${botState}`)
  return () => { bot?.stop?.(); if (heldLock) releaseLock() }
}
