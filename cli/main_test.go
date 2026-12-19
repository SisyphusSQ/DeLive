package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestParseTranscribeSubmitResolvesRelativeChinesePath(t *testing.T) {
	dir := t.TempDir()
	name := "产品 周会 录音.m4a"
	fullPath := filepath.Join(dir, name)
	if err := os.WriteFile(fullPath, []byte("synthetic"), 0600); err != nil {
		t.Fatal(err)
	}

	origWd, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chdir(dir); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chdir(origWd) })

	cmd, err := parse([]string{"transcribe", "submit", name, "--title", "周会纪要", "--idempotency-key", "req-001", "--json"})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if cmd.method != http.MethodPost || cmd.path != "/transcribe/submit" {
		t.Fatalf("unexpected request: %s %s", cmd.method, cmd.path)
	}
	var body struct {
		FilePath           string `json:"filePath"`
		Title              string `json:"title"`
		IdempotencyKey     string `json:"idempotencyKey"`
		IdempotencyKeyAuto bool   `json:"idempotencyKeyAuto"`
	}
	if err := json.Unmarshal(cmd.body, &body); err != nil {
		t.Fatalf("invalid json body: %v", err)
	}
	wantAbs, err := resolveSubmitFilePath(name)
	if err != nil {
		t.Fatal(err)
	}
	if body.FilePath != wantAbs {
		t.Fatalf("filePath = %q, want %q", body.FilePath, wantAbs)
	}
	if body.Title != "周会纪要" || body.IdempotencyKey != "req-001" || body.IdempotencyKeyAuto {
		t.Fatalf("unexpected payload: %+v", body)
	}
}

func TestParseTranscribeSubmitAcceptsFlagsBeforeFile(t *testing.T) {
	dir := t.TempDir()
	fullPath := filepath.Join(dir, "sample.m4a")
	if err := os.WriteFile(fullPath, []byte("synthetic"), 0600); err != nil {
		t.Fatal(err)
	}
	cmd, err := parse([]string{"transcribe", "submit", "--title", "先传参数", fullPath})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	var body struct {
		FilePath           string `json:"filePath"`
		Title              string `json:"title"`
		IdempotencyKey     string `json:"idempotencyKey"`
		IdempotencyKeyAuto bool   `json:"idempotencyKeyAuto"`
	}
	if err := json.Unmarshal(cmd.body, &body); err != nil {
		t.Fatal(err)
	}
	wantPath, err := resolveSubmitFilePath(fullPath)
	if err != nil {
		t.Fatal(err)
	}
	if body.FilePath != wantPath || body.Title != "先传参数" || !body.IdempotencyKeyAuto {
		t.Fatalf("unexpected payload: %+v", body)
	}
	if !strings.HasPrefix(body.IdempotencyKey, "cli-") || cmd.idempotencyKey != body.IdempotencyKey {
		t.Fatalf("expected auto-generated cli- idempotencyKey, got %q", body.IdempotencyKey)
	}
}

func TestParseTranscribeRejectsMissingOrDirectoryPath(t *testing.T) {
	dir := t.TempDir()
	cases := [][]string{
		{"transcribe", "submit"},
		{"transcribe", "submit", filepath.Join(dir, "does-not-exist.m4a")},
		{"transcribe", "submit", dir},
		{"transcribe", "status"},
		{"transcribe", "retry"},
		{"transcribe", "list", "--limit", "0"},
	}
	for _, args := range cases {
		_, err := parse(args)
		if err == nil {
			t.Fatalf("expected error for %v", args)
		}
		var ce *cliError
		if !errors.As(err, &ce) || ce.exitCode != 2 {
			t.Fatalf("expected exitCode 2 for %v, got %v", args, err)
		}
	}
}

func TestTranscribeHelpMentionsUploadAndBilling(t *testing.T) {
	cmd, err := parse([]string{"transcribe", "--help"})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if !strings.Contains(cmd.help, "billing") || !strings.Contains(cmd.help, "private S3-compatible") {
		t.Fatalf("expected billing and upload notice in help: %s", cmd.help)
	}
}

