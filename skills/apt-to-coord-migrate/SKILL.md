---
name: apt-to-coord-migrate
description: >-
  跨电脑将 APT（Antigravity Project Threads）管理的单个项目资产（.agents/ 记忆、任务档案、提示词/技能）与本地 APT 状态（apt.db / registry.json 中的任务、线程摘要、决策）零依赖导出打包，并安全导入目标电脑的 Coord SQLite 测试库或正式库（自动备份、--dry-run 预演、tsk-078 归档分层、__global__ 游标推进与防撞号校验）。
  Use when the user asks to migrate, export, copy, or import an APT project across machines into Coord for testing or onboarding.
---

# APT 跨电脑迁移至 Coord（`apt-to-coord-migrate`）

本 Skill 提供一套**零外部依赖**（仅需 Node.js `>= 22.5` 内置 `node:sqlite`）的跨电脑迁移 SOP 与双向脚本，可将源电脑上由 **APT** 管理的某个项目无损导出为便携迁移包，并在目标电脑上安全导入到 **Coord** 进行测试或日常使用。

> [!CAUTION]
> **核心安全护栏（必须遵守）**
> 1. **源电脑严格只读**：导出脚本以 `{ readOnly: true }` 打开源机 `apt.db`，绝不修改源项目文件与 APT 状态库。
> 2. **隔离测试优先**：在目标电脑验证时，**优先使用独立测试库**（例如 `--db "$env:TEMP\coord-migrate-test.db"`）与独立端口启动 Coord，**切勿直接覆盖或停杀正在使用的 `:47910` / `:47900` 常驻进程与真实 `~/.coord/coord.db`**。
> 3. **导入前强制自动备份**：目标 `coord.db` 已存在时，导入脚本默认先通过 SQLite `VACUUM INTO`（含 WAL 帧一致性快照，失败时回退全文件拷贝）生成 `*.bak-<timestamp>` 备份；首次操作务必先跑 `--dry-run`。
> 4. **敏感信息防护**：导出自动跳过 `.env`、`.env.*`、`*.pem`、`*.key`、`*.p12`、`*.pfx`、`id_rsa*`、`id_ed25519*` 等凭据文件；若迁移包需经网盘/聊天工具传输，请务必启用 `--redact` 脱敏本机路径与疑似 Token。
> 5. **历史线程防误唤醒**：导入 Coord 的历史 APT 线程统一落为历史只读终态（`archived` 或 `completed`），`activeSessionId = null`、`externalSessionId = null`、`resumeState = 'none'`、`worktree.enabled = false`，绝不误触发活跃进程或跨机 Worktree 清理。

---

## 脚本位置

- **源电脑导出脚本**：[export-apt-project.mjs](./scripts/export-apt-project.mjs)
  - 全局路径（Windows）：`$env:USERPROFILE\.gemini\config\skills\apt-to-coord-migrate\scripts\export-apt-project.mjs`
  - 全局路径（macOS / Linux）：`~/.gemini/config/skills/apt-to-coord-migrate/scripts/export-apt-project.mjs`
- **目标电脑导入脚本**：[import-to-coord.mjs](./scripts/import-to-coord.mjs)
  - 全局路径（Windows）：`$env:USERPROFILE\.gemini\config\skills\apt-to-coord-migrate\scripts\import-to-coord.mjs`
  - 全局路径（macOS / Linux）：`~/.gemini/config/skills/apt-to-coord-migrate/scripts/import-to-coord.mjs`

---

## 跨电脑迁移标准流程（4 步 SOP）

### 步骤 1：在源电脑导出 APT 项目迁移包

#### 1.1（可选）列出本机 APT 已登记的项目

不确定项目路径或 `scope_key` 时，可先只读列出本机 APT 全部项目及任务/线程/决策计数：

```powershell
# Windows PowerShell 5.1
$exportScript = "$env:USERPROFILE\.gemini\config\skills\apt-to-coord-migrate\scripts\export-apt-project.mjs"
node $exportScript --list-projects
```

```bash
# macOS / Linux
node ~/.gemini/config/skills/apt-to-coord-migrate/scripts/export-apt-project.mjs --list-projects
```

