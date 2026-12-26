# 智能优化中转

`relay.py` 接收 CPE 的状态，调用模型生成锁定策略，并为每台设备保存档案。它只用 Python 3.10+ 标准库，可以跑在 VPS、NAS 或任何常开的电脑上。设备接口见 [../netopt-relay.md](../netopt-relay.md)。

## 支持的模型协议

`provider.protocol` 取以下三种之一：

| 协议 | 请求地址 | 鉴权 | `base_url` 写法 |
| --- | --- | --- | --- |
| `anthropic_messages` | `<base_url>/v1/messages` | `x-api-key` + `anthropic-version: 2023-06-01` | 不带 `/v1`，例如 `https://api.anthropic.com` |
| `openai_responses` | `<base_url>/responses` | `Authorization: Bearer` | 带 `/v1`，例如 `https://api.openai.com/v1` |
| `openai_chat_completions` | `<base_url>/chat/completions` | `Authorization: Bearer` | 带 `/v1`；大多数国内 OpenAI 兼容服务用这一种 |

模型列表统一读取 `<base_url>/models`（Anthropic 会自动补 `/v1`），只取第一页。地址不同时用 `models_url` 覆盖。

`provider` 的其余字段：

| 字段 | 说明 |
| --- | --- |
| `model` | 决策用的模型。用 `models` 命令查询可用名称 |
| `profile_model` | 可选，每日建档用的模型，默认同 `model` |
| `api_key` / `api_key_env` | 密钥本身，或保存密钥的环境变量名（推荐后者） |
| `max_tokens` | 决策输出上限，默认 1024 |
| `effort` | 可选。Anthropic 写入 `output_config.effort`，Responses 写入 `reasoning.effort` |
| `json_mode` | `prompt`（默认，只靠提示词，兼容性最好）、`object`（OpenAI 的 `json_object`）、`schema`（结构化输出，需要服务端支持） |
| `max_tokens_field` | 仅 Chat Completions：默认 `max_completion_tokens`；老的兼容服务可改成 `max_tokens` |
| `fallbacks` | 仅官方 Anthropic 地址：默认开启服务端拒答回退（`fallbacks: "default"`），设 `false` 关闭 |
| `timeout` | 单次请求超时（秒），默认 120 |

不论哪种 `json_mode`，模型输出都会再按设备端的规则校验一遍：设备没上报过的小区代号会被删掉，时段为空时退回 `unlock`。模型调用失败或输出无效时，中转返回 `{"policy": null}`，设备继续用原策略或本地规则。

## 部署

协议客户端放在 `package/network/utils/c8-cellular/files/llm.py`，路由器的“直连模型”模式也用它。在仓库里可以直接运行；单独部署时，把 `llm.py` 和 `relay.py` 放在同一目录。

```sh
cp ../../../package/network/utils/c8-cellular/files/llm.py .   # 单独部署时
python3 relay.py token                      # 生成设备令牌
cp relay.example.json relay.json            # 填写令牌、设备代号和模型
export ANTHROPIC_API_KEY=...                # 或者 api_key_env 指向的其他变量
python3 relay.py models -c relay.json       # 列出可用模型
python3 relay.py check -c relay.json        # 用一份样例状态试跑一次决策
python3 relay.py serve -c relay.json
```

设备只连接 HTTPS。可以在配置里填 `tls_cert` / `tls_key`，也可以只监听 `127.0.0.1`，前面放 Caddy 或 nginx 终止 TLS。设备代号由路由器本地的盐生成，页面上不显示。可以先把令牌配成 `"*"`，等设备第一次请求后，从 `data_dir` 下的目录名（`d_` 加 12 位十六进制，即 `d:…`）找到代号，再改成只允许这台设备。

最后在路由器的「智能优化」页填入中转地址（例如 `https://relay.example.com:8787`）和令牌，并勾选“启用云端决策”。

## 数据和费用

`data_dir/<设备>/` 下保存四个文件：`policy.json`（当前策略）、`profile.json`（站点档案）、`decisions.jsonl`（每次决策的触发原因、用量和结果）、`reports.jsonl`（每小时上报）。两个日志超过 2 MiB 时只保留后一半。

省 token 的措施：

- 30 分钟内状态没有明显变化时，直接复用上一份策略，不调用模型。
- 档案每 24 小时由一次上报触发更新。
- 指令和档案放在固定前缀里：Anthropic 打缓存断点，Responses 带 `prompt_cache_key`，Chat 依赖服务端的自动前缀缓存。

## 测试

```sh
python3 -m unittest test_relay
```

测试在本机起一个假的上游，按三种协议回应，检查请求拼接、响应解析、模型列表、鉴权、缓存复用和每日建档。如果能导入设备端的 `optimizer.py`（需要 pyserial），还会确认设备接受中转生成的策略。
