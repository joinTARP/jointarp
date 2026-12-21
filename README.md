# TARP

TARP 是一款由 AI 主持的文字角色扮演应用。支持 AI 队友、自定义模组和语音朗读，模组与存档保存在本机。

支持 Windows、macOS 和 Linux，暂不支持真人在线联机。AI 和语音需连接服务商，相关内容会发送给服务商，费用按其规则计收。

[官网下载](https://jointarp.party/) · [使用文档](https://jointarp.party/docs/getting-started/introduction/) · [模组规范](https://jointarp.party/docs/modules/structure/)

## 本地开发

需要 Bun 1.4.5 或更新版本，在仓库根目录运行：

```sh
bun install --frozen-lockfile
bun run dev
```

本仓库使用 Bun workspace，仅维护根级 `bun.lock`。根目录的 `bun run typecheck` 会用 `bun check` 检查所有工作区，`bun run fmt:check` 可检查全仓格式。桌面应用位于 `apps/desktop/`，共享代码与模组 CLI 位于 `packages/`。

[桌面开发](apps/desktop/README.md) · [模组 CLI](packages/module-cli/README.md) · [开发文档](docs/README.md) · [测试维护](docs/测试维护.md) · [发布流程](docs/发布流程.md)

## Antigravity ACP

桌面端检测到本机可执行的 `agy` 后，会在模型设置中提供 Google Antigravity（agy ACP）。TARP 只启动官方 ACP 子进程，凭据继续由 `agy` 管理，不会读取、复制或保存 Antigravity OAuth token。TARP 不启用 `--dangerously-skip-permissions`，无法展示的 ACP 权限请求会按安全策略拒绝。

如果应用没有检测到 `agy`，可以在启动环境中设置 `AGY_ACP_CLI` 为可执行文件的绝对路径。使用前请先在 `agy` CLI 中完成登录。

## Grok Build ACP

桌面端检测到本机可执行的 `grok` 后，会在模型设置中提供 Grok Build。TARP 使用 Grok Build 官方文档提供的 `grok agent --always-approve stdio` ACP 入口，模型目录、流式回复、工具调用和会话恢复都走标准 ACP。登录凭据仍由 Grok Build 管理，TARP 不读取、复制或保存 Grok token，也不会创建工作树。

如果应用没有检测到 `grok`，可以设置 `GROK_ACP_CLI` 或 `TARP_GROK_ACP_CLI` 为可执行文件的绝对路径。使用前请先在 Grok Build CLI 中完成登录。`--always-approve` 是 Grok 官方为非交互 ACP 客户端提供的自动批准模式，运行时仍应把 TARP 只用于可信的本地工作区。

## 许可证

原创代码与文档采用 [GPL-3.0-only](LICENSE)，允许商业使用。版权及授权范围见 [NOTICE.md](NOTICE.md)；第三方依赖、模组、规则和素材遵循各自的授权条件。
