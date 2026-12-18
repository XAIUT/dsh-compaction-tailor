# dsh-compaction-tailor

给 DeepSeek Harness（DSH）用的小插件：**不改压缩算法，只改「什么时候压」和「压完补什么」。**

它复用 DSH 自带的 `compactRegion`，不重新实现摘要；多出来的只有几件事：

1. **在安全点压**，不在半句话中间压。
2. **压完把没干完的事塞回系统提示**（账本 ledger）。
3. **压缩后可选再写一份中文摘要**（`humanize`，默认开）：让当前模型把官方英文摘要改写成中文版，记进账本；失败就放弃，不挡主压缩。

> ⚠️ **它依赖 DSH 的内部接口（`compactRegion`、`agent/pre-step`、`system-prompt/assemble`），这些不是稳定公开 API。** DSH 升级后可能失效；失效时报错到日志，不会静默跳过，但**不要把它当成能跟着大版本走的东西**。
>
> 另外：**官方压缩永远优先。** 它只在自己被调用、且轮到自己判断时才动手；官方先触发就更没它的事。想让它先说话，得调档位或调官方的阈值。

## 它解决什么问题

DSH 自带的压缩按上下文比例触发。真跑起来会遇到两个尴尬：

- **时候不对**：刚开口、或者正跑到一半被压，容易丢正在办的上下文。
- **压完失忆**：摘要会省掉细节，「还没干完的事」往往第一批被省掉。

这个插件做三件事：

- 等到一轮结束（`agent/idle` / 安全点）再压，且**一次安全点只试一次**。
- 压缩前后各写一次账本（默认 `~/.dsh/compaction-ledger.json`），把 `pending`（没干完的）、`files`（改过哪些文件）、`rules`（今日定下的规矩）和最近几次压缩记下来；下一轮系统提示里重新注入一段清单。
- 补记官方压缩；`humanize` 开启时再调用当前模型写一份中文摘要（失败就放弃，不挡压缩）。

**安全点没有信号时它不压缩**（宁可等下一轮，也不在半句话中间切）。所以你会看到「比例早过了、但它一直没动」——那不是坏了，是没等到安全点。

## 两个档位

| 档位 | 触发比例 | 适合 |
|---|---|---|
| `conservative` | 0.75 | 平时用，少压、保上下文 |
| `aggressive` | 0.60 | 想省 token、或上下文明显吃紧时 |

改 `gear` 即可，不用改代码。

## 安装

要求：DSH `0.2.2-rc.1` 附近版本，Node ≥ 22。

把目录放进 profile 的依赖里，然后在 `cordis.patch.yml` 挂上：

```yaml
- insert:
    - id: compaction-tailor
      name: 'dsh-compaction-tailor'
```

插件自带 `cordis.patch.yml`，DSH 的 bundle 机制会读它。**挂上后必须重启一次**才生效。

### 怎么确认它真的在跑（不要只看「没报错」）

「加载成功」和「真的生效」是两件事，分三步验：

1. **加载**：重启后 DSH 能正常起来、没报插件加载失败 → 说明被读到了。
2. **被调用**：把 `debug` 设成 `true`，重启。下一个安全点之后，看 `~/.dsh/compaction-ledger.json.debug` 里有没有 `prestep safe=1 usage={...}` 这种行。
3. **真压过**：`~/.dsh/compaction-ledger.json` 里的 `compactions` 数组有没有新条目（`at` / `tokens` / `gear`）。

三步都过了才算装成功。只有第 1 步过了、后面没动静，通常是**还没到安全点**或者**比例没到**。

## 配置

| 键 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `enabled` | boolean | `true` | `false` = 完全停用，交回官方压缩 |
| `gear` | `conservative` \| `aggressive` | `conservative` | 见上面的档位表；填别的会 warn 并回落保守档 |
| `debug` | boolean | `false` | `true` = 每步往 `.debug` 记一行用量（排查用，平时关着） |
| `forceOnce` | boolean | `false` | `true` = 下一个安全点无视比例压一次 |
| `ledgerFile` | string | 空 | 留空 = `~/.dsh/compaction-ledger.json` |
| `humanize` | boolean | `true` | `true` = 压缩后让当前模型把官方摘要重写成中文版；出错不影响主压缩 |

```yaml
- id: compaction-tailor
  config:
    enabled: true
    gear: conservative
    debug: false
    forceOnce: false
    ledgerFile: ''
    humanize: true
```

⚠️ **`forceOnce` 的危险**：它会在下一个安全点**立刻压**，不管上下文多满。调试时用得着；压完记得改回 `false`，否则每次重启后第一个安全点都会硬压一次，把好好的上下文切碎。

⚠️ **多个 DSH 实例共用一个 `ledgerFile` 会互相覆盖**（没有加锁）。同时开两个进程时，请给每个实例配不同的 `ledgerFile`。

⚠️ **路径的坑**：默认路径是 `path.join(os.homedir(), '.dsh', ...)`。在 Windows 上 `homedir()` 给的是 `%USERPROFILE%`，能正常拼；但如果你把 DSH 装到了非 `~/.dsh` 的位置，**必须显式设 `ledgerFile`**，否则它写到一个不存在的地方（会 warn，不会崩）。

## 它不做什么

- 不实现压缩摘要；`humanize` 开启时只调用当前会话的模型服务重写一份中文摘要，不联网查资料，也不把摘要发往别处。
- 不改官方压缩的阈值；官方先触发它不拦。
- 不碰你的会话内容以外的文件；只写 `ledgerFile` 那一个 json 和它的 `.debug`。

## 已知限制

- 只在 DSH `0.2.2-rc.1` 上跑过（见文件头的内部接口警告）。
- 账本只保留最近 10 次压缩；**文件本身不会自动清理**，长期跑要自己看一眼大小。
- 没有做多实例锁（见上面的警告）。
- `humanize` 会在压缩后额外调用一次模型；输出最多 800 字，失败只是没有这份中文摘要。

## 测试

```bash
node --test test/gear.test.mjs test/ledger.test.mjs test/plugin.test.mjs \
  test/retain.test.mjs test/safe-point.test.mjs test/select-range.test.mjs
```

45 个用例，全部是纯函数和假对象，不碰真会话。

> 注意：Windows 下 `node --test test/` 这种目录写法不认，要逐个列文件（上面的脚本用的就是列文件的形式）。

## 许可

MIT。用得上就拿去改。

## 致谢

感谢一位早期使用者在实际使用中提出的需求与反馈——这个插件最早是为了解决「压完就忘掉没干完的事」这个具体问题才写的。