func TestExecuteCommandStatusRetryAndCodedErrors(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/transcribe/tasks/task-123":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"taskId":"task-123","sessionId":"sess-1","stage":"processing","retryable":false}`))
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/transcribe/tasks/task-123/retry":
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusConflict)
			_, _ = w.Write([]byte(`{"code":"TASK_IN_PROGRESS","error":"任务仍在进行中","remediation":"请跟踪当前状态"}`))
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/transcribe/submit":
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusPreconditionFailed)
			_, _ = w.Write([]byte(`{"code":"MISSING_STORAGE_CONFIG","error":"请先配置私有存储","remediation":"打开存储设置"}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(srv.Close)

	conn := localConnection{base: srv.URL, transport: &http.Transport{}}

	var out bytes.Buffer
	statusCmd, err := parse([]string{"transcribe", "status", "task-123"})
	if err != nil {
		t.Fatal(err)
	}
	if err := executeCommand(statusCmd, conn, &out); err != nil {
		t.Fatalf("status failed: %v", err)
	}
	if !strings.Contains(out.String(), `"sessionId": "sess-1"`) {
		t.Fatalf("unexpected status output: %s", out.String())
	}

	retryCmd, err := parse([]string{"transcribe", "retry", "task-123"})
	if err != nil {
		t.Fatal(err)
	}
	err = executeCommand(retryCmd, conn, &out)
	var ce *cliError
	if !errors.As(err, &ce) || ce.code != "TASK_IN_PROGRESS" || ce.exitCode != 5 {
		t.Fatalf("expected TASK_IN_PROGRESS exit 5, got %v", err)
	}

	dir := t.TempDir()
	sample := filepath.Join(dir, "clip.m4a")
	if err := os.WriteFile(sample, []byte("x"), 0600); err != nil {
		t.Fatal(err)
	}
	submitCmd, err := parse([]string{"transcribe", "submit", sample})
	if err != nil {
		t.Fatal(err)
	}
	err = executeCommand(submitCmd, conn, &out)
	if !errors.As(err, &ce) || ce.code != "MISSING_STORAGE_CONFIG" || ce.exitCode != 4 {
		t.Fatalf("expected MISSING_STORAGE_CONFIG exit 4, got %v", err)
	}
}

func TestSubmitTimeoutAndConnectionRefusedErrorDistinction(t *testing.T) {
	dir := t.TempDir()
	sample := filepath.Join(dir, "long.m4a")
	if err := os.WriteFile(sample, []byte("x"), 0600); err != nil {
		t.Fatal(err)
	}

	// Slow server triggers client timeout AFTER connection -> must return SUBMISSION_UNKNOWN (exit 5) with key hint, NOT APP_NOT_RUNNING
	slow := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(150 * time.Millisecond)
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(slow.Close)

	cmd, err := parse([]string{"transcribe", "submit", sample})
	if err != nil {
		t.Fatal(err)
	}
	cmd.timeout = 40 * time.Millisecond

	var out bytes.Buffer
	err = executeCommand(cmd, localConnection{base: slow.URL, transport: &http.Transport{}}, &out)
	var ce *cliError
	if !errors.As(err, &ce) || ce.code != "SUBMISSION_UNKNOWN" || ce.exitCode != 5 {
		t.Fatalf("expected SUBMISSION_UNKNOWN exit 5 on submit timeout, got %v", err)
	}
	if !strings.Contains(ce.remediation, cmd.idempotencyKey) {
		t.Fatalf("expected remediation to include idempotencyKey %q, got %q", cmd.idempotencyKey, ce.remediation)
	}

	// Closed loopback listener -> dial refused -> must return APP_NOT_RUNNING (exit 3)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := ln.Addr().String()
	_ = ln.Close()
	err = executeCommand(cmd, localConnection{base: "http://" + addr, transport: &http.Transport{}}, &out)
	if !errors.As(err, &ce) || ce.code != "APP_NOT_RUNNING" || ce.exitCode != 3 {
		t.Fatalf("expected APP_NOT_RUNNING exit 3 on refused dial, got %v", err)
	}
}

func TestSubmitTruncatedResponseBodyReturnsSubmissionUnknown(t *testing.T) {
	dir := t.TempDir()
	sample := filepath.Join(dir, "drop.m4a")
	if err := os.WriteFile(sample, []byte("x"), 0600); err != nil {
		t.Fatal(err)
	}
	cmd, err := parse([]string{"transcribe", "submit", sample})
	if err != nil {
		t.Fatal(err)
	}

	// Case 1: 200 OK headers followed by mid-body connection drop -> io.ReadAll error -> SUBMISSION_UNKNOWN (exit 5)
	dropped := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hj, ok := w.(http.Hijacker)
		if !ok {
			t.Fatal("response writer does not support hijacking")
		}
		conn, buf, err := hj.Hijack()
		if err != nil {
			t.Fatal(err)
		}
		_, _ = buf.WriteString("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 500\r\n\r\n{\"taskId\":\"t1\"")
		_ = buf.Flush()
		_ = conn.Close()
	}))
	t.Cleanup(dropped.Close)

	var out bytes.Buffer
	err = executeCommand(cmd, localConnection{base: dropped.URL, transport: &http.Transport{}}, &out)
	var ce *cliError
	if !errors.As(err, &ce) || ce.code != "SUBMISSION_UNKNOWN" || ce.exitCode != 5 {
		t.Fatalf("expected SUBMISSION_UNKNOWN exit 5 on dropped 200 body, got %v", err)
	}
	if !strings.Contains(ce.remediation, cmd.idempotencyKey) {
		t.Fatalf("expected remediation to include idempotencyKey %q, got %q", cmd.idempotencyKey, ce.remediation)
	}

	// Case 2: 200 OK with truncated JSON -> json.Indent error -> SUBMISSION_UNKNOWN (exit 5)
	corrupt := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"taskId":"t1"`))
	}))
	t.Cleanup(corrupt.Close)

	err = executeCommand(cmd, localConnection{base: corrupt.URL, transport: &http.Transport{}}, &out)
	if !errors.As(err, &ce) || ce.code != "SUBMISSION_UNKNOWN" || ce.exitCode != 5 {
		t.Fatalf("expected SUBMISSION_UNKNOWN exit 5 on truncated 200 JSON, got %v", err)
	}
	if !strings.Contains(ce.remediation, cmd.idempotencyKey) {
		t.Fatalf("expected remediation to include idempotencyKey %q, got %q", cmd.idempotencyKey, ce.remediation)
	}
}

