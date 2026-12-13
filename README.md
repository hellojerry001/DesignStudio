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
