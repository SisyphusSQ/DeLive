# DeLive CLI

桌面安装包内含独立的命令行程序。读取会议或提交转写时请保持 DeLive SQ 运行，窗口可留在后台。运行命令无需另装 Go、Node.js 或插件。

| 平台 | 程序位置 |
| --- | --- |
| macOS | `/Applications/DeLive SQ.app/Contents/Resources/bin/delive` |
| Windows | 安装目录的 `resources\bin\delive.exe` |
| Linux | 安装目录的 `resources/bin/delive`。使用 AppImage 时可从挂载或解包目录复制此独立程序 |

在 macOS 上可直接用完整路径调用，也可以在自己的 PATH 目录创建符号链接，例如：

```sh
mkdir -p "$HOME/.local/bin"
ln -s "/Applications/DeLive SQ.app/Contents/Resources/bin/delive" \
  "$HOME/.local/bin/delive"
```

用同一个系统账号运行 DeLive SQ 和 CLI，即可查询资料、回填总结/元数据/导图/图片并提交录音转写。开放 API 关闭时也能使用，无需配置令牌。使用自定义桌面配置目录时，将 `DELIVE_USER_DATA_DIR` 设为该目录的绝对路径。macOS 和 Linux 使用当前用户私有目录中的 Unix socket；Windows 使用独立的本机回环端口，每次启动自动生成凭据，仅当前用户可读取凭据文件。所有写操作（元数据/总结/导图/图片/标签/主题修改，以及提交/重试转写）仅开放于该同用户私有通道，不会暴露到外部 HTTP/WebSocket 开放 API。

## 会议查询与导出

```sh
delive meetings search "项目周会" --json
delive meetings list --limit 10 --offset 0
delive meetings versions MEETING_ID
delive meetings transcript MEETING_ID
delive meetings export MEETING_ID --format md --purpose proofreading
delive meetings export MEETING_ID --format srt --output meeting.srt
```

`meetings export` 与回顾页共用采用稿、说话人和时间码规则。默认输出 Markdown 阅读稿。校对稿包含版本 ID、逐段正文和校对标记。待确认区段需要显式传入 `--allow-pending`。缺少有效逐句时间的稿件可以导出 Markdown 和 TXT。命令将正文写到标准输出，`--output` 写入新文件，遇到同名文件报错。

`meetings show|transcript|summary|images` 分别返回会议详情、原始及校对文本、已有摘要与导图（含 `currentInputFingerprint`）以及图片清单。`topics`、`tags` 和 `status` 返回主题、标签和录制状态。

## 回填元数据、AI 总结、导图与图片素材（Agent 工作流）

适用于由外部 Agent 分析会议逐字稿后，将标题、标签、主题、结构化总结、思维导图或图片素材直接写回 DeLive SQ。所有写入均通过桌面端串行事务落盘，并自动计算最新 `inputFingerprint`（桌面端打开回顾页不会误报“结果过期”）。

### 一键原子回填（推荐）

```sh
cat <<'EOF' | delive meetings apply MEETING_ID --stdin
{
  "title": "2026-12-20 产品架构评审",
  "topic": "研发周会",
  "tags": ["CLI", "架构评审"],
  "postProcess": {
    "summary": "## 结论\n\n```mermaid\nflowchart LR\n  Agent --> CLI --> DeLive\n```",
    "actionItems": ["补齐 CLI 写接口", "完成前端渲染自审"],
    "keywords": ["CLI", "Markmap", "Mermaid"],
    "chapters": [
      { "title": "需求确认", "summary": "确认默认自动创建标签", "startMs": 12000, "endMs": 68000 }
    ],
    "model": "agent"
  },
  "mindMap": {
    "title": "CLI 方案导图",
    "markdown": "# CLI 方案\n## 元数据\n### 标题与标签\n## 总结与做图\n### AI 总结\n### 思维导图\n### Mermaid"
  }
}
EOF
```

- 校验全部通过后在单次事务中原子写入；允许的顶层字段为 `title`、`topic`、`tags`、`addTags`、`removeTags`、`createMissingTags`、`postProcess`、`mindMap`、`mergeSummary`、`force`、`ifMatchFingerprint`（图片素材导入/更新/删除请使用 `delive meetings images add|update|remove`）；遇到未识别或非法字段直接拒绝且不产生半成品或孤儿标签。
- 支持 `--file JSON`、`--stdin`、`--no-create-tags`（严格模式，对新增与移除中的未知标签均返回 `TAG_NOT_FOUND`）、`--merge-summary`、`--force`（覆盖未保存的导图草稿）和 `--if-match-fingerprint <SHA256>`（乐观锁）。

### 分命令独立调用

```sh
# 修改标题、主题、标签（不存在的标签名默认自动创建；传 --no-create-tags 严格校验）
delive meetings update MEETING_ID --title "产品周会" --topic "研发周会" --tags "产品,周会"
delive meetings update MEETING_ID --add-tag "待跟进" --remove-tag "临时"
delive meetings update MEETING_ID --clear-topic --clear-tags

# 独立创建标签与主题（同名幂等复用）
delive tags create "架构评审" --color purple
delive topics create "研发周会" --emoji "🛠️" --description "每周技术同步"

# 写入或清空 AI 总结（summary 正文支持 GFM 与 ```mermaid 图表渲染）
delive meetings summary set MEETING_ID --file summary.json [--merge] [--if-match-fingerprint SHA256]
delive meetings summary set MEETING_ID --summary-file summary.md --keyword "CLI" --action-item "补单测"
delive meetings summary clear MEETING_ID

