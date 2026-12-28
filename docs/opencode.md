# 在 OpenCode 中使用 FlowCarto

FlowCarto 通过 OpenCode 原生技能目录提供实时画布和一次性调用分析，支持 OpenCode 1.x / 2.x。与 VS Code、Cursor 和 Codex 打开同一个本地项目根目录时，复用画布服务、业务图、源码索引和模型设置。

## 安装或更新

[下载 FlowCarto 4.7.0 OpenCode 安装包](https://github.com/RidenShogunei/FlowCarto/releases/download/v4.7.0-beta.1/flowcarto-opencode-4.7.0.zip)，解压后进入含有 `install.mjs` 和 `skills` 的目录，执行：

```sh
node install.mjs
```

需要 Node.js 22+ 和 Git；分析 Python 还需要 Python 3.11+。安装器使用 `OPENCODE_CONFIG_DIR`，未指定时使用 `$XDG_CONFIG_HOME/opencode` 或 `~/.config/opencode`，只安装或更新 `skills/flowcarto`，保留其他技能和 OpenCode 配置。同名目录若不是本安装器管理的技能，会停止并说明位置。

OpenCode 会自动发现该目录中的 `SKILL.md`，无需修改 `opencode.json` 或执行 `opencode plugin add`。这是技能安装包。安装后新开 OpenCode 会话，在目标项目中输入：

> 用 FlowCarto 打开当前项目的实时画布。

OpenCode 2.x 也可在提示中使用 `@flowcarto`。打开回复中的本机浏览器链接；链接含有项目源码访问令牌，请勿转发。默认先显示本地源码图，无需模型。源码更新只跟踪已保存的文件。

从源码构建可运行 `npm ci`、`npm run package:opencode`，再执行 `node dist/opencode/install.mjs`。更新时重新执行新版安装器即可。新入口会让旧画布保存后退出，再恢复原项目图。

## 模型与业务图

在画布顶部「模型设置」中选择本机 CLI 或兼容 API。OpenCode 对话的模型与画布模型独立；首次默认使用 Codex CLI，可切换到 OpenCode。原项目保留已保存的选择。

OpenCode 1.x 使用隔离请求；2.x 使用独立临时服务、禁用工具的专用代理和临时配置，只读取账号已有的提供方与模型设置，不加载日常项目插件、技能或指令。2.x 请求会在 OpenCode 数据库中留下归档会话，按 OpenCode 的数据管理方式清理。支持 `provider/model#variant` 模型 ID。检测模型、测试连接均可在画布中完成。

启用 AI 业务图会把所选源码片段和后续差异发送给选定模型，可能使用额度或产生费用。确认项目与服务商后再启用「智能更新业务图」。跨端停止项目监听会影响该项目的所有画布。功能、缓存和源码证据说明见[共享画布使用指南](codex.md)。

## 一次性分析

可直接在 OpenCode 中询问：

> 用 FlowCarto 查看本次改动影响哪些入口，给出调用关系和源码行号。

技能中的本地扫描器只读取文件，不执行项目代码，也不另行调用模型。OpenCode 对话本身仍按当前模型计费。

## 卸载

关闭画布后，删除 OpenCode 配置目录下的 `skills/flowcarto` 即可。项目业务图和设置位于 `~/.flowcarto`，由所有客户端共用，卸载技能不会清除它们。

技能发现机制参见 [OpenCode 官方技能说明](https://opencode.ai/docs/skills/)，2.x 兼容方式参见[官方迁移说明](https://opencode.ai/docs/migrate-v1/)。
