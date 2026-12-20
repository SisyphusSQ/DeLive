// Command delive reads and transcribes meetings through a running DeLive SQ desktop app over its private local channel.
package main

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
	"unicode/utf8"
)

const usage = `delive — DeLive SQ command line

  delive health | status
  delive topics [create NAME [--emoji EMOJI] [--description TEXT]]
  delive tags [create NAME [--color COLOR]]
  delive meetings list [--limit N] [--offset N]
  delive meetings search QUERY [--limit N] [--offset N]
  delive meetings show|versions|transcript ID
  delive meetings export ID [--format md|txt|srt|vtt] [--purpose reading|proofreading]
                            [--allow-pending] [--output FILE]
  delive meetings update ID [--title TITLE] [--topic TOPIC | --clear-topic]
                            [--tags TAG1,TAG2 | --clear-tags | --add-tag TAG ... --remove-tag TAG ...]
                            [--no-create-tags]
  delive meetings summary ID
  delive meetings summary set ID [--file JSON | --stdin] [--summary TEXT | --summary-file MD]
                                 [--action-item ITEM ...] [--keyword WORD ...]
                                 [--title-suggestion TEXT] [--tag-suggestion TAG ...]
                                 [--image-id ID ...] [--source-model MODEL]
                                 [--merge] [--if-match-fingerprint SHA256]
  delive meetings summary clear ID [--if-match-fingerprint SHA256]
  delive meetings mindmap show ID [--raw]
  delive meetings mindmap set ID [--file MD | --stdin | --markdown MD] [--title TITLE]
                                 [--image-id ID ...] [--source-model MODEL]
                                 [--force] [--if-match-fingerprint SHA256]
  delive meetings mindmap clear ID [--force] [--if-match-fingerprint SHA256]
  delive meetings mindmap export ID [--format md|svg|png] [--output FILE]
  delive meetings images ID
  delive meetings images add ID FILE [--at-ms MS] [--caption TEXT]
  delive meetings images update ID IMAGE_ID [--at-ms MS] [--caption TEXT]
  delive meetings images remove ID IMAGE_ID
  delive meetings apply ID [--file JSON | --stdin] [--no-create-tags] [--merge-summary]
                           [--force] [--if-match-fingerprint SHA256]
  delive transcribe submit FILE [--title TITLE] [--idempotency-key KEY]
  delive transcribe status TASK_ID
  delive transcribe retry TASK_ID
  delive transcribe list [--limit N]

Queries and write commands print JSON (--json is optional). Export commands write
the artifact to stdout or a new file (--output). Missing tags are auto-created by
default unless --no-create-tags is passed. Write operations only work over the
same-user private CLI channel and are never exposed on the Open API port.

Transcribe commands upload a temporary audio copy to your configured private object
storage and submit it to Volcengine Standard File ASR 2.0 (may incur billing; source
file is kept and temporary objects are cleaned up). Run "delive transcribe --help"
for details and exit codes.

Start DeLive SQ under your OS account before running commands.
For a custom desktop profile, set DELIVE_USER_DATA_DIR to its absolute path.
`