func TestParseTranscribeSubmitPreservesSymlinkDotDotSemantics(t *testing.T) {
	base := t.TempDir()
	workDir := filepath.Join(base, "work")
	targetParent := filepath.Join(base, "real")
	targetSub := filepath.Join(targetParent, "sub")
	for _, d := range []string{workDir, targetSub} {
		if err := os.MkdirAll(d, 0700); err != nil {
			t.Fatal(err)
		}
	}

	wrongFile := filepath.Join(workDir, "会议.m4a")
	rightFile := filepath.Join(targetParent, "会议.m4a")
	if err := os.WriteFile(wrongFile, []byte("WRONG_WORK_FILE"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(rightFile, []byte("RIGHT_SYMLINK_PARENT_FILE"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(targetSub, filepath.Join(workDir, "link")); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}

	origWd, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chdir(workDir); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chdir(origWd) })

	cmd, err := parse([]string{"transcribe", "submit", "link/../会议.m4a"})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	var body struct {
		FilePath string `json:"filePath"`
	}
	if err := json.Unmarshal(cmd.body, &body); err != nil {
		t.Fatal(err)
	}
	gotBytes, err := os.ReadFile(body.FilePath)
	if err != nil {
		t.Fatalf("failed to read resolved file %q: %v", body.FilePath, err)
	}
	if string(gotBytes) != "RIGHT_SYMLINK_PARENT_FILE" {
		t.Fatalf("resolved wrong file %q with content %q, want RIGHT_SYMLINK_PARENT_FILE", body.FilePath, string(gotBytes))
	}
}

func TestSubmitPreTaskFailureSurfacesAutoIdempotencyKeyForResume(t *testing.T) {
	dir := t.TempDir()
	sample := filepath.Join(dir, "resume.m4a")
	if err := os.WriteFile(sample, []byte("x"), 0600); err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = w.Write([]byte(`{"code":"SESSION_PERSIST_FAILED","error":"会议元数据写入失败","remediation":"请恢复本地存储访问后重试。"}`))
	}))
	t.Cleanup(srv.Close)

	cmd, err := parse([]string{"transcribe", "submit", sample})
	if err != nil {
		t.Fatal(err)
	}
	var out bytes.Buffer
	err = executeCommand(cmd, localConnection{base: srv.URL, transport: &http.Transport{}}, &out)
	var ce *cliError
	if !errors.As(err, &ce) || ce.code != "SESSION_PERSIST_FAILED" || ce.exitCode != 1 {
		t.Fatalf("expected SESSION_PERSIST_FAILED exit 1, got %v", err)
	}
	if !strings.Contains(ce.remediation, cmd.idempotencyKey) {
		t.Fatalf("expected remediation to surface auto-generated idempotencyKey %q, got %q", cmd.idempotencyKey, ce.remediation)
	}
}

