#!/usr/bin/env node
/**
 * 微信 BOT 重新绑定（扫码/开链接确认）
 *   node bin/bind.mjs
 *
 * 干的事：
 *   1. 找 ilinkai 要一个绑定链接（不是图片，是 weixin liteapp 链接，微信里直接打开）
 *   2. 把最新链接写进 $HOME/qr.txt，并打进日志
 *   3. 轮询状态；二维码 ~3 分钟过期就自动换新的，链接一直新鲜
 *   4. 确认后把凭证写进 ~/.wechat-claude-code/accounts/，然后重启 BOT 服务
 */
import { mkdirSync, writeFileSync, appendFileSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { execFileSync } from 'node:child_process'
import { HOME } from '../lib/lock.mjs'

const BASE = 'https://ilinkai.weixin.qq.com'
const WCC = join(homedir(), '.wechat-claude-code', 'accounts')
const POLL = 2500

function log(line) {
  mkdirSync(HOME, { recursive: true })
  const s = `${new Date().toISOString()}  ${line}`
  appendFileSync(join(HOME, 'bind.log'), s + '\n')
  console.log(s)
}

async function newQr() {
  const res = await fetch(`${BASE}/ilink/bot/get_bot_qrcode?bot_type=3`)
  const j = await res.json()
  if (j.ret !== 0 || !j.qrcode) throw new Error(`拿不到二维码：${JSON.stringify(j).slice(0, 200)}`)
  const link = j.qrcode_img_content || ''
  writeFileSync(join(HOME, 'qr.txt'), `${link}\n`)
  log(`新链接（约 3 分钟有效）：${link}`)
  return { id: j.qrcode, link }
}

async function status(id) {
  const r = await fetch(`${BASE}/ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(id)}`)
  if (!r.ok) throw new Error(`HTTP ${r.status}`)
  return r.json()
}

function saveAccount(d) {
  mkdirSync(WCC, { recursive: true })
  const acc = {
    botToken: d.bot_token,
    accountId: d.ilink_bot_id,
    baseUrl: d.baseurl || BASE,
    userId: d.ilink_user_id,
    createdAt: new Date().toISOString(),
  }
  writeFileSync(join(WCC, `${acc.accountId}.json`), JSON.stringify(acc, null, 2) + '\n')
  writeFileSync(join(HOME, 'bound.txt'), `${acc.accountId} / 用户 ${acc.userId} / ${new Date().toISOString()}\n`)
  log(`绑定成功：${acc.accountId}（用户 ${acc.userId}）`)
  return acc
}

function restartService() {
  try {
    execFileSync('systemctl', ['--user', 'restart', 'wechat-article-digest.service'], {
      env: { ...process.env, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid()}` },
      stdio: 'ignore',
    })
    log('BOT 服务已重启')
  } catch (e) {
    log(`服务重启失败（手动重启即可）：${e.message}`)
  }
}

let { id } = await newQr()
let last = ''

for (;;) {
  let st
  try {
    st = await status(id)
  } catch (e) {
    log(`查状态失败：${e.message}`)
    await new Promise((r) => setTimeout(r, 3000))
    continue
  }

  if (st.status === 'expired') {
    log('上一个链接过期了，换新的')
    ;({ id } = await newQr())
    continue
  }

  if (st.status === 'confirmed') {
    if (!st.bot_token || !st.ilink_bot_id) {
      log(`确认了但缺字段：${JSON.stringify(st).slice(0, 160)}`)
      process.exit(1)
    }
    saveAccount(st)
    restartService()
    process.exit(0)
  }

  if (st.status !== last) {
    last = st.status
    log(`状态：${st.status}${st.retmsg ? ' / ' + st.retmsg : ''}`)
  }

  if (st.status && /not_support|forbid|reject|cancel/.test(st.status)) {
    log(`绑定被拒：${st.status} ${st.retmsg || ''}`)
    process.exit(1)
  }

  await new Promise((r) => setTimeout(r, POLL))
}
