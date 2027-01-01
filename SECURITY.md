# 安全政策 / Security Policy

`dsh-agent-business` 是 **[Coolha](https://ai.coolha.com)** 开源维护的插件，采用 MIT 许可。

## 报告安全漏洞

**请勿在公开 Issue 中直接披露未修复的安全漏洞。** 请通过以下私密渠道联系维护团队：

- **GitHub Security Advisories（推荐）**：<https://github.com/coolha-com/dsh-agent-business/security/advisories/new>
- **Coolha 官网**：<https://ai.coolha.com>

提交报告时请尽量包含：受影响的版本/commit、复现步骤、潜在影响与（如方便）修复建议。我们会在收到后尽快确认并协同发布修复。

## 安全边界说明

本插件面向商家自建云端 Agent 营业场景，核心安全约束如下：

- **非托管（Non-custodial）**：插件不代持、不代转资金，不引入支付机构 SDK；支付回调经验签与金额/币种/商户号核对后幂等入账。
- **密钥仅走 `env://`**：所有密钥与令牌仅通过环境变量或 `env://` 引用读取，禁止内联写入 `merchant.json` 或提交到仓库。
- **默认 fail-closed**：管理面端点（经反向代理或公网访问时必须配置 `DSH_ADMIN_TOKEN`）、程序化写接口（`DSH_MERCHANT_API_KEY`）、敏感与出账动作（审批服务缺失时拒绝）默认关闭。
- **出站与协议防护**：内置 SSRF 目标地址校验、反伪造 `X-Forwarded-For` 解析、分面限流、微信支付 v3 回调时间戳重放窗口校验与 PII 加密落盘。

## English Summary

Please report vulnerabilities privately via [GitHub Security Advisories](https://github.com/coolha-com/dsh-agent-business/security/advisories/new) instead of opening a public issue. Maintained by **[Coolha](https://ai.coolha.com)**.
