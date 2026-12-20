# DeLive CLI

The desktop app ships a native command line executable. Leave DeLive SQ running in the background while querying meetings or submitting audio files for transcription. The CLI needs no separate runtime.

| Platform | Executable |
| --- | --- |
| macOS | `/Applications/DeLive SQ.app/Contents/Resources/bin/delive` |
| Windows | `resources\bin\delive.exe` inside the installation directory |
| Linux | `resources/bin/delive` inside the installation directory. For AppImage, copy the executable from the mounted or extracted image |

Run the executable by path or add it to PATH. On macOS you can link it to a directory in your PATH:

```sh
mkdir -p "$HOME/.local/bin"
ln -s "/Applications/DeLive SQ.app/Contents/Resources/bin/delive" \
  "$HOME/.local/bin/delive"
```

Run DeLive SQ and the CLI under the same OS account. The bundled CLI works with Open API switched off and needs no token configuration. For a custom desktop profile, set `DELIVE_USER_DATA_DIR` to its absolute directory. macOS and Linux use a Unix socket in a user-only directory; Windows uses a separate loopback listener with an automatically generated per-launch credential stored in a file readable only by the current user. All write operations (updating metadata/summaries/mind maps/images/tags/topics and submitting/retrying transcriptions) are restricted to this private channel and are never exposed on the external HTTP/WebSocket Open API.

## Querying and Exporting Meetings

```sh
delive health
delive meetings list --limit 10 --offset 0
delive meetings search "project" --json
delive meetings versions MEETING_ID
delive meetings transcript MEETING_ID
delive meetings export MEETING_ID --format md --purpose proofreading
delive meetings export MEETING_ID --format srt --output meeting.srt
```

Export uses the Review tab’s adopted version, speaker names and timestamps. The default is a Markdown reading copy. Proofreading includes the version ID and per-segment review markers. Pending sections require explicit `--allow-pending`. Subtitle formats require valid segment timestamps. Export writes to stdout or creates a new file with `--output`.

Use `meetings show|transcript|summary|images` for details, raw and corrected transcripts, saved summaries/mind maps (including `currentInputFingerprint`), and the image manifest. Use `topics`, `tags` and `status` for categories, labels and recording status.

## Writing Back Metadata, Summaries, Mind Maps, and Images

External agents can analyze a meeting transcript and write back titles, tags, topics, structured summaries, Markmap mind maps, and image assets directly into DeLive SQ. All writes persist durably via serialized transactions and automatically stamp `inputFingerprint` so desktop Review shows results as up-to-date.

### One-Shot Atomic Apply

```sh
cat <<'EOF' | delive meetings apply MEETING_ID --stdin
{
  "title": "Architecture Review 2026-12-20",
  "topic": "Engineering",
  "tags": ["CLI", "Architecture"],
  "postProcess": {
    "summary": "## Decisions\n\n```mermaid\nflowchart LR\n  Agent --> CLI --> DeLive\n```",
    "actionItems": ["Implement CLI write endpoints", "Verify Mermaid rendering"],
    "keywords": ["CLI", "Markmap", "Mermaid"],
    "chapters": [
      { "title": "Scope Alignment", "summary": "Auto-create missing tags by default", "startMs": 12000, "endMs": 68000 }
    ],
    "model": "agent"
  },
  "mindMap": {
    "title": "CLI Design Map",
    "markdown": "# CLI Design\n## Metadata\n### Title & Tags\n## Summary & Diagrams\n### AI Summary\n### Mind Map\n### Mermaid"
  }
}
EOF
```

- All fields are strictly validated before mutating tags or session data (zero partial writes on failure). Allowed top-level fields are `title`, `topic`, `tags`, `addTags`, `removeTags`, `createMissingTags`, `postProcess`, `mindMap`, `mergeSummary`, `force`, and `ifMatchFingerprint` (use `delive meetings images add|update|remove` for image assets); unknown keys are rejected with `INVALID_ARGUMENT`.
- Supports `--file JSON`, `--stdin`, `--no-create-tags` (strict mode: unknown tags in replace, add, or remove return `TAG_NOT_FOUND`), `--merge-summary`, `--force` (override unsaved mind map draft), and `--if-match-fingerprint <SHA256>`.

### Granular Write & Export Commands

```sh
# Update title, topic, and tags (missing tag names auto-create by default; pass --no-create-tags to fail instead)
delive meetings update MEETING_ID --title "Weekly Sync" --topic "Engineering" --tags "Product,Sync"
delive meetings update MEETING_ID --add-tag "Follow-up" --remove-tag "Temp"
delive meetings update MEETING_ID --clear-topic --clear-tags

# Create tags and topics directly (idempotent by case-insensitive name)
delive tags create "Architecture" --color purple
delive topics create "Engineering" --emoji "🛠️" --description "Weekly engineering sync"

# Write or clear AI summary (fenced ```mermaid diagrams render natively in the desktop summary tab)
delive meetings summary set MEETING_ID --file summary.json [--merge] [--if-match-fingerprint SHA256]
delive meetings summary set MEETING_ID --summary-file summary.md --keyword "CLI" --action-item "Add tests"
delive meetings summary clear MEETING_ID

