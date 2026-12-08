# CHANGELOG

## 0.1.0

首个版本。

- 在 `agent/pre-step` 抢在官方阈值检查之前做压缩判断，只在安全点动手，一次安全点只试一次。
- 两个档位：`conservative`（0.75）、`aggressive`（0.60）。
- 压缩前后写账本（`pending` / `files` / `rules` / 最近 10 次压缩），并在下一轮系统提示里重新注入清单。
- 诊断开关 `debug`：每步把用量与安全点标记写进 `<ledger>.debug`。
- 手动强压开关 `forceOnce`：下一个安全点无视比例压一次（调试用）。

已知限制：

- 依赖 DSH 内部接口（`compactRegion` 等），非稳定 API。
- 只在 DSH `0.2.2-rc.1` 上验证过。
- 多实例共用一个账本文件会互相覆盖，没有加锁。
