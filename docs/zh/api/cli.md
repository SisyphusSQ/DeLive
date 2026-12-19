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

用同一个系统账号运行 DeLive SQ 和 CLI，即可查询资料和提交录音转写。开放 API 关闭时也能使用，无需配置令牌。使用自定义桌面配置目录时，将 `DELIVE_USER_DATA_DIR` 设为该目录的绝对路径。macOS 和 Linux 使用当前用户私有目录中的 Unix socket；Windows 使用独立的本机回环端口，每次启动自动生成凭据，仅当前用户可读取凭据文件。写操作（提交/重试转写）仅开放于该同用户私有通道，不会暴露到外部 HTTP/WebSocket 开放 API。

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

`meetings show|transcript|summary|images` 分别返回会议详情、原始及校对文本、已有摘要和图片清单。`topics`、`tags` 和 `status` 返回主题、标签和录制状态。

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
| `2` | 参数错误，或文件不存在、不可读、格式不支持、超 512 MB / 5 小时 | `INVALID_ARGUMENT`、`INVALID_FILE`、`FILE_UNREADABLE`、`UNSUPPORTED_FORMAT`、`FILE_TOO_LARGE`、`DURATION_EXCEEDED` |
| `3` | DeLive SQ 未运行或会议资料库未就绪 | `APP_NOT_RUNNING`、`LIBRARY_UNAVAILABLE` |
| `4` | 缺少火山识别凭据或私有临时对象存储配置 | `MISSING_VOLC_CREDENTIALS`、`MISSING_STORAGE_CONFIG` |
| `5` | 任务不存在、进行中/已完成冲突、提交结果未知或不可重试 | `TASK_NOT_FOUND`、`TASK_IN_PROGRESS`、`TASK_ALREADY_COMPLETED`、`SUBMISSION_UNKNOWN`、`TASK_NOT_RETRYABLE` |