#### 1.2 导出目标项目迁移包

```powershell
# Windows PowerShell 5.1（导出活跃 + 已归档记录，并脱敏本机路径与疑似密钥）
$exportScript = "$env:USERPROFILE\.gemini\config\skills\apt-to-coord-migrate\scripts\export-apt-project.mjs"
node $exportScript `
  --project-path "C:\Users\you\IdeaProjects\MyProject" `
  --out "C:\Users\you\Desktop\myproject-apt-bundle" `
  --include-archived `
  --redact
```

```bash
# macOS / Linux
node ~/.gemini/config/skills/apt-to-coord-migrate/scripts/export-apt-project.mjs \
  --project-path "/Users/you/Projects/MyProject" \
  --out "/tmp/myproject-apt-bundle" \
  --include-archived \
  --redact
```

**常用导出参数**：

| 参数 | 必填 | 说明 |
| :--- | :--- | :--- |
| `--project-path <路径>` | 是* | 源电脑项目根目录（也可改用 `--scope-key <key>` 导出 APT 虚拟项目 `project:<uuid>`） |
| `--out <目录>` | 是 | 输出迁移包目录（自动创建） |
| `--apt-state <目录>` | 否 | 自定义 APT 状态目录（默认自动探测 `ANTIGRAVITY_APP_DATA_DIR/apt`、`ANTIGRAVITY_GEMINI_DIR/antigravity/apt` 或 `~/.gemini/antigravity/apt`；兼容 `apt.db` 与旧版 `registry.json`） |
| `--include-archived` | 否 | 包含已归档任务、已归档线程与已忽略决策（默认仅导出活跃/已完成记录，并在日志提示跳过数量） |
| `--redact` | 否 | 将源机用户目录、源项目绝对路径、Worktree 绝对路径替换为占位符，并脱敏常见 API Key / Bearer Token / JWT / 私钥片段 |
| `--list-projects` | 否 | 只读列出 APT 状态中全部项目与数量统计后退出 |

**导出产物结构**：

```text
<out>/
├── manifest.json     # Schema 版本、来源元数据、记录计数与全量 SHA-256 校验清单
├── apt-state.json    # 该项目的 coordinator/tasks/threads/taskThreadLinks/decisions/sequences
└── agents/           # 镜像自 <project>/.agents/（rules/memory/tasks/prompts/skills 等，已剔除敏感文件）
```

---

### 步骤 2：将代码仓库与迁移包拷贝至目标电脑

1. **同步项目代码仓库**：在目标电脑上通过 `git clone` 或拷贝准备好目标项目目录（例如 `D:\Work\MyProject`）。
2. **拷贝迁移包**：将步骤 1 生成的 `<out>/` 文件夹（可打包为 `.zip` / `.tar.gz`）拷贝到目标电脑（例如 `D:\Temp\myproject-apt-bundle`）。
   - 若迁移包内不含敏感信息，或已使用 `--redact`，可安全通过 U 盘、局域网或内网传输；**切勿将迁移包提交进 Git 仓库**。

---

### 步骤 3：在目标电脑预演（`--dry-run`）并导入 Coord

#### 3.1 强烈推荐：先执行 `--dry-run` 预演

预演阶段会完整校验 `manifest.json` 的 SHA-256 完整性、检测目标 `coord.db` 中是否存在重复项目或全局 ID（`tsk-NNN`/`thr-NNN`/`dec-NNN`）冲突、预览 `tsk-078` 归档目录布局，**零写盘、零改库**：

```powershell
# Windows PowerShell 5.1（先指向独立测试库做预演）
$importScript = "$env:USERPROFILE\.gemini\config\skills\apt-to-coord-migrate\scripts\import-to-coord.mjs"
node $importScript `
  --bundle "D:\Temp\myproject-apt-bundle" `
  --target-project-path "D:\Work\MyProject" `
  --db "$env:TEMP\coord-migrate-test.db" `
  --project-name "MyProject (Migrated Test)" `
  --dry-run
