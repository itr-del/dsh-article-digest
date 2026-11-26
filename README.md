# dsh-article-digest

把「发个链接，我按四段式读给你」做成 DSH 插件：技能 + 微信 BOT。

## 装了什么

| 部分 | 位置 | 作用 |
|---|---|---|
| 技能 | `~/.claude/skills/article-digest/` | `SKILL.md` + `references/interests.json`，DSH 任何会话里都能用 |
| 插件 | profile 的 `node_modules/dsh-article-digest` | 铺技能 + 三个工具 |
| BOT | `wechat-article-digest.service`（systemd --user） | 微信收链接 → 起 headless dsh 解读 → 切块发回 |

## 微信怎么用

1. 微信里给 BOT 发一个文章链接（公众号 / 普通网页都行）
2. 它会先回「收到，正在读…」，1–3 分钟后回四段：`【主要内容】【亮点金句】【关键词】【联想与关联】【自检】`
3. 发别的（不带链接）会回使用说明

关注点、口味都写在 `~/.claude/skills/article-digest/references/interests.json`，改完立刻生效。

## 会话过期了（`errcode -14`）

微信 BOT 的绑定大约几个月会掉一次。重新绑：

```bash
node ~/dsh-article-digest/bin/bind.mjs      # 一直刷新最新链接，扫到成功为止
node ~/dsh-article-digest/bin/qr-page.mjs   # 或者开个页面：http://127.0.0.1:8931
```

绑成功后 `bind.mjs` 会写 `~/.wechat-claude-code/accounts/<账号>.json` 并自动重启 BOT 服务。

## 工具（DSH 里）

- `article_digest_status` —— 技能在不在、BOT 在不在线、最近日志
- `article_digest_install` —— 重新铺技能（默认保留你改过的 `interests.json`）
- `article_digest_wechat_test` —— 往自己微信发一条测试消息

## 文件

```
index.js            插件入口（铺技能 + 起 BOT + 注册工具）
lib/wechat.mjs      iLink 协议最小客户端（getupdates / sendmessage）
lib/bot.mjs         轮询 → 解读 → 分块回复
lib/lock.mjs        单实例锁（插件和服务不会同时轮询）
bin/wxbot.mjs       独立跑 BOT（systemd 用）
bin/bind.mjs        重新绑定 + 自动刷新链接
bin/qr-page.mjs     本地绑定页
skills/article-digest/   技能本体
```

## 家里（`~/.dsh/article-digest/`）

`config.json`（开关 / 超时 / 只认某个 userId）、`get_updates_buf`（轮询游标）、`bot.log`、`qr.txt`、`bound.txt`。