const transcribeUsage = `delive transcribe — Upload existing audio and manage transcription tasks

  delive transcribe submit FILE [--title TITLE] [--idempotency-key KEY] [--json]
  delive transcribe status TASK_ID [--json]
  delive transcribe retry TASK_ID [--json]
  delive transcribe list [--limit N] [--json]

Notes:
  - "submit" validates the local audio file, saves a copy in DeLive SQ's local
    recording library (source file is never modified or deleted), uploads a
    temporary 16 kHz mono WAV copy to your configured private S3-compatible
    storage, and submits it to Volcengine Standard File ASR 2.0.
  - Submitting may incur cloud storage and Volcengine ASR billing. Viewing
    status, listing tasks, or starting the app never triggers new uploads.
  - Relative paths are resolved against the current working directory. Spaces
    and non-ASCII (e.g. Chinese) file names are supported.
  - Use the returned sessionId with "delive meetings transcript <ID>" and
    "delive meetings export <ID>" once stage is "completed".

  - "status" exits 0 when the status query itself succeeds; inspect JSON fields
    "stage", "saved", "errorCode", "remediation", and "retryable" to check
    whether the task succeeded or failed.
  - "submit" attaches an idempotency key (explicit via --idempotency-key or
    auto-generated). If a submit request times out or drops after sending,
    delive exits 5 with SUBMISSION_UNKNOWN and prints the key so you can verify
    via "delive transcribe list" or re-check with the same --idempotency-key
    instead of creating a duplicate submission.

Exit codes:
  0  Command succeeded (for "status", inspect JSON "stage" for task state)
  1  Upload, remote service, save, or internal error
  2  Invalid arguments or invalid/unreadable/unsupported/oversized audio file
  3  DeLive SQ is not running or meeting library is unavailable
  4  Missing Volcengine credentials or private temporary storage configuration
  5  Task not found, already in progress/completed, unknown submission, or not retryable
`

type cliError struct {
	code        string
	message     string
	remediation string
	exitCode    int
}

func (e *cliError) Error() string {
	var b strings.Builder
	if e.code != "" {
		b.WriteByte('[')
		b.WriteString(e.code)
		b.WriteString("] ")
	}
	b.WriteString(e.message)
	if e.remediation != "" {
		b.WriteString("\n  hint: ")
		b.WriteString(e.remediation)
	}
	return b.String()
}

func exitCodeForCode(code string, httpStatus int) int {
	switch code {
	case "INVALID_ARGUMENT", "INVALID_FILE", "FILE_UNREADABLE", "UNSUPPORTED_FORMAT", "FILE_TOO_LARGE", "DURATION_EXCEEDED", "INVALID_MINDMAP":
		return 2
	case "APP_NOT_RUNNING", "LIBRARY_UNAVAILABLE":
		return 3
	case "MISSING_VOLC_CREDENTIALS", "MISSING_STORAGE_CONFIG":
		return 4
	case "TASK_NOT_FOUND", "TASK_IN_PROGRESS", "TASK_ALREADY_COMPLETED", "TASK_NOT_RETRYABLE", "SUBMISSION_UNKNOWN",
		"SESSION_NOT_FOUND", "TAG_NOT_FOUND", "TOPIC_NOT_FOUND", "IMAGE_NOT_FOUND", "MINDMAP_NOT_FOUND",
		"STALE_INPUT", "DRAFT_CONFLICT", "CONFLICT", "WRITE_RESULT_UNKNOWN":
		return 5
	}
	switch httpStatus {
	case http.StatusBadRequest, http.StatusRequestEntityTooLarge:
		return 2
	case http.StatusServiceUnavailable:
		return 3
	case http.StatusPreconditionFailed:
		return 4
	case http.StatusNotFound, http.StatusConflict:
		return 5
	default:
		return 1
	}
}

type command struct {
	method         string
	path           string
	field          string
	output         string
	query          url.Values
	body           []byte
	timeout        time.Duration
	export         bool
	rawMindMap     bool
	help           string
	idempotencyKey string
}

func generateIdempotencyKey() string {
	var raw [12]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return fmt.Sprintf("cli-%d", time.Now().UnixNano())
	}
	return "cli-" + hex.EncodeToString(raw[:])
}

func isUnreachableDialError(err error) bool {
	if errors.Is(err, syscall.ECONNREFUSED) || errors.Is(err, os.ErrNotExist) || errors.Is(err, syscall.ENOENT) {
		return true
	}
	var opErr *net.OpError
	if errors.As(err, &opErr) && opErr.Op == "dial" {
		return true
	}
	return false
}

func resolveSubmitFilePath(fileArg string) (string, error) {
	return resolveLocalFilePath(fileArg, "audio file")
}

func resolveImageFilePath(fileArg string) (string, error) {
	return resolveLocalFilePath(fileArg, "image file")
}

