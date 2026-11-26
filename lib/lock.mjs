/** 单实例锁：插件和独立 runner 只能有一个在轮询 */
import { existsSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

export const HOME = process.env.DSH_HOME
  ? join(process.env.DSH_HOME, 'article-digest')
  : join(homedir(), '.dsh', 'article-digest')

function alive(pid) {
  try { process.kill(pid, 0); return true } catch { return false }
}

export function acquire() {
  const f = join(HOME, 'bot.pid')
  if (existsSync(f)) {
    const pid = Number(readFileSync(f, 'utf8').trim())
    if (pid && alive(pid)) return { ok: false, pid }
  }
  writeFileSync(f, String(process.pid))
  return { ok: true }
}

export function release() {
  try { unlinkSync(join(HOME, 'bot.pid')) } catch {}
}
