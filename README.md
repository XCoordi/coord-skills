# XCoordi / coord-skills

> Reusable agent skills catalog and templates for **Coord**, **Antigravity**, **Claude Code**, and **Codex**.

本仓库托管跨引擎可复用的 Agent Skills 目录、标准化 `SKILL.md` 脚手架模板，以及经过脱敏与自动化校验的官方实用技能。

---

## 已上架 Skills 清单

| Skill | 路径 | 适用引擎 | 说明 |
| :--- | :--- | :--- | :--- |
| **`apt-to-coord-migrate`** | [`skills/apt-to-coord-migrate`](./skills/apt-to-coord-migrate/SKILL.md) | Coord / Antigravity / Claude Code / Codex | 零依赖（Node.js `>= 22.5` 内置 `node:sqlite`）跨电脑导出 APT 项目资产与状态库，并安全导入 Coord SQLite（自动备份、`--dry-run`、`tsk-078` 归档分层、`__global__` 防撞号） |
| **`skill-starter`** *(模板)* | [`templates/skill-starter`](./templates/skill-starter/SKILL.md) | Coord / Antigravity / Claude Code / Codex | 标准 Agent Skill 脚手架模板，含 YAML frontmatter、触发条件、安全护栏与分步 SOP |

完整机器可读索引见 [`catalog.json`](./catalog.json)。

---

## 目录结构

```text
coord-skills/
├── catalog.json                                # 标准化 Skill 索引清单
├── skills/
│   └── apt-to-coord-migrate/                   # 首批正式 Skill：APT 跨电脑迁移至 Coord
│       ├── SKILL.md
│       └── scripts/
│           ├── export-apt-project.mjs
│           └── import-to-coord.mjs
├── templates/
│   └── skill-starter/
│       └── SKILL.md                            # 标准 Skill 编写模板
├── scripts/
│   └── validate.mjs                            # 零依赖本地 / CI 校验脚本
└── .github/workflows/validate.yml              # GitHub Actions 自动化门禁
```

---

## 多端安装与引用方式

### 1. Coord 项目级挂载（推荐）

将所需 Skill 文件夹拷贝到目标项目的 `.agents/skills/<skill-name>/` 目录即可。Coord 会自动以只读方式扫描 `.agents/skills/*/SKILL.md` 并解析 YAML frontmatter（`name`、`description`、`triggers`）。

### 2. Antigravity 全局挂载

将目标 Skill 文件夹拷贝到本机全局 Skills 目录，所有会话均可自动发现：

- **Windows**：`%USERPROFILE%\.gemini\config\skills\<skill-name>\`
- **macOS / Linux**：`~/.gemini/config/skills/<skill-name>/`

### 3. Claude Code / Codex 复用

- 项目级：放置于项目根目录下的 `.agents/skills/<skill-name>/` 或 `.claude/skills/<skill-name>/`。
- 用户级：放置于 `~/.claude/skills/<skill-name>/` 或 `~/.codex/skills/<skill-name>/`。

### 快速按需拉取单个 Skill

```bash
# macOS / Linux（仅检出 apt-to-coord-migrate）
git clone --depth 1 --filter=blob:none --sparse https://github.com/XCoordi/coord-skills.git
cd coord-skills
git sparse-checkout set skills/apt-to-coord-migrate
```

```powershell
# Windows PowerShell 5.1（克隆并安装到全局 Antigravity Skills 目录）
git clone --depth 1 https://github.com/XCoordi/coord-skills.git "$env:TEMP\coord-skills"
Copy-Item -Recurse -Force "$env:TEMP\coord-skills\skills\apt-to-coord-migrate" "$env:USERPROFILE\.gemini\config\skills\apt-to-coord-migrate"
```

---

## Skill 目录与编写规范

1. **目录约定**：每个正式 Skill 位于 `skills/<skill-slug>/`，根目录必须包含 `SKILL.md`；配套工具脚本放入 `scripts/`，参考资料放入 `references/`。
2. **YAML Frontmatter 必填字段**：
   - `name`：小写短横线 slug（`^[a-z0-9][a-z0-9-]{0,63}$`），**必须与目录名完全一致**。
   - `description`：清晰说明功能边界与触发条件（支持单行或 YAML `>-` 折叠块标量）。
   - `triggers`（可选）：高频关键词列表，便于 Coord 与多引擎索引匹配。
3. **零外部依赖优先**：配套脚本优先使用 Node.js / Python 内置标准库，避免强制安装庞大依赖树。
4. **公开仓脱敏与编码红线**：
   - 严禁包含真实本机绝对路径、个人用户名、公司内网域名/IP、明文 Token 或私有业务数据。
   - 全仓文本文件严格 **UTF-8 无 BOM + 纯 LF**（`CR = 0`）。

---

## 贡献与 PR 提交流程

1. Fork 本仓库并从 `main` 切出新分支。
2. 复制 `templates/skill-starter/` 至 `skills/<your-skill-slug>/`，编写 `SKILL.md` 及配套脚本。
3. 在 `catalog.json` 的 `skills` 数组中登记 `name`、`description`、`path`、`runtime`、`tags`。
4. 在本地运行零依赖校验脚本（要求 Node.js `>= 22.5.0`）：

```bash
node scripts/validate.mjs
```

5. 确认全部校验通过后提交 Pull Request。

---

## License

[MIT](./LICENSE)
