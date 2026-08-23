# Local Gateway Provider

使用 DSH 自带的 `openai-responses` 协议接入本地网关，并将官方 `openai` 路由设为默认；独立的 `openai-local-gateway` 路由保留作备用。

```yaml
# recovery
current_row: 0
last_action: "official openai Responses route and Antigravity tool smoke test returned account count 1"
next: "complete"
```

## Final Summary

- `C:\Users\黄斌\.dsh\settings.yaml` 的官方 `openai` 路由使用 `api: openai-responses`，地址为 `http://127.0.0.1:18787/v1`。
- 同文件保留 `openai-local-gateway` 作为显式备用路由，也使用 `openai-responses`。
- `C:\Users\黄斌\.dsh\.credentials.yaml` 新增 `LOCAL_GATEWAY_API_KEY: sk-local`，未写入代码仓库。
- 默认模型改为 `openai / gpt-5.6-sol`。
- 通过真实浏览器会话在官方 Responses 路由下完成 `antigravity_accounts` 工具调用并得到账号数量 `1`。
- 修复 Antigravity 公开状态中的 `undefined` 字段，确保工具结果满足 DSH 无损 JSON 要求。