# Mind map: write, inspect, export (md/svg/png), and clear
delive meetings mindmap set MEETING_ID --file map.md --title "Meeting Map" [--force]
delive meetings mindmap show MEETING_ID [--raw]
delive meetings mindmap export MEETING_ID --format png --output ./mindmap.png
delive meetings mindmap export MEETING_ID --format svg --output ./mindmap.svg
delive meetings mindmap clear MEETING_ID [--force]

# Session image assets: import PNG/JPEG/WebP, update timestamp/caption, remove
delive meetings images add MEETING_ID ./architecture.png --at-ms 125000 --caption "System diagram"
delive meetings images update MEETING_ID IMAGE_ID --at-ms 130000 --caption "Updated caption"
delive meetings images remove MEETING_ID IMAGE_ID
```

## Uploading and Transcribing Existing Audio

### Prerequisites

Configure both settings in DeLive SQ (shared across Home, File page, and CLI):

1. **Settings → Provider → Volcengine**: API Key, or APP ID + Access Token.
2. **Settings → Volc File Storage**: private S3-compatible temporary object storage (endpoint, region, bucket, prefix, and credentials).

### Submit, Track, and Recover

```sh
# Submit a local audio file (relative paths resolve from your cwd; spaces & Unicode supported)
delive transcribe submit "meeting recording.m4a"
delive transcribe submit "./meeting.m4a" --title "Weekly Sync" --idempotency-key "sync-20261220"

# Check real stage, progress, failure reason, or result reference
delive transcribe status TASK_ID

# List tasks submitted from Home, File page, or CLI
delive transcribe list --limit 10

# Retry a retryable failure (reuses the same task ID and meeting without duplicates)
delive transcribe retry TASK_ID

# Read or export the completed transcript using the returned sessionId
delive meetings transcript SESSION_ID
delive meetings export SESSION_ID --format md --purpose reading
```

**Upload & billing notes**:

- Only explicit submission (`delive transcribe submit` or confirming in the desktop app) saves a local recording copy and uploads a temporary 16 kHz mono WAV copy to your private object storage for Volcengine Standard File ASR 2.0 (which may incur cloud storage and ASR charges).
- The source file is never modified or deleted; moving it afterwards does not affect playback in Review. Temporary cloud objects are cleaned up on completion or confirmed failure.
- Checking status (`status`), listing tasks (`list`), or launching the app never triggers new uploads or billed submissions.
- `submit` always attaches an idempotency key (either `--idempotency-key` or an auto-generated key). If a submit request times out or drops after sending, the CLI exits `5` (`SUBMISSION_UNKNOWN`) and prints the key so you can verify via `delive transcribe list` or re-check with the same `--idempotency-key` instead of creating a duplicate submission. Reusing the same key for a different audio file is rejected. When a submission is in `submission-unknown`, `status` and `retry` perform a read-only query first and never blindly resubmit.

### Stages and Exit Codes

`stage` reports the true lifecycle phase: `preparing`, `uploading`, `submitting`, `submission-unknown`, `queued`, `processing`, `saving`, `completed`, `failed`, or `cancelled`. Wait until `stage` is `"completed"` and `saved` is `true` before calling `delive meetings transcript <sessionId>`.

`delive transcribe status <TASK_ID>` exits `0` when the status query itself succeeds; inspect JSON fields `stage`, `errorCode`, `remediation`, and `retryable` for task failure state. Command/precondition/communication/conflict errors write a stable error code and hint to stderr with a nonzero exit code:

| Exit Code | Meaning | Typical Error Codes |
| --- | --- | --- |
| `0` | Command succeeded (for `status`, inspect JSON `stage`) | — |
| `1` | Upload, provider rejection, save, or internal error | `UPLOAD_FAILED`, `SERVICE_REJECTED`, `SAVE_PENDING` |
| `2` | Invalid arguments, invalid mind map Markdown, or invalid/unreadable/unsupported/oversized file | `INVALID_ARGUMENT`, `INVALID_MINDMAP`, `INVALID_FILE`, `FILE_UNREADABLE`, `UNSUPPORTED_FORMAT`, `FILE_TOO_LARGE`, `DURATION_EXCEEDED` |
| `3` | DeLive SQ is not running or meeting library is unavailable (including backup restore) | `APP_NOT_RUNNING`, `LIBRARY_UNAVAILABLE` |
| `4` | Missing Volcengine credentials or private temporary storage configuration | `MISSING_VOLC_CREDENTIALS`, `MISSING_STORAGE_CONFIG` |
| `5` | Resource not found, conflict, stale input fingerprint, unsaved draft conflict, or unknown write outcome | `SESSION_NOT_FOUND`, `TAG_NOT_FOUND`, `TOPIC_NOT_FOUND`, `IMAGE_NOT_FOUND`, `MINDMAP_NOT_FOUND`, `STALE_INPUT`, `DRAFT_CONFLICT`, `WRITE_RESULT_UNKNOWN`, `TASK_NOT_FOUND`, `TASK_IN_PROGRESS`, `TASK_ALREADY_COMPLETED`, `SUBMISSION_UNKNOWN`, `TASK_NOT_RETRYABLE` |
