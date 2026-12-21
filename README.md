# FlowCarto · 业务逻辑地图

**开源内测版 · 主分支 2.9.1**　[下载已发布的 2.6.1 内测包](https://github.com/RidenShogunei/FlowCarto/releases/tag/v2.6.1-beta.1) · [反馈问题](https://github.com/RidenShogunei/FlowCarto/issues/new/choose) · [使用指南](docs/guide.md) · [MIT](LICENSE)

![FlowCarto · 这次改动，影响哪条业务规则？](media/cover.jpg)

**包邮门槛从 99 元调到 129 元，购物车提示和结算运费会一起变吗？**

FlowCarto 把项目的业务流程画在编辑器里。选中「计算运费」，展开判断条件，点行号核对源码。你或编程助手保存改动后，可以在原图上看修改前后的差异，再沿调用关系找到需要复测的入口。

支持 Python、JavaScript 和 TypeScript。本次内测以 Windows 下的 VS Code 为主，也提供 Cursor 安装方式和独立的 Codex 本地插件。

## 安装

主分支 2.9.1 在 Codex、VS Code 和 Cursor 上共用业务路径总览。可按入口下钻，跨建图保留改动，手动开始新一轮。连续保存按差异排队，重复改动合并到最新内容。用户补充信息后能继续同一任务的流程，可在总图上查看回线和依据。按下方构建说明运行 `npm run package:beta`，可得到 `business-logic-workbench-2.9.1.vsix` 和 `flowcarto-codex-2.9.1.zip`。下表提供已发布的内测包。

| 使用环境 | 下载 | 安装方式 |
| --- | --- | --- |
| VS Code 1.100+ 或兼容的 Cursor | [business-logic-workbench-2.6.1.vsix](https://github.com/RidenShogunei/FlowCarto/releases/download/v2.6.1-beta.1/business-logic-workbench-2.6.1.vsix) | 扩展面板 → 更多操作 → 从 VSIX 安装 |
| Codex | [flowcarto-codex-2.6.1.zip](https://github.com/RidenShogunei/FlowCarto/releases/download/v2.6.1-beta.1/flowcarto-codex-2.6.1.zip) | 解压时保留隐藏目录 `.agents`，按 [Codex 安装说明](docs/codex.md) 操作 |

这两个包可独立使用。分析 Python 项目需 Python 3.11+。扩展 ID 沿用 `logic-workbench.business-logic-workbench`，可在旧版上直接升级。已打开的窗口请在方便时重载。

> **源码与费用**　仅查看本地模块和调用关系无需模型。新项目默认关闭智能更新。手动分析、启用智能更新或开启改动解读后，所选模型可能收到项目说明、源码片段和改动，可能产生费用。本机 CLI 也可能联网。请先确认分析范围和服务商，妥善保管含源码的缓存和导出文件。

## 快速体验

1. 下载并解压[本版源码](https://github.com/RidenShogunei/FlowCarto/archive/refs/tags/v2.6.1-beta.1.zip)，用编辑器打开 [examples/checkout](examples/checkout/demo.js) 文件夹。在活动栏选择 FlowCarto，打开工作台，点「先看本地模块」。这一步无需模型或 API Key。
2. 点「展开模块」查看文件调用，找出购物车和结算分别调用了哪个函数。点「查看依据」核对调用位置。箭头指向被调用方，位置不代表执行顺序。
3. 在 `shipping.js` 中把 99 改为 129 并保存。展开「查看实时源码和调用」，检查标为修改的文件。在示例目录运行 `node demo.js`，比较 109 元订单的提示和运费。

| 订单金额 | 满 99 元包邮 | 满 129 元包邮 |
| --- | --- | --- |
| 98 元 | 运费 8 元 | 运费 8 元 |
| 109 元 | 包邮 | 运费 8 元 |
| 129 元 | 包邮 | 包邮 |

## 在业务图上审查改动

要看这条规则如何影响流程，先在修改前生成业务图。用「配置模型或 CLI」选择 OpenAI 兼容 API、Codex CLI、Claude Code、GitHub Copilot CLI 或 OpenCode。测试连接并保存，确认范围后点击「开始分析」。等全局业务图生成后再修改门槛。需要后续自动更新时勾选「智能更新业务图」，需要模型解读局部变化时另行勾选「AI 解读改动并更新原图」。

试着在已有计价函数内增加大额采购审批。保存后，模型可以把新增的审批条件和处理步骤挂到原业务上。点击新卡片查看步骤，选择「接入与影响」核对原路径、可能受影响的扣款环节和源码。撤销修改后，相应分支也会撤下。

| 想查什么 | 在工作台里怎么找 |
| --- | --- |
| 哪条规则决定了运费 | 从总图点进结算流程，逐层展开，点文件行号查看该修订的实现 |
| 刚才改了哪些步骤 | 展开「本轮改动」，选择「最近保存」或查看本轮累计差异 |
| 还有哪些入口需要复测 | 点「查看全局影响」，沿相关路径打开调用两端，检查购物车和结算 |
| 如何把结果交给同事或 AI | 执行「FlowCarto: 导出当前分析结果」，选择 Mermaid、源码证据 JSON 或已有业务场景 Markdown |

## 内测范围

- 业务图由模型提炼。静态调用可提示检查方向，动态分派和运行时注册可能遗漏。标为「可能影响」时，请核对源码和测试。
- 入口多或调用复杂时，部分任务可能缺少证据而暂停。请查看缺口，必要时缩小分析范围。局部保存通常只检查改动，新增入口、尚未明确的共享逻辑变化或大规模重构可能触发总图复核。
- 本轮按净差异累计，撤销后相应改动会消失。重新完成全局分析会更新对照基线，需要长期保留时请先导出。
- 监听的是项目文件变化。多个工具同时编辑时，无法仅凭一次保存认定是谁改了代码。

## 从源码构建

修改源码后可用 `npm run format` 统一 TypeScript、样式和 JavaScript 脚本的格式。`npm run check` 同时检查格式、类型和测试。

需要 Node.js 22.18+、npm、Git 和 Python 3.11+，请确保 `python` 可用。克隆项目后在根目录执行下列命令。

```sh
git clone https://github.com/RidenShogunei/FlowCarto.git
cd FlowCarto
npm ci
npm run check
npm run package:beta
```

`npm run package:beta` 会校验并生成根目录的 VSIX、`dist/` 内的 Codex ZIP 和 SHA256SUMS。单独构建编辑器扩展用 `npm run package`，单独构建 Codex 插件目录用 `npm run package:codex`。

## 反馈与贡献

欢迎[提交最小复现](https://github.com/RidenShogunei/FlowCarto/issues/new/choose)。请注明版本、操作步骤、修改前后的规则、预期影响的入口，以及实际多标或漏标的位置。请勿上传真实项目、模型记录、密钥、个人路径或未脱敏的截图。提交代码前请附合成样例和回归测试。

[分析原理](docs/analysis-engine.md) · [设计与验收](docs/live-structure.md) · [版本维护](AGENTS.md) · [版本记录](CHANGELOG.md) · [第三方软件声明](THIRD_PARTY_NOTICES.txt)
