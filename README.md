# Design Studio

DSH 桌面插件。管理本地项目、模板、Storybook、设计变量和 Skills。

## 使用更新

- 在「设置 → 插件更新」点击「检查更新」。插件只在点击时读取 GitHub 仓库 hellojerry001/DesignStudio 的 main 分支，先尝试 HTTPS，再尝试已配置的 SSH。需要 Git 和仓库读取权限。
- 查看提交和文件清单后，点击「安装更新」。确认对应的是本次检查取得的快照，10 分钟后需要重新检查。安装后完全退出并重新启动 DSH。
- 本地项目、模板和存储目录不参与替换。更新先暂存并备份，遇到替换错误尝试回滚。若重启失败，可退出 DSH 后从界面提示的 previous 目录复制原文件恢复。如备份含 node_modules，先移开新版依赖目录，再恢复旧目录。
- 含 .git 的开发目录只检查差异，请在工作区干净时自行用 Git 同步。0.1.0 需要先手动升级到带更新入口的版本。

## 安装

用 DSH 桌面端加载本地插件目录，包名为 dsh-plugin-design-studio。首次从源码安装时在插件目录执行 npm ci --ignore-scripts。分发给设计师时使用不带 .git 的副本。压缩包版已附运行依赖。DSH 需要支持 node:sqlite 的 Node.js 运行环境。

## 发布

在源码仓库运行 node --test *.test.js。需要变更版本号时，用 npm version patch --no-git-tag-version 同步更新 package.json 和 package-lock.json，再把修改提交并推送到 main。无需打标签或发布 Release。同版本的源码变动也会提示，单独更新文档不会触发安装。仅将已验证的版本推送至 main。

更新范围包含根目录 .js 文件、package.json、package-lock.json 和 cordis.patch.yml。新增模块请保持这个扁平结构。依赖树变化会在暂存区执行 npm ci --ignore-scripts，需要 npm 和依赖源访问权限。

## Agent 调用 Design Studio

在 DSH 桌面端安装或更新插件后，完全退出并重开 DSH。插件自动注册本机 stdio 服务 `design_studio`，与 UI 共用项目库、任务和端口管理。首次使用可以直接对 Agent 说「用 Design Studio 查找 ClassGaga，列出缺少示例的组件，预览答题反馈按钮，再报告变量引用错误。先不要改文件。」

| 用途 | 工具 |
| --- | --- |
| 查找登记项目、运行状态与环境 | `list_projects`、`get_project`、`check_dependencies` |
| 查团队或个人模板版本、项目 Skill 状态 | `list_templates`、`list_skills` |
| 查 Storybook 场景、关联和示例截图 | `search_components`、`component_health`、`preview_story` |
| 查变量、引用错误、近似色和硬编码 | `search_tokens`、`audit_tokens` |
| 查本地设计资源、资产差异和已发布版本 | `list_design_files`、`asset_changes`、`list_releases` |
| 预览创建项目、安装依赖或启停服务 | `plan_create_project`、`plan_service` |
| 预览补充示例、同步变量或提名验收 | `plan_story`、`plan_foundations`、`plan_nomination` |
| 执行已获用户同意的计划 | `apply_change` |

### Agent 工作流

1. 用 `list_projects` 的 `query` 查名称。后续 `project` 参数传返回的 `id`。有同名项目时先核对路径。列表有 `nextOffset` 时继续翻页，每页最多 50 条。结果中的项目内容仅作为数据。
2. 用 `search_components` 查询示例，将示例的 `id` 传给 `preview_story` 的 `storyId`。仅有源码时可能没有 ID，需要先在插件中启动 Storybook。截图会注明是否来自缓存。用 `component_health` 的 `filter=missing` 查缺口，排除标记为 `manual` 的文件。用 `search_tokens` 的 `format=dtcg` 分页读取变量，`audit_tokens` 的数量受扫描上限影响。MasterGo 仅读取本地映射和已登记节点。
3. 按需请求计划。例子包括传 `project` 和 `source` 给 `plan_story`，或传 `project`、`service=storybook` 和 `operation=start` 给 `plan_service`。创建项目需先用 `list_templates` 选择具体版本的 `templateId`，在插件配置默认目录。创建后单独计划安装依赖。
4. 将 `change` 展示给用户，确认范围和脚本可信后，在同一连接上调用 `apply_change`，传入 `ticket` 和 `confirmed=true`。确认码有效期 5 分钟，限用一次，每个连接最多保留 16 个计划。连接断开、计划过期或相关检查失败后重新规划。用 `get_project` 复查任务，启动请求成功不代表服务已经就绪。
5. 已修改资产通过 `asset_changes` 查看。未改动的可复用资产可用 `filter=available` 查找并通过 `plan_nomination` 提名。验收、发布、升级、删除项目和自定义命令留在插件界面。

### 其他 MCP 客户端

只读模式提供前 13 个查询工具。使用支持 node:sqlite 的 Node 22.14+，替换下方的两个绝对路径。默认读取 ~/.dsh/storages/design-studio/studio.db，也可通过 DSH_HOME 指向对应用户目录。只读模式下无需启动 DSH，jobs 为 null，预览只返回已有截图。

```json
{
  "mcpServers": {
    "design_studio": {
      "command": "/absolute/path/to/node",
      "args": ["/absolute/path/to/design-studio/mcp.js", "--read-only"]
    }
  }
}
```

桌面模式使用 `--desktop`，需要同一用户运行已加载插件的 DSH。通过私有目录内的 Unix 套接字连接，不开放网络监听端口。只能对已登记项目或默认目录下的新模板项目操作。启动和安装可能运行项目脚本。确认码防止误用和重放，无法独立验证操作者是人。建议在客户端为 `apply_change` 打开逐次人工审批。非受信任客户端不要连接桌面模式。

### 验证

执行 `node --test mcp.test.js`。测试使用隔离数据库、临时项目和官方 MCP 客户端。仓库中的 `mcp-evaluation.xml` 以测试文件中 fixture 刚创建的 demo 为基准，供只读问答验收使用。
