# 贡献指南 / Contributing

感谢关注与参与 `dsh-agent-business`！本仓库由 **[Coolha](https://ai.coolha.com)** 开源维护：

- 仓库地址：<https://github.com/coolha-com/dsh-agent-business>
- 问题反馈：<https://github.com/coolha-com/dsh-agent-business/issues>

## 开发原则（硬约束）

提交 PR 前请务必遵守以下约束：

1. **零运行时依赖**：`package.json` 的 `dependencies` 必须保持 `{}`，只使用 Node.js 内置模块与宿主注入能力（`@deepseek-ai/dsh-tools` / React）。
2. **密钥仅走 `env://`**：任何测试夹具、示例配置或代码中禁止硬编码私钥、Token、真实商户号或个人邮箱/本机绝对路径。
3. **鉴权与审批 fail-closed**：新增管理面或高风险动作时，必须同步更新 `lib/auth.js`、`dshWebAuthPolicyFor` 及审批闸门。
4. **诚实协议表述**：涉及 UTP / UCP / ACP / ACT / GB/Z 185 / AIP 时，只陈述「按规范字段投影 / 实现」，不得宣称已通过官方认证或支持未实现的结算能力。
5. **保持向后兼容**：变更对外端点、契约 URI 或协议版本时，优先保留旧版别名或版本协商分支。

## 提交前本地校验

仓库 CI 会在 Node `22` 与 `24` 上运行检查。请在本地确认以下指令全部通过：

```sh
npm run check
npm test
npm run validate -- examples/merchant.example.json
npm run selfcheck
```

## 分支与 PR 流程

1. Fork 本仓库并基于 `main` 创建功能分支。
2. 保持改动聚焦，为新增行为或缺陷修复补充对应的 `node --test` 用例。
3. 如涉及对外端点或配置项，同步更新 `README.md`、`docs/DETAIL.md` 或 `docs/OPERATING.md`。
4. 提交 PR 时简述变更动机、影响范围与本地验证结果。
