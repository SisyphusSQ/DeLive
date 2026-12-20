---
name: delive-transcript-analyzer
description: Search local DeLive meetings, submit existing audio files for Volcengine file transcription, read adopted transcripts, and write back Agent-generated titles, tags, topics, AI summaries, mind maps, and image assets with the bundled delive CLI.
---

# DeLive Transcript Analyzer

Keep DeLive SQ running under the same OS account as the CLI. The private CLI connection works with Open API off and requires no token setup. Write operations only work over this private local channel and are never exposed on the public Open API. On macOS the bundled CLI is at `/Applications/DeLive SQ.app/Contents/Resources/bin/delive`. Use the full path if the command is outside PATH.

## Reading Existing Meetings

1. Run `delive meetings search "meeting title"`. Use the returned ID and date to distinguish meetings.
2. Run `delive meetings versions ID` to identify the adopted version. For minutes use `delive meetings export ID --format md --purpose proofreading`, which preserves speaker labels, timestamps and revision provenance. Inspect any pending sections before explicitly including them with `--allow-pending`.
3. Run `delive meetings images ID` for the associated image manifest or `delive meetings summary ID` for the existing summary, mind map, and `currentInputFingerprint`.
4. Attribute decisions and action items to the meeting and cite the transcript timestamps when needed.

## Writing Back Metadata, Summaries, Mind Maps, and Images

### One-Shot Atomic Apply (Recommended for Agent Workflows)

After analyzing a meeting, write title, topic, tags, structured AI summary, and Markmap mind map in one atomic transaction:

```sh
cat <<'EOF' | delive meetings apply SESSION_ID --stdin
{
  "title": "Architecture Review 2026-12-20",
  "topic": "Engineering",
  "tags": ["CLI", "Architecture"],
  "postProcess": {
    "summary": "## Key Decisions\n\n```mermaid\nflowchart LR\n  CLI --> IPC --> Store\n```",
    "actionItems": ["Finalize CLI contract", "Add visual regression test"],
    "keywords": ["CLI", "Markmap", "Mermaid"],
    "chapters": [{ "title": "Design Review", "summary": "Aligned on private channel", "startMs": 12000 }],
    "model": "agent"
  },
  "mindMap": {
    "title": "Architecture Map",
    "markdown": "# Architecture Review\n## CLI Write\n### Metadata & Tags\n### Summary\n## Diagrams\n### Mind Map\n### Mermaid"
  }
}
EOF
```

- Missing tags are **auto-created by default** (pass `--no-create-tags` to reject unknown tag names).
- DeLive automatically computes and stamps `inputFingerprint` so the desktop Review page shows the summary and mind map as up-to-date without stale warnings. Pass `--if-match-fingerprint <SHA256>` from `delive meetings summary <ID>` for optimistic concurrency control.
- The desktop summary renderer natively renders fenced ` ```mermaid ` diagrams inside `summary`.

### Granular Commands

- **Metadata**: `delive meetings update ID [--title TITLE] [--topic TOPIC | --clear-topic] [--tags A,B | --clear-tags | --add-tag A --remove-tag B] [--no-create-tags]`
- **Tags & Topics**: `delive tags create NAME [--color blue|green|purple|orange|pink|cyan|yellow|red]`, `delive topics create NAME [--emoji "📌"] [--description "..."]`
- **AI Summary**: `delive meetings summary set ID --file summary.json | --stdin [--merge]` (or `--summary` / `--summary-file` / `--action-item` / `--keyword`), `delive meetings summary clear ID`
- **Mind Map**:
  - `delive meetings mindmap set ID --file map.md | --stdin | --markdown "..." [--title TITLE] [--force]`
  - `delive meetings mindmap show ID [--raw]`
  - `delive meetings mindmap clear ID [--force]`
  - `delive meetings mindmap export ID --format md|svg|png --output map.png`
- **Session Image Assets**:
  - `delive meetings images add ID ./diagram.png [--at-ms 125000] [--caption "System diagram"]`
  - `delive meetings images update ID IMAGE_ID [--at-ms 125000] [--caption "Updated caption"]`
  - `delive meetings images remove ID IMAGE_ID`

## Transcribing an Existing Local Recording

Submitting audio uploads a temporary 16 kHz mono WAV copy to the user's configured private S3-compatible storage and submits it to Volcengine Standard File ASR 2.0 (may incur billing; only run when the user explicitly requests transcription):

1. Run `delive transcribe submit "/path/to/recording.m4a" [--title "Title"] [--idempotency-key KEY]`. Relative paths resolve against the current working directory; spaces and Chinese names are supported. The command returns JSON containing `taskId`, `sessionId`, and `stage`.
2. Track progress with `delive transcribe status TASK_ID` (or list all tasks including UI submissions via `delive transcribe list`). Accepted tasks report `preparing` / `uploading` / `queued` / `processing` / `saving` and are only ready for transcript reads once `stage` is `"completed"` and `saved` is `true`.
3. On a retryable failure (`retryable: true`) or unconfirmed submission (`submission-unknown`), run `delive transcribe retry TASK_ID` (never submit a second time for the same audio). `retry` queries unknown submissions first and reuses the same `taskId` and `sessionId`.
4. Once completed, fetch the transcript with `delive meetings transcript SESSION_ID` or export with `delive meetings export SESSION_ID --format md --purpose proofreading`, then write back the summary/title/tags/mind map via `delive meetings apply SESSION_ID --stdin`.

Use `delive health` for connectivity, `delive status` for recording state, and `delive --help` / `delive transcribe --help` for full syntax and exit codes (2=invalid input/file/mindmap, 3=app not running/unavailable, 4=missing credentials/storage config, 5=not found/conflict/stale input/draft conflict, 1=other error).
