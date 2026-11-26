#!/usr/bin/env node
/**
 * 本地绑定页：http://127.0.0.1:8931
 * 页面上永远是最新的绑定二维码（微信扫一下 → 确认 → 服务自动重启）
 * 二维码图用 qrserver 生成；链接本身直接取自 bin/bind.mjs 写的 qr.txt。
 */
import { createServer } from 'node:http'
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { HOME } from '../lib/lock.mjs'

const PORT = Number(process.env.QR_PORT || 8931)

const page = (link) => `<!doctype html><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="refresh" content="6">
<title>微信 BOT 绑定</title>
<style>
 body{font:16px/1.6 -apple-system,"PingFang SC",sans-serif;margin:0;min-height:100vh;
      display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px;
      background:#0f1115;color:#e8eaed;text-align:center;padding:24px}
 img{width:280px;height:280px;background:#fff;padding:10px;border-radius:12px}
 code{background:#1c1f26;padding:3px 8px;border-radius:6px;font-size:12px;word-break:break-all;display:inline-block;max-width:560px}
 .t{font-size:20px;font-weight:600} .s{color:#9aa0a6;font-size:14px}
</style>
<div class="t">微信扫这个码，把 BOT 绑回去</div>
<img src="https://api.qrserver.com/v1/create-qr-code/?size=560x560&margin=0&data=${encodeURIComponent(link)}" alt="QR">
<div class="s">扫码后手机上点「确认」→ 页面会自己变绿 → 我这边自动重启 BOT</div>
<div><code>${link}</code></div>
<div class="s">（页面每 6 秒刷新，码一直是最新的）</div>`

createServer((req, res) => {
  const bound = join(HOME, 'bound.txt')
  if (existsSync(bound)) {
    const who = readFileSync(bound, 'utf8').trim()
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(`<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<body style="background:#0b2e13;color:#d7ffe0;font:16px/1.7 -apple-system,sans-serif;display:grid;place-items:center;height:100vh;text-align:center">
<div><div style="font-size:22px;font-weight:600;margin-bottom:8px">✅ 绑定成功</div>
<div>${who}</div><div style="color:#8ecf9e;font-size:14px;margin-top:10px">BOT 已重启，去微信里发个链接试试</div></div></body>`)
    return
  }
  const f = join(HOME, 'qr.txt')
  const link = existsSync(f) ? readFileSync(f, 'utf8').trim() : ''
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  if (!link) {
    res.end('<meta charset="utf-8"><body style="background:#0f1115;color:#e8eaed;font-family:sans-serif;display:grid;place-items:center;height:100vh">绑定进程没跑：<code>node bin/bind.mjs</code></body>')
    return
  }
  res.end(page(link))
}).listen(PORT, '127.0.0.1', () => console.log(`绑定页：http://127.0.0.1:${PORT}`))