func resolveLocalFilePath(fileArg, fileKind string) (string, error) {
	// Stat the exact user-provided path first so OS kernel resolves symlinks + ".." natively
	// instead of lexical filepath.Abs/Clean collapsing "symlink/.." to a different directory.
	rawStat, err := os.Stat(fileArg)
	if err != nil {
		if os.IsPermission(err) {
			return "", &cliError{code: "FILE_UNREADABLE", message: fmt.Sprintf("cannot read %s: permission denied", fileKind), exitCode: 2}
		}
		return "", &cliError{code: "INVALID_FILE", message: fmt.Sprintf("cannot access %s: %s", fileKind, fileArg), exitCode: 2}
	}
	if !rawStat.Mode().IsRegular() {
		return "", &cliError{code: "INVALID_FILE", message: fmt.Sprintf("path must point to a regular %s", fileKind), exitCode: 2}
	}

	joinExact := func(dir, base string) string {
		if strings.HasSuffix(dir, string(os.PathSeparator)) {
			return dir + base
		}
		return dir + string(os.PathSeparator) + base
	}

	// Try resolving the parent directory via OS symlink semantics while keeping the exact filename
	// (preserving extension if the leaf itself is a symlink, and preserving trailing spaces).
	sepIdx := strings.LastIndexByte(fileArg, os.PathSeparator)
	if os.PathSeparator != '/' {
		if slashIdx := strings.LastIndexByte(fileArg, '/'); slashIdx > sepIdx {
			sepIdx = slashIdx
		}
	}
	var candidate string
	if sepIdx >= 0 {
		rawDir := fileArg[:sepIdx]
		if rawDir == "" {
			rawDir = string(os.PathSeparator)
		}
		rawBase := fileArg[sepIdx+1:]
		if rawBase != "" && rawBase != "." && rawBase != ".." {
			if evalDir, evalErr := filepath.EvalSymlinks(rawDir); evalErr == nil {
				if absDir, absErr := filepath.Abs(evalDir); absErr == nil {
					candidate = joinExact(absDir, rawBase)
				}
			}
		}
	} else {
		if wd, wdErr := os.Getwd(); wdErr == nil {
			if evalWd, evalErr := filepath.EvalSymlinks(wd); evalErr == nil {
				candidate = joinExact(evalWd, fileArg)
			} else {
				candidate = joinExact(wd, fileArg)
			}
		}
	}
	if candidate != "" {
		if candStat, statErr := os.Stat(candidate); statErr == nil && os.SameFile(rawStat, candStat) {
			if !utf8.ValidString(candidate) {
				return "", &cliError{code: "INVALID_FILE", message: fmt.Sprintf("%s path contains invalid UTF-8 bytes and cannot be sent losslessly", fileKind), exitCode: 2}
			}
			return candidate, nil
		}
	}

	// Fallback: resolve the full path through EvalSymlinks and verify os.SameFile against rawStat.
	realPath, err := filepath.EvalSymlinks(fileArg)
	if err != nil {
		return "", &cliError{code: "INVALID_FILE", message: fmt.Sprintf("cannot resolve file path: %v", err), exitCode: 2}
	}
	absReal, err := filepath.Abs(realPath)
	if err != nil {
		return "", &cliError{code: "INVALID_FILE", message: fmt.Sprintf("cannot resolve file path: %v", err), exitCode: 2}
	}
	realStat, err := os.Stat(absReal)
	if err != nil || !os.SameFile(rawStat, realStat) {
		return "", &cliError{code: "INVALID_FILE", message: fmt.Sprintf("resolved %s path does not match the specified file", fileKind), exitCode: 2}
	}
	if !utf8.ValidString(absReal) {
		return "", &cliError{code: "INVALID_FILE", message: fmt.Sprintf("%s path contains invalid UTF-8 bytes and cannot be sent losslessly", fileKind), exitCode: 2}
	}
	return absReal, nil
}