```

#### 3.2 执行正式导入（先导测试库，验收通过后再考虑导入正式库）

```powershell
# Windows PowerShell 5.1（导入独立测试库）
$importScript = "$env:USERPROFILE\.gemini\config\skills\apt-to-coord-migrate\scripts\import-to-coord.mjs"
node $importScript `
  --bundle "D:\Temp\myproject-apt-bundle" `
  --target-project-path "D:\Work\MyProject" `
  --db "$env:TEMP\coord-migrate-test.db" `
  --project-name "MyProject (Migrated Test)"
```

```bash
# macOS / Linux（如需导入默认 ~/.coord/coord.db，省略 --db；导入前会自动生成 coord.db.bak-<timestamp>）
node ~/.gemini/config/skills/apt-to-coord-migrate/scripts/import-to-coord.mjs \
  --bundle "/tmp/myproject-apt-bundle" \
  --target-project-path "/Users/you/Work/MyProject" \
  --remap-ids
```

**常用导入参数**：

| 参数 | 必填 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `--bundle <目录>` | 是 | — | 步骤 1 导出的迁移包目录 |
| `--target-project-path <路径>` | 是 | — | 目标电脑项目根目录（必须已存在且为目录） |
| `--db <路径>` | 否 | `~/.coord/coord.db` | 目标 Coord SQLite 库路径（**测试时强烈建议指定独立临时 `.db`**） |
| `--project-name <名称>` | 否 | 源项目名或目录名 | 自定义 Coord 中显示的项目名 |
| `--project-id <ID>` | 否 | `prj-<slug>-<hash>` | 自定义 Coord 项目 ID |
| `--provider <引擎>` | 否 | `claude` | 默认总控主引擎（如 `claude`/`codex`/`antigravity`/`deepseek`） |
| `--dry-run` | 否 | `false` | 只校验、规划与输出报告，不修改数据库与磁盘 `.agents/` |
| `--overwrite-agents` | 否 | `false` | 覆盖目标项目 `.agents/` 中已存在的同名文件（默认仅补写缺失文件并跳过已有文件） |
| `--archive-layout <模式>` | 否 | `tsk078` | `tsk078`：活跃/已完成任务主档案留 `.agents/tasks/tsk-NNN.md`，已归档任务迁入 `.agents/tasks/archive/YYYY-MM/tsk-NNN.md` 并对齐 `dossierPath`；`preserve`：保留迁移包内原路径 |
| `--remap-ids` | 否 | `false` | 当目标 `coord.db` 已有其他项目占用相同 `tsk-NNN`/`thr-NNN`/`dec-NNN` 时，按 `sequences.__global__` 自动重排并同步改写交叉引用与磁盘 `tsk-NNN.md` 文件名（默认 Fail-Closed 报错中止，防污染已有项目） |
| `--on-duplicate-project <策略>` | 否 | `abort` | 目标库已存在同路径或同 ID 项目时：`abort`（幂等安全中止）或 `replace`（仅替换该项目及其子记录） |
| `--archive-all-threads` | 否 | `false` | 将导入的全部历史线程统一标为 `archived`（默认保留已归档→`archived`、原非归档→`completed`） |
| `--no-backup` | 否 | `false` | 跳过导入前自动备份（不推荐） |

---

### 步骤 4：启动 Coord 验收测试库（隔离端口，零影响现有实例）

使用导入完成的独立测试库启动一个隔离端口的 Coord Daemon（例如 `127.0.0.1:47955`，绝不触碰 `:47910` / `:47900` 与真实 `~/.coord/coord.db`）：

```powershell
# 在 Coord 仓库目录下启动隔离测试实例（PowerShell 5.1）
$env:COORD_DB_PATH = "$env:TEMP\coord-migrate-test.db"
$env:COORD_PORT = "47955"
$env:COORD_TOKEN_FILE = "none"
$env:COORD_NO_AUTO_PROJECT = "1"
node apps/daemon/dist/cli.js --db-path "$env:TEMP\coord-migrate-test.db" --port 47955 --no-token-file --no-auto-project
```

**验收清单**：
1. 打开对应 Web UI（或在浏览器访问输出 URL + Token），在左侧项目树中能看到迁移的项目与默认总控（`status = idle`）；
2. 任务列表与档案详情完整展示 `background`、`solution`、`task_todos` 勾选态、`timeline`、`labels`、`issueRef`，且活跃/归档档案路径均能正常打开预览；
3. 历史线程均为只读/完成/归档态，无误启动进程、无孤儿告警；
4. 决策面板中待拍板决策与历史决策均可正常查看；
5. 在测试项目中**试着新建 1 条任务 / 1 条决策**，确认编号自动从 `sequences.__global__` 之后递增，绝不撞号；
6. `.agents/rules/project-memory.md` 与 `.agents/memory/*.md` 在记忆面板中正常识别。

---

## 核心字段映射要点（APT → Coord）

| 实体 | APT 源字段 | Coord 目标字段 / 约束 |
| :--- | :--- | :--- |
| **Project** | `coordinators.workspace_path` / `project_name` / `default_branch` | `projects` 表：`rootPath` 重映射为目标机绝对路径，`normalized_root_path` 按平台归一化，`kind = 'repo'`，`activeCoordinatorId` 指向新建默认总控 |
| **Coordinator** | APT 会话绑定 | 新建目标机干净总控：`status = 'idle'`、`externalSessionId = null`、`tokenGeneration = 1`（不继承源机外部会话 ID） |
| **Task** | `tasks` (`local_id`, `status`, `issue_ref`, `summary`, `extra_json.labels`) + `.agents/tasks/tsk-NNN.md` | `tasks` 表 + `task_todos` 表：`status` 将 APT `blocked` 归一为 `active` 并补充 `blocked` 标签；解析磁盘 Markdown 补齐 `background`、`solution`、`todos`、`timeline`；按 `tsk-078` 写入规范 `dossierPath` |
| **Thread** | `threads` (`local_id`, `engine`, `thread_type`, `archived`, `task_prompt`, `completion_summary`, `last_summary`) | `threads` 表：历史只读终态（`archived` 或 `completed`），`mode` 归一为 `review`/`readonly`，`worktree.enabled = false`、`worktree.path = null`、`activeSessionId = null`、`externalSessionId = null`、`resumeState = 'none'` |
| **Decision** | `decisions` (`id`, `title`, `summary`, `status`, `options_json`, `resolved_*`) | `decisions` 表：`kind = 'choice'`，`sending` 归一为 `pending`，`options` 保证满足 Zod `1..9` 条约束（空选项自动补占位项），日期统一转为标准 ISO-8601 |
| **Sequences** | APT `sequences` + 磁盘 `.agents/tasks/` | 推进 `sequences` 表 `project_id = '__global__'` 的 `task`、`thread`、`decision` 三条游标至 `max(原游标, 导入最大编号, 磁盘任务档案最大编号)` |

---

## 常见问题与回滚

| 场景 | 处置方式 |
| :--- | :--- |
| **导入报 ID 冲突（`ID_CONFLICT`）** | 目标 `coord.db` 中已有其他项目占用了相同的 `tsk-NNN` / `thr-NNN` / `dec-NNN`。测试建议改用独立 `--db <test.db>`；确需并入多项目库时追加 `--remap-ids`，脚本将自动顺延编号并重写所有关联引用与磁盘档案名。 |
| **重复导入同一项目报错（`DUPLICATE_PROJECT`）** | 幂等护栏拦截了重复导入。若确认要重导覆盖该项目，显式追加 `--on-duplicate-project replace`（仅替换该项目，不影响库中其他项目）。 |
| **需要回滚已修改的目标 `coord.db`** | 先停止访问该库的 Coord 进程，删除当前 `coord.db`（及 `-wal`/`-shm`），将同目录下导入脚本自动生成的 `coord.db.bak-<timestamp>` 重命名回 `coord.db` 即可。 |
| **源电脑仍在使用旧版 APT `registry.json`** | 导出脚本会自动回退读取 `<apt-state>/registry.json`；若位置特殊，可通过 `--apt-state <目录>` 显式指定。 |
| **目标项目 `.agents/` 已有部分新文件不想被覆盖** | 保持默认不传 `--overwrite-agents`，脚本仅补写目标目录中不存在的文件，并列出跳过文件清单。 |
