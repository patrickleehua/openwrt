# 智能优化中转协议

设备只调用自建中转的三个 HTTPS 接口；模型调用、站点档案和历史都放在中转端，更换模型服务商不需要改固件。

所有请求使用 JSON，并带 `Authorization: Bearer <令牌>`。设备不跟随重定向，单次超时 15 秒，响应超过 64 KiB 直接丢弃。中转出错时设备沿用未过期的策略，策略过期后改用本地规则。

## 代号

设备不上传小区原始参数，统一使用代号：

- 小区：`c:` 加 HMAC-SHA256(盐, `LTE:<EARFCN>:<PCI>` 或 `NR:<ARFCN>:<PCI>`) 的前 6 位十六进制。
- 设备：`d:` 加 HMAC-SHA256(盐, `device`) 的前 12 位。
- `unlock` 表示由模组自动选网。

盐在首次保存优化设置时生成，只保存在设备的 `/etc/c8-cellular/optimizer.json`。中转无法还原代号，只需原样使用。

## GET /v1/policy?device=<设备代号>

优化服务启动时调用一次，用于取回最新的有效策略。没有策略时返回 `{"policy": null}`。

## POST /v1/decide

请求一份新策略。两次请求至少间隔 10 分钟，每天最多 50 次。`trigger` 的取值如下：

| 取值 | 含义 |
| --- | --- |
| `expired` | 没有策略，或者策略已过期 |
| `perf_drop` | 近 15 分钟质量低于此时段历史质量的 70% |
| `cell_change` | 当前时段的首选小区已不可见 |
| `trial_done` | 一次切换的试运行结束（保留或回退） |
| `guard_unlock` | 兜底保护因无数据解除了锁定 |

请求示例：

```json
{
  "device": "d:3a9f0c1b22e4", "ts": 1764496800, "trigger": "perf_drop", "bucket": "wd19",
  "config": "unlock",
  "serving": {"rat": "LTE", "cell": "c:5be210", "band": 3, "rsrp": -104, "rsrq": -12, "sinr": 2,
              "ca": ["B3", "n78"], "lockable": true},
  "neighbors": [{"cell": "c:91bd07", "rat": "LTE", "rsrp": -95, "lockable": true}],
  "kpi_15m": {"q": 38.5, "sig": 0.38, "rtt_ms_p95": 85.0, "loss_pct": 0.0, "drops": 0, "dl_mbps": null},
  "history": [{"cell": "c:91bd07", "q": 81.2, "w": 3.5, "out": 0.0, "dl": 92.4},
              {"cell": "unlock", "q": 55.0, "w": 12.1, "out": 0.4, "dl": null}],
  "last_action": {"t": 1764490000, "action": "lock", "cell": "c:91bd07", "result": "kept", "q_before": 40.1, "q_after": 78.3},
  "policy_ver": 41
}
```

- `bucket`：`wd`（工作日）或 `we`（周末）加设备本地时间的小时。
- `q`：0~100 的链路质量。`sig`：0~1 的信号分。
- `w`：此时段累计的样本小时数，按 14 天半衰期衰减。
- `out`：此时段的断网次数，同样衰减。

响应可以是策略对象本身，也可以包在 `{"policy": …}` 里：

```json
{
  "policy_ver": 42, "ttl_min": 360,
  "slots": [
    {"hours": "07-18", "prefer": ["c:91bd07", "unlock"], "min_sinr": 5},
    {"hours": "18-24", "prefer": ["c:91bd07", "unlock"]},
    {"hours": "00-07", "prefer": ["unlock"]}
  ],
  "switch_if_gain_pct": 20, "min_dwell_min": 45,
  "explore": {"allowed": true, "cell": "c:7710aa", "window": "10-16"},
  "explain": "晚高峰 c:5be210 拥塞，c:91bd07 在该时段的历史质量高 40%"
}
```

## POST /v1/report

设备每小时上报一次，不需要调用模型。`cells` 是每个决策周期写入统计表的行，`outcomes` 是最近 20 次切换结果。只要返回 2xx 即可，响应内容会被忽略。

## 设备端校验

只要有一项不合规，整份策略就被丢弃，设备在日志中记录原因：

| 字段 | 约束 |
| --- | --- |
| `policy_ver` | 非负整数，不能小于设备已采用的版本 |
| `ttl_min` | 10~1440 |
| `slots` | 最多 24 段。`hours` 为 `HH-HH`，结束时刻不包含在内，可写 24，可跨午夜（如 `23-07`） |
| `prefer` | 1~8 个小区代号或 `unlock` |
| `min_sinr` | 可选，−20~40，只对当前服务小区生效 |
| `switch_if_gain_pct` | 可选，0~200 |
| `min_dwell_min` | 可选，10~720 |
| `explore` | 可选。`allowed` 为 true 时必须带 `cell` 和 `window` |
| `explain` | 最多 300 字 |

其余字段一律忽略。

设备按当前时段，从 `prefer` 中选第一个可用的小区。可用的条件是：最近 10 分钟内见过、RSRP 不低于 −110 dBm、具备锁定参数、不在冷却期。当前配置已经是首选时保持不变。云端安排的切换仍要经过勿扰时段、最短停留、次数上限和空闲流量这几道检查，并照样试运行。试运行时，质量不低于切换前才保留；探索允许低 2 分；探索每天最多一次。

## 参考实现

[netopt-relay/](netopt-relay/README.md) 是一份可直接部署的中转，支持 Anthropic Messages、OpenAI Responses 和 OpenAI Chat Completions 三种上游协议。

## 实现建议

- 每台设备保存一份站点档案，每天用汇总后的 `report` 更新一次。决策请求把档案放在固定前缀里，便于命中前缀缓存。
- 让模型按上面的结构输出 JSON，返回前先在中转端按同样的约束校验一遍。
- 模型调用失败时返回 `{"policy": null}`，不要返回错误码，设备会继续用原策略或本地规则。