func unknownSubmissionError(c command, cause error) error {
	hint := "run \"delive transcribe list\" to check whether DeLive SQ already created or updated the task; do not blindly create a new submission"
	if c.idempotencyKey != "" {
		hint = fmt.Sprintf("run \"delive transcribe list\" or re-check with --idempotency-key %s before creating a new submission", c.idempotencyKey)
	}
	return &cliError{
		code:        "SUBMISSION_UNKNOWN",
		message:     fmt.Sprintf("transcribe request timed out or dropped before response: %v", cause),
		remediation: hint,
		exitCode:    5,
	}
}

func parseTranscribe(args []string) (command, error) {
	c := command{method: http.MethodGet, query: url.Values{}, timeout: 15 * time.Second}
	if len(args) == 0 || args[0] == "help" || args[0] == "--help" || args[0] == "-h" {
		c.help = transcribeUsage
		return c, nil
	}
	action, rest := args[0], args[1:]
	if len(rest) > 0 && (rest[0] == "--help" || rest[0] == "-h") {
		c.help = transcribeUsage
		return c, nil
	}
	flags := flag.NewFlagSet("transcribe "+action, flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	flags.Bool("json", true, "JSON output")

	switch action {
	case "submit":
		var title, idempotencyKey string
		flags.StringVar(&title, "title", "", "optional meeting title")
		flags.StringVar(&idempotencyKey, "idempotency-key", "", "idempotency key to avoid duplicate submissions")
		var positional []string
		var flagArgs []string
		endOfFlags := false
		// Support FILE either before or after flags, while honoring "--" flag termination strictly.
		for i := 0; i < len(rest); i++ {
			arg := rest[i]
			if endOfFlags {
				positional = append(positional, arg)
				continue
			}
			if arg == "--" {
				endOfFlags = true
				continue
			}
			if strings.HasPrefix(arg, "-") {
				flagArgs = append(flagArgs, arg)
				if arg == "--title" || arg == "-title" || arg == "--idempotency-key" || arg == "-idempotency-key" {
					if i+1 >= len(rest) {
						return c, &cliError{code: "INVALID_ARGUMENT", message: fmt.Sprintf("flag %s requires a value", arg), exitCode: 2}
					}
					i++
					flagArgs = append(flagArgs, rest[i])
				}
				continue
			}
			positional = append(positional, arg)
		}
		if err := flags.Parse(flagArgs); err != nil {
			return c, &cliError{code: "INVALID_ARGUMENT", message: err.Error(), exitCode: 2}
		}
		if flags.NArg() != 0 {
			return c, &cliError{code: "INVALID_ARGUMENT", message: "unexpected argument; see delive transcribe --help", exitCode: 2}
		}
		if len(positional) == 0 || strings.TrimSpace(positional[0]) == "" {
			return c, &cliError{code: "INVALID_ARGUMENT", message: "an audio file path is required; see delive transcribe --help", exitCode: 2}
		}
		if len(positional) > 1 {
			return c, &cliError{code: "INVALID_ARGUMENT", message: "submit accepts a single audio file path", exitCode: 2}
		}
		fileArg := positional[0]
		absPath, err := resolveSubmitFilePath(fileArg)
		if err != nil {
			return c, err
		}
		payload := map[string]any{"filePath": absPath}
		if strings.TrimSpace(title) != "" {
			payload["title"] = strings.TrimSpace(title)
		}
		idempotencyProvided := false
		flags.Visit(func(f *flag.Flag) {
			if f.Name == "idempotency-key" {
				idempotencyProvided = true
			}
		})
		key := strings.TrimSpace(idempotencyKey)
		if idempotencyProvided {
			if key == "" || len(key) > 128 || strings.ContainsAny(key, "\r\n\x00") {
				return c, &cliError{code: "INVALID_ARGUMENT", message: "idempotency-key must be a non-empty string up to 128 characters", exitCode: 2}
			}
		} else {
			key = generateIdempotencyKey()
			payload["idempotencyKeyAuto"] = true
		}
		payload["idempotencyKey"] = key
		body, err := json.Marshal(payload)
		if err != nil {
			return c, &cliError{code: "INTERNAL_ERROR", message: err.Error(), exitCode: 1}
		}
		c.method = http.MethodPost
		c.path = "/transcribe/submit"
		c.body = body
		c.timeout = 315 * time.Second
		c.idempotencyKey = key
		return c, nil

	case "status", "retry":
		if len(rest) == 0 || strings.TrimSpace(rest[0]) == "" || strings.HasPrefix(rest[0], "--") || rest[0] == "." || rest[0] == ".." {
			return c, &cliError{code: "INVALID_ARGUMENT", message: "a task ID is required", exitCode: 2}
		}
		taskID := strings.TrimSpace(rest[0])
		if err := flags.Parse(rest[1:]); err != nil {
			return c, &cliError{code: "INVALID_ARGUMENT", message: err.Error(), exitCode: 2}
		}
		if flags.NArg() != 0 {
			return c, &cliError{code: "INVALID_ARGUMENT", message: "unexpected argument; see delive transcribe --help", exitCode: 2}
		}
		c.path = "/transcribe/tasks/" + url.PathEscape(taskID)
		c.timeout = 55 * time.Second
		if action == "retry" {
			c.method = http.MethodPost
			c.path += "/retry"
			c.body = []byte("{}")
		}
		return c, nil

	case "list":
		flags.Func("limit", "maximum tasks to return", func(s string) error {
			n, err := strconv.Atoi(s)
			if err != nil || n <= 0 || n > 200 {
				return errors.New("limit must be between 1 and 200")
			}
			c.query.Set("limit", s)
			return nil
		})
		if err := flags.Parse(rest); err != nil {
			return c, &cliError{code: "INVALID_ARGUMENT", message: err.Error(), exitCode: 2}
		}
		if flags.NArg() != 0 {
			return c, &cliError{code: "INVALID_ARGUMENT", message: "unexpected argument; see delive transcribe --help", exitCode: 2}
		}
		c.path = "/transcribe/tasks"
		c.timeout = 20 * time.Second
		return c, nil

	default:
		return c, &cliError{code: "INVALID_ARGUMENT", message: fmt.Sprintf("unknown transcribe command %q; see delive transcribe --help", action), exitCode: 2}
	}
}

func parse(args []string) (command, error) {
	return parseWithStdin(args, os.Stdin)
}

func parseWithStdin(args []string, stdin io.Reader) (command, error) {
	c := command{method: http.MethodGet, query: url.Values{}, timeout: 15 * time.Second}
	if len(args) == 0 {
		return c, &cliError{code: "INVALID_ARGUMENT", message: "missing command; see delive --help", exitCode: 2}
	}
	action := args[0]
	args = args[1:]
	if action == "transcribe" {
		return parseTranscribe(args)
	}
	if action == "tags" {
		return parseTagsCommand(args)
	}
	if action == "topics" {
		return parseTopicsCommand(args)
	}
	flags := flag.NewFlagSet(action, flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	if action == "meetings" {
		if len(args) == 0 {
			return c, &cliError{code: "INVALID_ARGUMENT", message: "missing meetings subcommand", exitCode: 2}
		}
		action, args = args[0], args[1:]
		switch action {
		case "update":
			return parseMeetingsUpdate(args)
		case "summary":
			return parseMeetingsSummary(args, stdin)
		case "mindmap":
			return parseMeetingsMindMap(args, stdin)
		case "images":
			return parseMeetingsImages(args)
		case "apply":
			return parseMeetingsApply(args, stdin)
		}
		c.path = "/sessions"
		switch action {
		case "list", "search":
			if action == "search" {
				if len(args) == 0 || strings.TrimSpace(args[0]) == "" || strings.HasPrefix(args[0], "--") {
					return c, &cliError{code: "INVALID_ARGUMENT", message: "search requires a query", exitCode: 2}
				}
				c.query.Set("search", args[0])
				args = args[1:]
			}
			for _, key := range []string{"limit", "offset"} {
				flags.Func(key, "pagination", func(s string) error {
					n, err := strconv.Atoi(s)
					if err != nil || n < 0 || (key == "limit" && n == 0) {
						return fmt.Errorf("invalid %s", key)
					}
					c.query.Set(key, s)
					return nil
				})
			}
		case "show", "transcript", "versions", "export":
			if len(args) == 0 || args[0] == "" || strings.HasPrefix(args[0], "--") || args[0] == "." || args[0] == ".." {
				return c, &cliError{code: "INVALID_ARGUMENT", message: "a meeting ID is required", exitCode: 2}
			}
			c.path += "/" + url.PathEscape(args[0])
			args = args[1:]
			switch action {
			case "versions":
				c.field = action
			case "export":
				c.export = true
				c.path += "/export"
				format := flags.String("format", "md", "export format")
				purpose := flags.String("purpose", "reading", "export purpose")
				pending := flags.Bool("allow-pending", false, "include pending review sections")
				flags.StringVar(&c.output, "output", "", "new output file")
				if err := flags.Parse(args); err != nil {
					return c, &cliError{code: "INVALID_ARGUMENT", message: err.Error(), exitCode: 2}
				}
				c.query.Set("format", *format)
				c.query.Set("purpose", *purpose)
				if *pending {
					c.query.Set("allowPending", "true")
				}
				if flags.NArg() != 0 {
					return c, &cliError{code: "INVALID_ARGUMENT", message: "unexpected export argument", exitCode: 2}
				}
				return c, nil
			case "transcript":
				c.path += "/" + action
			}
		default:
			return c, &cliError{code: "INVALID_ARGUMENT", message: fmt.Sprintf("unknown meetings command %q", action), exitCode: 2}
		}
	} else {
		switch action {
		case "health", "status":
			c.path = "/" + action
		default:
			return c, &cliError{code: "INVALID_ARGUMENT", message: fmt.Sprintf("unknown command %q", action), exitCode: 2}
		}
	}
	flags.Bool("json", true, "JSON output")
	if err := flags.Parse(args); err != nil {
		return c, &cliError{code: "INVALID_ARGUMENT", message: err.Error(), exitCode: 2}
	}
	if flags.NArg() != 0 {
		return c, &cliError{code: "INVALID_ARGUMENT", message: "unexpected argument; see delive --help", exitCode: 2}
	}
	return c, nil
}

type localConnection struct {
	base          string
	transport     *http.Transport
	authorization string
}

func profileDirectory() (string, error) {
	if dir := os.Getenv("DELIVE_USER_DATA_DIR"); dir != "" {
		if !filepath.IsAbs(dir) {
			return "", &cliError{code: "INVALID_ARGUMENT", message: "DELIVE_USER_DATA_DIR must be an absolute path", exitCode: 2}
		}
		return dir, nil
	}
	dir, err := os.UserConfigDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "DeLive SQ"), nil
}

func executeCommand(c command, conn localConnection, stdout io.Writer) error {
	var bodyReader io.Reader
	if len(c.body) > 0 {
		bodyReader = bytes.NewReader(c.body)
	}
	req, err := http.NewRequest(c.method, conn.base+"/api/v1"+c.path, bodyReader)
	if err != nil {
		return err
	}
	req.URL.RawQuery = c.query.Encode()
	if len(c.body) > 0 {
		req.Header.Set("Content-Type", "application/json")
	}
	if conn.authorization != "" {
		req.Header.Set("Authorization", conn.authorization)
	}
	timeout := c.timeout
	if timeout <= 0 {
		timeout = 15 * time.Second
	}
	client := http.Client{
		Timeout:   timeout,
		Transport: conn.transport,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	isTranscribe := strings.HasPrefix(c.path, "/transcribe/")
	isTranscribePost := c.method == http.MethodPost && isTranscribe
	isCliMutation := strings.HasPrefix(c.path, "/cli/") && c.method != http.MethodGet && c.method != http.MethodHead
	unknownWriteError := func(cause error) error {
		return &cliError{
			code:        "WRITE_RESULT_UNKNOWN",
			message:     fmt.Sprintf("write request timed out or dropped before response: %v", cause),
			remediation: "DeLive SQ may have already committed this write; inspect current state via delive meetings show/summary/images before retrying",
			exitCode:    5,
		}
	}
	res, err := client.Do(req)
	if err != nil {
		if !isUnreachableDialError(err) {
			if isTranscribePost {
				return unknownSubmissionError(c, err)
			}
			if isCliMutation {
				return unknownWriteError(err)
			}
			return &cliError{
				code:        "LIBRARY_UNAVAILABLE",
				message:     fmt.Sprintf("DeLive SQ did not finish responding in time: %v", err),
				remediation: "DeLive SQ is running, but the request timed out (e.g. remote query or cleanup still in progress); retry querying without creating a duplicate submission",
				exitCode:    3,
			}
		}
		return &cliError{
			code:        "APP_NOT_RUNNING",
			message:     fmt.Sprintf("cannot reach DeLive SQ: %v", err),
			remediation: "start DeLive SQ under this OS account and retry",
			exitCode:    3,
		}
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK && res.StatusCode != http.StatusCreated && res.StatusCode != http.StatusAccepted {
		errBody, readErr := io.ReadAll(res.Body)
		if readErr != nil {
			if isTranscribePost {
				return unknownSubmissionError(c, readErr)
			}
			if isCliMutation {
				return unknownWriteError(readErr)
			}
			return &cliError{
				code:        "LIBRARY_UNAVAILABLE",
				message:     fmt.Sprintf("failed to read error response from DeLive SQ: %v", readErr),
				remediation: "retry querying DeLive SQ status without creating a new submission",
				exitCode:    3,
			}
		}
		var detail struct {
			Code        string `json:"code"`
			Error       string `json:"error"`
			Remediation string `json:"remediation"`
		}
		decodeErr := json.Unmarshal(errBody, &detail)
		if isTranscribePost && (decodeErr != nil || (detail.Code == "" && detail.Error == "")) {
			if decodeErr == nil {
				decodeErr = fmt.Errorf("incomplete error response (%s)", res.Status)
			}
			return unknownSubmissionError(c, decodeErr)
		}
		if isCliMutation && (decodeErr != nil || (detail.Code == "" && detail.Error == "")) {
			if decodeErr == nil {
				decodeErr = fmt.Errorf("incomplete error response (%s)", res.Status)
			}
			return unknownWriteError(decodeErr)
		}
		msg := detail.Error
		if msg == "" {
			msg = res.Status
		}
		code := detail.Code
		if code == "" && res.StatusCode == http.StatusServiceUnavailable {
			code = "LIBRARY_UNAVAILABLE"
		}
		remediation := detail.Remediation
		if isTranscribePost && c.idempotencyKey != "" && !strings.Contains(remediation, "--idempotency-key ") && (code == "SESSION_PERSIST_FAILED" || code == "UPLOAD_FAILED" || code == "INTERNAL_ERROR") {
			keyHint := fmt.Sprintf("If local audio was already saved, reuse --idempotency-key %s to resume the same session.", c.idempotencyKey)
			if remediation != "" {
				remediation += " " + keyHint
			} else {
				remediation = keyHint
			}
		}
		return &cliError{
			code:        code,
			message:     msg,
			remediation: remediation,
			exitCode:    exitCodeForCode(code, res.StatusCode),
		}
	}
	body, err := io.ReadAll(res.Body)
	if err != nil {
		if isTranscribePost {
			return unknownSubmissionError(c, err)
		}
		if isCliMutation {
			return unknownWriteError(err)
		}
		if isTranscribe {
			return &cliError{
				code:        "LIBRARY_UNAVAILABLE",
				message:     fmt.Sprintf("incomplete response from DeLive SQ: %v", err),
				remediation: "DeLive SQ disconnected before finishing the response; retry querying the task without creating a new submission",
				exitCode:    3,
			}
		}
		return err
	}
	if c.rawMindMap {
		var envelope struct {
			MindMap *struct {
				Markdown string `json:"markdown"`
			} `json:"mindMap"`
		}
		if err = json.Unmarshal(body, &envelope); err != nil {
			return err
		}
		if envelope.MindMap == nil || strings.TrimSpace(envelope.MindMap.Markdown) == "" {
			return &cliError{
				code:        "MINDMAP_NOT_FOUND",
				message:     "meeting has no mind map",
				remediation: "create one first with: delive meetings mindmap set <ID> --file map.md",
				exitCode:    5,
			}
		}
		out := envelope.MindMap.Markdown
		if !strings.HasSuffix(out, "\n") {
			out += "\n"
		}
		_, err = stdout.Write([]byte(out))
		return err
	}
	if !c.export {
		if c.field != "" {
			var fields map[string]json.RawMessage
			if err = json.Unmarshal(body, &fields); err != nil {
				return err
			}
			field, ok := fields[c.field]
			if !ok {
				if c.field == "mindMap" {
					field = json.RawMessage("null")
				} else {
					return fmt.Errorf("%s unavailable in this app version", c.field)
				}
			}
			if c.field == "versions" {
				body, err = json.Marshal(map[string]json.RawMessage{"adoptedVersionId": fields["adoptedVersionId"], "versions": field})
				if err != nil {
					return err
				}
			} else if c.field == "mindMap" {
				payload := map[string]json.RawMessage{
					"sessionId": fields["sessionId"],
					"mindMap":   field,
				}
				if fp, hasFp := fields["currentInputFingerprint"]; hasFp {
					payload["currentInputFingerprint"] = fp
				}
				body, err = json.Marshal(payload)
				if err != nil {
					return err
				}
			} else {
				body = field
			}
		}
		var pretty bytes.Buffer
		if err = json.Indent(&pretty, body, "", "  "); err != nil {
			if isTranscribePost {
				return unknownSubmissionError(c, err)
			}
			if isCliMutation {
				return unknownWriteError(err)
			}
			if isTranscribe {
				return &cliError{
					code:        "LIBRARY_UNAVAILABLE",
					message:     fmt.Sprintf("invalid or truncated JSON response from DeLive SQ: %v", err),
					remediation: "DeLive SQ returned an incomplete response; retry querying the task without creating a new submission",
					exitCode:    3,
				}
			}
			return err
		}
		pretty.WriteByte('\n')
		body = pretty.Bytes()
	}
	if c.output == "" {
		_, err = stdout.Write(body)
		return err
	}
	file, err := os.OpenFile(c.output, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	_, err = file.Write(body)
	closeErr := file.Close()
	if err = errors.Join(err, closeErr); err != nil {
		os.Remove(c.output)
	}
	return err
}

func run(args []string) error {
	if len(args) == 0 || args[0] == "help" || args[0] == "--help" || args[0] == "-h" {
		fmt.Print(usage)
		return nil
	}
	c, err := parse(args)
	if err != nil {
		return err
	}
	if c.help != "" {
		fmt.Print(c.help)
		return nil
	}
	profile, err := profileDirectory()
	if err != nil {
		return err
	}
	conn, err := connectLocal(profile)
	if err != nil {
		return &cliError{
			code:        "APP_NOT_RUNNING",
			message:     err.Error(),
			remediation: "start DeLive SQ under this OS account and retry",
			exitCode:    3,
		}
	}
	return executeCommand(c, conn, os.Stdout)
}

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, "delive:", err)
		var ce *cliError
		if errors.As(err, &ce) && ce.exitCode > 0 {
			os.Exit(ce.exitCode)
		}
		os.Exit(1)
	}
}