func TestParseTranscribeSubmitFlagTerminatorStrictness(t *testing.T) {
	dir := t.TempDir()
	dashFile := filepath.Join(dir, "-a.m4a")
	otherFile := filepath.Join(dir, "b.m4a")
	if err := os.WriteFile(dashFile, []byte("A"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(otherFile, []byte("B"), 0600); err != nil {
		t.Fatal(err)
	}
	origWd, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chdir(dir); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chdir(origWd) })

	// Ambiguous multiple files after "--" MUST be rejected with exit code 2 (never silently upload b.m4a)
	for _, badArgs := range [][]string{
		{"transcribe", "submit", "--", "-a.m4a", "b.m4a"},
		{"transcribe", "submit", "--", "-a.m4a", "--idempotency-key", "k1"},
		{"transcribe", "submit", "--title"},
	} {
		_, err := parse(badArgs)
		var ce *cliError
		if !errors.As(err, &ce) || ce.code != "INVALID_ARGUMENT" || ce.exitCode != 2 {
			t.Fatalf("expected INVALID_ARGUMENT exit 2 for %v, got %v", badArgs, err)
		}
	}

	// Single dash-prefixed filename after "--" MUST succeed and point to -a.m4a
	cmd, err := parse([]string{"transcribe", "submit", "--title", "破折号文件", "--", "-a.m4a"})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	var body struct {
		FilePath string `json:"filePath"`
		Title    string `json:"title"`
	}
	if err := json.Unmarshal(cmd.body, &body); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(body.FilePath)
	if err != nil || string(data) != "A" || body.Title != "破折号文件" {
		t.Fatalf("expected -a.m4a content A, got path=%q data=%q title=%q err=%v", body.FilePath, string(data), body.Title, err)
	}

	// Explicit empty or whitespace --idempotency-key MUST be rejected with exit code 2 (never silently auto-generated)
	for _, emptyKeyArgs := range [][]string{
		{"transcribe", "submit", "b.m4a", "--idempotency-key", ""},
		{"transcribe", "submit", "b.m4a", "--idempotency-key", "   "},
		{"transcribe", "submit", "b.m4a", "--idempotency-key="},
	} {
		_, err := parse(emptyKeyArgs)
		var ce *cliError
		if !errors.As(err, &ce) || ce.code != "INVALID_ARGUMENT" || ce.exitCode != 2 {
			t.Fatalf("expected INVALID_ARGUMENT exit 2 for %v, got %v", emptyKeyArgs, err)
		}
	}
}

func TestStatusTimeoutReturnsLibraryUnavailableNotAppNotRunning(t *testing.T) {
	slow := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(150 * time.Millisecond)
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(slow.Close)

	cmd, err := parse([]string{"transcribe", "status", "task-123"})
	if err != nil {
		t.Fatal(err)
	}
	cmd.timeout = 40 * time.Millisecond

	var out bytes.Buffer
	err = executeCommand(cmd, localConnection{base: slow.URL, transport: &http.Transport{}}, &out)
	var ce *cliError
	if !errors.As(err, &ce) || ce.code != "LIBRARY_UNAVAILABLE" || ce.exitCode != 3 {
		t.Fatalf("expected LIBRARY_UNAVAILABLE exit 3 on connected status timeout, got %v", err)
	}
}

