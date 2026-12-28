# FlowCarto · 业务逻辑地图

**开源内测版 · 4.7.1 预览**　[下载 4.7.1 内测包](https://github.com/RidenShogunei/FlowCarto/releases/tag/v4.7.1-beta.1) · [反馈问题](https://github.com/RidenShogunei/FlowCarto/issues/new/choose) · [使用指南](docs/guide.md) · [MIT](LICENSE)

![FlowCarto · 这次改动，影响哪条业务规则？](media/cover.jpg)

**包邮门槛从 99 元调到 129 元，购物车提示和结算运费会一起变吗？**

FlowCarto 用一张可编辑的架构图展示项目能力和协作关系。选中「计算运费」，展开判断条件，点行号核对源码。你或编程助手保存改动后，可以在原图上看修改前后的差异，再沿调用关系找到需要复测的入口。

支持 Python、JavaScript 和 TypeScript。VS Code、Cursor、Codex 与 OpenCode 共用项目画布。同一台电脑、同一系统用户打开相同的本地项目根目录，即可接着查看已生成的业务图。编辑器需要信任该工作区。已有 Codex 业务图可直接恢复。旧版编辑器的历史记录在「编辑器工具」中查看。

总览默认显示业务图。有改动的模块直接显示最近的未读变化，点击「变化概览」展开统计。「图层」提供路径、证据与归属检查。「更多」中可以编辑架构、开始新一轮和核对分析进度。

打开模块或下钻步骤时，上方保留上层节点和相邻分支，下方阅读流程与源码。点击上层节点或「返回上一级」回到上层，按 Esc 先关详情再逐层返回。建图中断时可以在停止原因旁重新扫描并重试。

## 安装

4.7.1 修复本轮改动失败后无法重试的问题，显示具体分析阶段与失败原因。支持 OpenCode 技能安装包和 OpenCode 2.x 模型后端。建图时，模型能在本轮分析范围内按文件名、关键词或行号查找实现，跟进采样中缺失的调用和分支。画布也能追踪 Python 调用结果存入局部变量后参与的判断。安装[可选分析器](docs/analysis-engine.md)后，在「实现路径 → 关键决策」核对调用位置、候选实现和后续条件。

主画布打开后，VS Code 和 Cursor 的侧栏可以搜索业务模块、源码文件和函数。点击模块，在主区对照业务步骤和对应的代码行。点击「展开流程图」追踪交接条件。需要逐条检查差异时，选择「审阅本模块」。

在「实现路径」里展开同一处调用，核对哪些实现仍能选择、条件在哪里、返回数据是否还会被本地筛选。各端共用同一套逻辑。[可选 Python 后台环境与限制](docs/analysis-engine.md)。

按使用环境下载 4.7.1 预览版安装包，也可以[从源码构建](#从源码构建)。

Codex、OpenCode、VS Code 和 Cursor 共用架构画布。预览版在总图按逻辑和架构主题显示未读进度，点击「查看变化」查看规则、调用及影响。展开源码证据可逐处核对，再次修改的主题会重新亮起。架构定义保存在本机，支持导入和导出。

| 使用环境 | 下载 | 安装方式 |
| --- | --- | --- |
| VS Code 1.100+ 或兼容的 Cursor | [business-logic-workbench-4.7.1.vsix](https://github.com/RidenShogunei/FlowCarto/releases/download/v4.7.1-beta.1/business-logic-workbench-4.7.1.vsix) | 扩展面板 → 更多操作 → 从 VSIX 安装 |
| Codex | [flowcarto-codex-4.7.1.zip](https://github.com/RidenShogunei/FlowCarto/releases/download/v4.7.1-beta.1/flowcarto-codex-4.7.1.zip) | 解压时保留隐藏目录 `.agents`，按 [Codex 安装说明](docs/codex.md) 操作 |
| OpenCode 1.x / 2.x | [flowcarto-opencode-4.7.1.zip](https://github.com/RidenShogunei/FlowCarto/releases/download/v4.7.1-beta.1/flowcarto-opencode-4.7.1.zip) | 解压后运行 `node install.mjs`，见 [OpenCode 安装说明](docs/opencode.md) |

三个安装包可独立使用，下载后可用 [SHA256SUMS](https://github.com/RidenShogunei/FlowCarto/releases/download/v4.7.1-beta.1/SHA256SUMS) 核对文件完整性。分析 Python 项目需 Python 3.11+。扩展 ID 沿用 `logic-workbench.business-logic-workbench`，可在旧版上直接升级。已打开的窗口请在方便时重载。

> **源码与费用**　仅查看本地模块和调用关系无需模型。新项目默认关闭智能更新。手动分析、启用智能更新或开启改动解读后，所选模型可能收到项目说明、源码片段和改动，可能产生费用。本机 CLI 也可能联网。请先确认分析范围和服务商，妥善保管含源码的缓存和导出文件。

## 快速体验

1. 在源码目录中用编辑器打开 [examples/checkout](examples/checkout/demo.js) 文件夹。在活动栏选择 FlowCarto，打开工作台，点「先看本地模块」。这一步无需模型或 API Key。
2. 点「展开模块」查看文件调用，找出购物车和结算分别调用了哪个函数。点「查看依据」核对调用位置。箭头指向被调用方，位置不代表执行顺序。
3. 在 `shipping.js` 中把 99 改为 129 并保存。展开「查看实时源码和调用」，检查标为修改的文件。在示例目录运行 `node demo.js`，比较 109 元订单的提示和运费。

| 订单金额 | 满 99 元包邮 | 满 129 元包邮 |
| --- | --- | --- |
| 98 元 | 运费 8 元 | 运费 8 元 |
| 109 元 | 包邮 | 运费 8 元 |
| 129 元 | 包邮 | 包邮 |

## 在业务图上审查改动

要看这条规则如何影响流程，先在修改前生成业务图。用「配置模型或 CLI」选择 OpenAI 兼容 API、Codex CLI、Claude Code、GitHub Copilot CLI 或 OpenCode。测试连接并保存，确认范围后点击「开始分析」。可在「架构偏好」里描述模块边界。等架构图生成后再修改门槛。需要后续自动更新时勾选「智能更新业务图」，需要模型解读局部变化时另行勾选「AI 解读改动并更新原图」。

试着在已有计价函数内增加大额采购审批。保存后，模型可以把新增的审批条件和处理步骤挂到原业务上。点击新卡片查看步骤，选择「接入与影响」核对原路径、可能受影响的扣款环节和源码。撤销修改后，相应分支也会撤下。

| 想查什么 | 在工作台里怎么找 |
| --- | --- |
| 哪条规则决定了运费 | 从总图点进结算流程，逐层展开，点文件行号查看该修订的实现 |
| 刚才改了哪些步骤 | 展开「本轮改动」，选择「最近保存」或查看本轮累计差异 |
| 还有哪些入口需要复测 | 点「查看全局影响」，沿相关路径打开调用两端，检查购物车和结算 |
| 如何把结果交给同事或 AI | 执行「FlowCarto: 导出当前分析结果」，选择 Mermaid、源码证据 JSON 或已有业务场景 Markdown |

## 内测范围

- 业务图由模型提炼。静态调用可提示检查方向，动态分派和运行时注册可能遗漏。标为「可能影响」时，请核对源码和测试。
- 入口多或调用复杂时，部分任务可能缺少证据而暂停。请查看缺口，必要时缩小分析范围。新架构图在保存时核对局部差异。新增入口、共享逻辑变化或大规模重构时，请根据提示决定是否重新建图。
- 本轮按净差异累计，撤销后相应改动会消失。重新完成全局分析会更新对照基线，需要长期保留时请先导出。
- 监听的是项目文件变化。多个工具同时编辑时，无法仅凭一次保存认定是谁改了代码。

## 从源码构建

修改源码后可用 `npm run format` 统一 TypeScript、样式和 JavaScript 脚本的格式。`npm run check` 同时检查格式、类型和测试。

需要 Node.js 22.18+、npm、Git 和 Python 3.11+，请确保 `python` 可用。下方命令检出与安装包对应的 4.7.1 预览版源码。已有该版本源码时，从 `npm ci` 开始执行。

```sh
git clone --branch v4.7.1-beta.1 https://github.com/RidenShogunei/FlowCarto.git
cd FlowCarto
npm ci
npm run check
npm run package:beta
```

`npm run package:beta` 会校验并生成根目录的 VSIX、`dist/` 内的 Codex ZIP、OpenCode ZIP 和 SHA256SUMS。单独构建编辑器扩展用 `npm run package`，单独构建 Codex 插件目录用 `npm run package:codex`，OpenCode 技能用 `npm run package:opencode`。

## 反馈与贡献

欢迎[提交最小复现](https://github.com/RidenShogunei/FlowCarto/issues/new/choose)。请注明版本、操作步骤、修改前后的规则、预期影响的入口，以及实际多标或漏标的位置。请勿上传真实项目、模型记录、密钥、个人路径或未脱敏的截图。提交代码前请附合成样例和回归测试。

[分析原理](docs/analysis-engine.md) · [设计与验收](docs/live-structure.md) · [版本维护](AGENTS.md) · [版本记录](CHANGELOG.md) · [第三方软件声明](THIRD_PARTY_NOTICES.txt)
