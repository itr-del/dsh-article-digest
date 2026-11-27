#!/usr/bin/env node
/**
 * 独立跑微信 BOT（不依赖 DSH 进程活着）。
 *   node bin/wxbot.mjs
 * 插件里也会起一份，但有单实例锁，不会重复轮询。
 */
import { existsSync, readdirSync, readFileSync, mkdirSync, appendFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { createBot } from '../lib/bot.mjs'
import { HOME, acquire, release } from '../lib/lock.mjs'
import { findAccount } from '../lib/account.mjs'

const WCC = join(homedir(), '.wechat-claude-code')
const SKILL = join(homedir(), '.claude', 'skills', 'article-digest')

function log(line) {
  mkdirSync(HOME, { recursive: true })
  const s = `${new Date().toISOString()}  ${line}`
  appendFileSync(join(HOME, 'bot.log'), s + '\n')
  console.log(s)
}
const readJson = (p, d) => { try { return JSON.parse(readFileSync(p, 'utf8')) } catch { return d } }


const lock = acquire()
if (!lock.ok) { console.log(`已有实例在跑（pid ${lock.pid}），不重复启动`); process.exit(0) }
process.on('SIGTERM', () => { release(); process.exit(0) })
process.on('SIGINT', () => { release(); process.exit(0) })

const account = findAccount()
if (!account) { console.error('没找到微信账号：先跑 wechat-claude-code 扫码绑定'); release(); process.exit(1) }
if (!existsSync(join(SKILL, 'SKILL.md'))) { console.error(`技能没装：${SKILL}`); release(); process.exit(1) }

const cfgPath = join(HOME, 'config.json')
const cfg = {
  headlessProfile: 'headless', dshBin: '', dshArgs: [], timeoutMs: 300000, workdir: homedir(), onlyUserId: '',
  imaDefaultKb: '解析文章', imaSaveKb: '解析文章', imaFallback: true,
  ...readJson(cfgPath, {}),
}
if (!existsSync(cfgPath)) { mkdirSync(HOME, { recursive: true }); writeFileSync(cfgPath, JSON.stringify(cfg, null, 2)) }

const bufPath = join(HOME, 'get_updates_buf')
const buf = existsSync(bufPath) ? readFileSync(bufPath, 'utf8').trim() : ''

const bin = cfg.dshBin || [join(homedir(), '.npm-global', 'bin', 'dsh'), '/usr/local/bin/dsh'].find((p) => existsSync(p)) || 'dsh'

const bot = createBot({
  account: { ...account, userId: cfg.onlyUserId || account.userId },
  config: { ...cfg, skillDir: SKILL, homeDir: HOME, dshBin: bin, buf, saveBuf: (b) => { try { writeFileSync(bufPath, b) } catch {} } },
  log,
  onDigest: (r) => log(`解读结果：${JSON.stringify(r)}`),
})
log(`微信 BOT 启动：账号 ${account.accountId}，dsh=${bin}，技能=${SKILL}`)
bot.start()