func TestSubmitTruncatedNon2xxErrorBodyReturnsSubmissionUnknown(t *testing.T) {
	dir := t.TempDir()
	sample := filepath.Join(dir, "clip.m4a")
	if err := os.WriteFile(sample, []byte("x"), 0600); err != nil {
		t.Fatal(err)
	}
	cmd, err := parse([]string{"transcribe", "submit", sample})
	if err != nil {
		t.Fatal(err)
	}

	// Truncated HTTP 409 error body must NOT lose idempotencyKey or SUBMISSION_UNKNOWN
	truncated409 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hj, ok := w.(http.Hijacker)
		if !ok {
			t.Fatal("hijacker unsupported")
		}
		conn, buf, err := hj.Hijack()
		if err != nil {
			t.Fatal(err)
		}
		_, _ = buf.WriteString("HTTP/1.1 409 Conflict\r\nContent-Type: application/json\r\nContent-Length: 200\r\n\r\n{\"code\":\"SUBMISSION_UN")
		_ = buf.Flush()
		_ = conn.Close()
	}))
	t.Cleanup(truncated409.Close)

	var out bytes.Buffer
	err = executeCommand(cmd, localConnection{base: truncated409.URL, transport: &http.Transport{}}, &out)
	var ce *cliError
	if !errors.As(err, &ce) || ce.code != "SUBMISSION_UNKNOWN" || ce.exitCode != 5 {
		t.Fatalf("expected SUBMISSION_UNKNOWN exit 5 on truncated 409 body, got %v", err)
	}
	if !strings.Contains(ce.remediation, cmd.idempotencyKey) {
		t.Fatalf("expected remediation to preserve idempotencyKey %q, got %q", cmd.idempotencyKey, ce.remediation)
	}

	// Partial JSON HTTP 500 error body also returns SUBMISSION_UNKNOWN with idempotencyKey
	partial500 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = w.Write([]byte(`{"code":"SESSION_PERSIST_FAILED"`))
	}))
	t.Cleanup(partial500.Close)

	err = executeCommand(cmd, localConnection{base: partial500.URL, transport: &http.Transport{}}, &out)
	if !errors.As(err, &ce) || ce.code != "SUBMISSION_UNKNOWN" || ce.exitCode != 5 {
		t.Fatalf("expected SUBMISSION_UNKNOWN exit 5 on partial 500 JSON, got %v", err)
	}
	if !strings.Contains(ce.remediation, cmd.idempotencyKey) {
		t.Fatalf("expected remediation to preserve idempotencyKey %q, got %q", cmd.idempotencyKey, ce.remediation)
	}
}

func TestSubmitRejectsInvalidUtf8PathIfSupportedByFS(t *testing.T) {
	dir := t.TempDir()
	badPath := filepath.Join(dir, string([]byte{0xff, 0xfe})+".m4a")
	if err := os.WriteFile(badPath, []byte("bad-utf8"), 0600); err != nil {
		// APFS on macOS rejects invalid UTF-8 filenames at creation time; skip on such filesystems.
		t.Skipf("filesystem does not allow non-UTF-8 filenames: %v", err)
	}
	_, err := parse([]string{"transcribe", "submit", badPath})
	var ce *cliError
	if !errors.As(err, &ce) || ce.code != "INVALID_FILE" || ce.exitCode != 2 {
		t.Fatalf("expected INVALID_FILE exit 2 for non-UTF-8 filename, got %v", err)
	}
}

func TestQueryTruncatedResponseBodyReturnsLibraryUnavailable(t *testing.T) {
	dropped := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hj, ok := w.(http.Hijacker)
		if !ok {
			t.Fatal("response writer does not support hijacking")
		}
		conn, buf, err := hj.Hijack()
		if err != nil {
			t.Fatal(err)
		}
		_, _ = buf.WriteString("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 400\r\n\r\n{\"tasks\":[")
		_ = buf.Flush()
		_ = conn.Close()
	}))
	t.Cleanup(dropped.Close)

	truncatedJson := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"taskId":"t1"`))
	}))
	t.Cleanup(truncatedJson.Close)

	for _, args := range [][]string{
		{"transcribe", "status", "t1"},
		{"transcribe", "list"},
	} {
		cmd, err := parse(args)
		if err != nil {
			t.Fatal(err)
		}
		var out bytes.Buffer
		var ce *cliError
		if err := executeCommand(cmd, localConnection{base: dropped.URL, transport: &http.Transport{}}, &out); !errors.As(err, &ce) || ce.code != "LIBRARY_UNAVAILABLE" || ce.exitCode != 3 {
			t.Fatalf("expected LIBRARY_UNAVAILABLE exit 3 on dropped %v body, got %v", args, err)
		}
		if err := executeCommand(cmd, localConnection{base: truncatedJson.URL, transport: &http.Transport{}}, &out); !errors.As(err, &ce) || ce.code != "LIBRARY_UNAVAILABLE" || ce.exitCode != 3 {
			t.Fatalf("expected LIBRARY_UNAVAILABLE exit 3 on truncated %v JSON, got %v", args, err)
		}
	}
}