# 思维导图：写入、查看、清空、导出为 Markdown / SVG / PNG
delive meetings mindmap set MEETING_ID --file map.md --title "会议导图" [--force]
delive meetings mindmap show MEETING_ID [--raw]
delive meetings mindmap export MEETING_ID --format png --output ./mindmap.png
delive meetings mindmap export MEETING_ID --format svg --output ./mindmap.svg
delive meetings mindmap clear MEETING_ID [--force]

# 会议图片素材：导入本地 PNG/JPEG/WebP、修改时间点/说明、删除
delive meetings images add MEETING_ID ./architecture.png --at-ms 125000 --caption "系统架构图"
delive meetings images update MEETING_ID IMAGE_ID --at-ms 130000 --caption "更新说明"
delive meetings images remove MEETING_ID IMAGE_ID
```

## 上传已有录音并发起转写

### 前置配置

在 DeLive SQ 桌面端完成以下两项配置（与桌面主页、文件页共用）：

1. 「设置 → 服务商 → 火山引擎」：配置火山 API Key，或 APP ID 与 Access Token。
2. 「设置 → 火山文件存储」：配置私有 S3 兼容临时存储（endpoint、区域、私有桶、前缀与访问凭据）。

### 提交、跟踪与恢复

```sh
# 提交本地音频（相对路径按 CLI 当前工作目录解析，支持空格和中文文件名）
delive transcribe submit "手机 会议录音.m4a"
delive transcribe submit "./会议录音.m4a" --title "产品周会" --idempotency-key "meeting-20261220"

# 查询任务阶段、进度、错误原因或结果引用（已受理不会显示为已完成）
delive transcribe status TASK_ID

# 列出最近的任务（包含主页、文件页和 CLI 提交的任务）
delive transcribe list --limit 10

# 对可重试失败重新发起（沿用原任务 ID 与原会议，避免重复会议与重复计费）
delive transcribe retry TASK_ID

# 完成后按返回的 sessionId 读取或导出逐字稿
delive meetings transcript SESSION_ID
delive meetings export SESSION_ID --format md --purpose reading
```

**上传与计费说明**：

- 仅在明确执行 `delive transcribe submit`（或桌面主页/文件页点击确认提交）时，才会将本地音频解码保存为本地原音，并上传 16 kHz 单声道 WAV 临时副本至私有对象存储以提交火山标准文件转写 2.0，可能产生云端存储与火山转写费用。
- 源文件保持只读且不被删除；导入后移动或删除源文件不影响会议回顾中的原音回放。任务结束或明确失败后自动清理云端临时对象。
- 仅查看状态（`status`）、列出任务（`list`）或启动桌面应用均不触发新上传或新提交。
- `submit` 默认自动附带一次性幂等键（也可手动传入 `--idempotency-key`）；若提交请求在发送后发生超时或连接中断，CLI 会返回退出码 `5`（`SUBMISSION_UNKNOWN`）并打印该幂等键，供先通过 `delive transcribe list` 或携带同一 `--idempotency-key` 核查，避免重复计费。同一幂等键不能复用于不同录音文件。提交结果未知（`submission-unknown`）时，`status` 与 `retry` 会先执行只读查询恢复原任务，不会盲目重投。

### 阶段与退出码

`transcribe` 返回 JSON 中的 `stage` 按真实阶段区分：`preparing`、`uploading`、`submitting`、`submission-unknown`、`queued`、`processing`、`saving`、`completed`、`failed`、`cancelled`。只有 `stage === "completed"` 且 `saved === true` 时，逐字稿已写入会议库并可通过 `delive meetings transcript <sessionId>` 读取。

`delive transcribe status <TASK_ID>` 查询命令本身成功时返回退出码 `0`（即使任务处于 `failed` 等终态，请读取返回 JSON 中的 `stage`、`errorCode`、`remediation` 与 `retryable` 字段）；当命令参数非法、前置配置缺失、应用未运行、缺少凭据无法查询或状态冲突时，错误写入标准错误（包含稳定错误码与修复提示）并返回非零退出码：

| 退出码 | 含义 | 典型错误码 |
| --- | --- | --- |
| `0` | 命令执行成功（`status` 请通过 JSON `stage` 判断任务状态） | — |
| `1` | 上传、远端服务拒绝、本地保存或其他内部错误 | `UPLOAD_FAILED`、`SERVICE_REJECTED`、`SAVE_PENDING` |
| `2` | 参数错误、导图 Markdown 无效，或文件不存在、不可读、格式不支持、超限 | `INVALID_ARGUMENT`、`INVALID_MINDMAP`、`INVALID_FILE`、`FILE_UNREADABLE`、`UNSUPPORTED_FORMAT`、`FILE_TOO_LARGE`、`DURATION_EXCEEDED` |
| `3` | DeLive SQ 未运行或会议资料库未就绪（含备份恢复中） | `APP_NOT_RUNNING`、`LIBRARY_UNAVAILABLE` |
| `4` | 缺少火山识别凭据或私有临时对象存储配置 | `MISSING_VOLC_CREDENTIALS`、`MISSING_STORAGE_CONFIG` |
| `5` | 目标不存在、任务状态冲突、输入指纹过期、导图草稿冲突或写入结果未知 | `SESSION_NOT_FOUND`、`TAG_NOT_FOUND`、`TOPIC_NOT_FOUND`、`IMAGE_NOT_FOUND`、`MINDMAP_NOT_FOUND`、`STALE_INPUT`、`DRAFT_CONFLICT`、`WRITE_RESULT_UNKNOWN`、`TASK_NOT_FOUND`、`TASK_IN_PROGRESS`、`TASK_ALREADY_COMPLETED`、`SUBMISSION_UNKNOWN`、`TASK_NOT_RETRYABLE` |
