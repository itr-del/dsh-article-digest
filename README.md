# dsh-article-digest

把「发个链接，我按四段式读给你」做成 DSH 插件：技能 + 微信 BOT。

## 装了什么

| 部分 | 位置 | 作用 |
|---|---|---|
| 技能 | `~/.claude/skills/article-digest/` | `SKILL.md` + `references/interests.json`，DSH 任何会话里都能用 |
| 插件 | profile 的 `node_modules/dsh-article-digest` | 铺技能 + 三个工具 |
| BOT | `wechat-article-digest.service`（systemd --user） | 微信收链接 → 起 headless dsh 解读 → 切块发回 |

## 微信怎么用

四种说法：

| 你发的 | 它做什么 |
|---|---|
| 文章链接 | 抓正文 → 四段式解读 → 切块发回 |
| `ima 解析文章 第1篇` | 从 IMA 知识库「解析文章」取第 1 篇来解读 |
| `ima 列表` / `ima B站 搜 加息` | 列出知识库里有什么 / 搜一下 |
| `正文：<粘的文章>` | 直接读你粘的正文 |

回复格式固定四段：`【主要内容】【亮点金句】【关键词】【联想与关联】【自检】`，全篇 1500 字内。

关注点、口味都写在 `~/.claude/skills/article-digest/references/interests.json`，改完立刻生效。

### 为什么正文要自己抓

公众号文章直接丢给 agent 抓，经常只拿到「未知错误」页——微信对**手机 UA 从服务器访问**是会拦的。实测：

| UA | 结果 |
|---|---|
| 手机微信 UA | `302` → 「未知错误」 |
| 桌面 Chrome UA | `200`，3.9 MB 正常正文 |

所以 `lib/fetch-article.mjs` 固定用桌面 UA 抓，自己把 HTML 拆成纯文本，再把**文件路径**交给 dsh 读——不依赖 agent 的 WebFetch。

### IMA 知识库（`lib/ima.mjs`）

腾讯 IMA 的 OpenAPI 只有 10 个接口，能读的只有：

| 接口 | 用途 |
|---|---|
| `get_addable_knowledge_base_list` | 列出可写入的知识库 → 拿 `kb_id` |
| `get_knowledge_list` | 按目录列条目 → 拿 `media_id` + 标题 |
| `get_media_info` | `media_id` → 原文链接 |
| `search_knowledge` | 库内搜索 |
| `import_urls` | 把链接丢进库（服务端去抓） |

**没有「取正文」的接口**——正文永远要自己按 URL 抓。所以 IMA 在这里的作用是「按序号/关键词找到那篇文章」，而不是替我们解析。

凭证放 `~/.config/ima/{client_id,api_key}`（或 `~/.dsh/ima/`），到 <https://ima.qq.com/agent-interface> 生成。

抓不到正文的链接（PDF、要登录的、JS 渲染的）会自动用 `import_urls` 存进 `config.imaSaveKb` 指定的知识库，用户能在 IMA 客户端里看；想让我读就把正文复制过来加「正文：」。

### 配置（`~/.dsh/article-digest/config.json`）

| 字段 | 默认 | 说明 |
|---|---|---|
| `imaDefaultKb` | `解析文章` | 「第 N 篇」默认查哪个知识库 |
| `imaSaveKb` | `解析文章` | 读不了的链接存到哪（空串=不存） |
| `imaFallback` | `true` | 抓不到正文时是否走 IMA 兜底 |
| `timeoutMs` | `300000` | 单次解读超时 |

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
