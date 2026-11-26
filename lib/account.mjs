/**
 * 找微信账号：accounts/ 下可能有多份（每次重新绑定会多一份），
 * 必须取 createdAt 最新的那份，否则会拿死 token 一直轮询 -14。
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

const WCC = join(homedir(), '.wechat-claude-code')

export function findAccount() {
  const best = []
  for (const d of [join(WCC, 'accounts'), WCC]) {
    if (!existsSync(d)) continue
    for (const f of readdirSync(d)) {
      if (!f.endsWith('.json') || f === 'config.json') continue
      try {
        const a = JSON.parse(readFileSync(join(d, f), 'utf8'))
        if (a?.botToken && a?.accountId) {
          best.push({ ...a, _t: Date.parse(a.createdAt || 0) || 0 })
        }
      } catch {}
    }
  }
  if (!best.length) return null
  best.sort((x, y) => y._t - x._t)
  return best[0]
}
