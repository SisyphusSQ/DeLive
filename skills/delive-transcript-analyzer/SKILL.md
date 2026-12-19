---
name: delive-transcript-analyzer
description: Search local DeLive meetings, submit existing audio files for Volcengine file transcription, and use adopted transcripts to prepare notes, summaries and follow-ups with the bundled delive CLI.
---

# DeLive Transcript Analyzer

Keep DeLive SQ running under the same OS account as the CLI. The private CLI connection works with Open API off and requires no token setup. On macOS the bundled CLI is at `/Applications/DeLive SQ.app/Contents/Resources/bin/delive`. Use the full path if the command is outside PATH.

## Reading Existing Meetings

1. Run `delive meetings search "meeting title"`. Use the returned ID and date to distinguish meetings.
2. Run `delive meetings versions ID` to identify the adopted version. For minutes use `delive meetings export ID --format md --purpose proofreading`, which preserves speaker labels, timestamps and revision provenance. Inspect any pending sections before explicitly including them with `--allow-pending`.
3. Run `delive meetings images ID` for the associated image manifest or `delive meetings summary ID` for the existing summary.
4. Attribute decisions and action items to the meeting and cite the transcript timestamps when needed.

## Transcribing an Existing Local Recording

Submitting audio uploads a temporary 16 kHz mono WAV copy to the user's configured private S3-compatible storage and submits it to Volcengine Standard File ASR 2.0 (may incur billing; only run when the user explicitly requests transcription):

1. Run `delive transcribe submit "/path/to/recording.m4a" [--title "Title"] [--idempotency-key KEY]`. Relative paths resolve against the current working directory; spaces and Chinese names are supported. The command returns JSON containing `taskId`, `sessionId`, and `stage`.
2. Track progress with `delive transcribe status TASK_ID` (or list all tasks including UI submissions via `delive transcribe list`). Accepted tasks report `preparing` / `uploading` / `queued` / `processing` / `saving` and are only ready for transcript reads once `stage` is `"completed"` and `saved` is `true`.
3. On a retryable failure (`retryable: true`) or unconfirmed submission (`submission-unknown`), run `delive transcribe retry TASK_ID` (never submit a second time for the same audio). `retry` queries unknown submissions first and reuses the same `taskId` and `sessionId`.
4. Once completed, fetch the transcript with `delive meetings transcript SESSION_ID` or export with `delive meetings export SESSION_ID --format md --purpose proofreading`.

Use `delive health` for connectivity, `delive status` for recording state, and `delive transcribe --help` for upload/billing details and exit codes (2=invalid input/file, 3=app not running/unavailable, 4=missing credentials/storage config, 5=task conflict/not retryable, 1=other error).
