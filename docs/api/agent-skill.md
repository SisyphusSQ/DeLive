# Agent Skill

DeLive provides an Agent Skill definition at `skills/delive-transcript-analyzer/SKILL.md` that gives AI agents structured guidance on how to use DeLive's capabilities.

## What is an Agent Skill?

An Agent Skill is a `SKILL.md` file that describes a tool's capabilities, setup requirements, available actions, and recommended workflow patterns. AI agents (Claude Code, Cursor, etc.) can read this file to understand how to interact with DeLive.

## Workflow Patterns

The skill defines six recommended workflow patterns:

### Pattern 1: Meeting Summary → Email Draft

1. `delive meetings search "weekly standup"`
2. `delive meetings show ID`
3. Use the transcript and AI summary to draft a follow-up email

### Pattern 2: Lecture Notes → Study Guide

1. `delive meetings search "machine learning lecture"`
2. `delive meetings export ID --purpose proofreading`
3. Extract key concepts, create flashcards, or generate a study guide

### Pattern 3: Code Discussion → Implementation

1. `delive meetings search "refactor database layer"`
2. `delive meetings show ID`
3. Extract technical decisions and action items
4. Generate implementation code

### Pattern 4: Multi-Session Analysis

1. `delive meetings search "project alpha"`
2. Retrieve summaries for each match
3. Synthesize a cross-session report

### Pattern 5: Upload and Transcribe an Existing Recording

When the user already has a phone recording or merged M4A file (requires Volcengine credentials and private temporary storage configured in DeLive SQ; submitting may incur billing):

1. `delive transcribe submit "meeting recording.m4a" --idempotency-key "meeting-001"`
2. `delive transcribe status TASK_ID` (wait until `stage` is `completed` and `saved` is `true`; use `delive transcribe retry TASK_ID` for retryable failures)
3. `delive meetings transcript SESSION_ID` or `delive meetings export SESSION_ID --format md --purpose proofreading`

### Pattern 6: Real-Time Monitoring

Connect to the WebSocket for live transcript access:

```python
import asyncio, websockets, json

async def monitor():
    async with websockets.connect("ws://localhost:23456/ws/live") as ws:
        async for message in ws:
            data = json.loads(message)
            if data["type"] == "transcript":
                print(data["stableText"])

asyncio.run(monitor())
```

## Location

```
skills/delive-transcript-analyzer/SKILL.md
```

The file uses YAML frontmatter with `name` and `description` fields, followed by Markdown-formatted instructions, tool references, and examples.
