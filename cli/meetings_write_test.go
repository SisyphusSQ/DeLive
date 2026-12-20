package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestParseMeetingsUpdateFlagsAndConflicts(t *testing.T) {
	cmd, err := parse([]string{
		"meetings", "update", "sess-1",
		"--title", "架构评审",
		"--topic", "DeLive",
		"--tags", "产品,CLI",
		"--tags", "Agent",
	})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if cmd.method != http.MethodPatch || cmd.path != "/cli/sessions/sess-1" {
		t.Fatalf("unexpected method/path: %s %s", cmd.method, cmd.path)
	}
	var body map[string]any
	if err := json.Unmarshal(cmd.body, &body); err != nil {
		t.Fatal(err)
	}
	if body["title"] != "架构评审" || body["topic"] != "DeLive" {
		t.Fatalf("unexpected payload: %+v", body)
	}
	tags, _ := body["tags"].([]any)
	if len(tags) != 3 || tags[0] != "产品" || tags[1] != "CLI" || tags[2] != "Agent" {
		t.Fatalf("unexpected tags: %+v", tags)
	}
	if _, exists := body["createMissingTags"]; exists {
		t.Fatalf("expected createMissingTags omitted by default (server defaults to true)")
	}

	// Incremental add/remove + --no-create-tags + --clear-topic
	cmd2, err := parse([]string{
		"meetings", "update", "sess-1",
		"--clear-topic",
		"--add-tag", "跟进",
		"--remove-tag", "临时",
		"--no-create-tags",
	})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	var body2 map[string]any
	if err := json.Unmarshal(cmd2.body, &body2); err != nil {
		t.Fatal(err)
	}
	if val, ok := body2["topic"]; !ok || val != nil {
		t.Fatalf("expected topic=null, got %+v", body2)
	}
	if body2["createMissingTags"] != false {
		t.Fatalf("expected createMissingTags=false, got %+v", body2)
	}

	// Conflicting or empty flag sets
	badCases := [][]string{
		{"meetings", "update", "sess-1"},
		{"meetings", "update", "sess-1", "--no-create-tags"},
		{"meetings", "update", "sess-1", "--topic", "A", "--clear-topic"},
		{"meetings", "update", "sess-1", "--tags", "A", "--add-tag", "B"},
		{"meetings", "update", "sess-1", "--clear-tags", "--remove-tag", "B"},
	}
	for _, args := range badCases {
		if _, err := parse(args); err == nil {
			t.Fatalf("expected error for %v", args)
		}
	}
}

func TestParseSummarySetClearAndLegacyRead(t *testing.T) {
	// Legacy read compatibility
	readCmd, err := parse([]string{"meetings", "summary", "sess-1"})
	if err != nil {
		t.Fatalf("legacy read failed: %v", err)
	}
	if readCmd.method != http.MethodGet || readCmd.path != "/sessions/sess-1/summary" {
		t.Fatalf("unexpected legacy read: %s %s", readCmd.method, readCmd.path)
	}

	// Set via stdin JSON + flag overrides
	stdinJSON := `{"summary":"初步摘要","chapters":[{"title":"背景","startMs":1000}]}`
	setCmd, err := parseWithStdin([]string{
		"meetings", "summary", "set", "sess-1",
		"--stdin",
		"--keyword", "CLI,Mermaid",
		"--action-item", "补单测",
		"--source-model", "agent/codex",
		"--merge",
		"--if-match-fingerprint", "abc123",
	}, strings.NewReader(stdinJSON))
	if err != nil {
		t.Fatalf("summary set failed: %v", err)
	}
	if setCmd.method != http.MethodPut || setCmd.path != "/cli/sessions/sess-1/summary" {
		t.Fatalf("unexpected summary set: %s %s", setCmd.method, setCmd.path)
	}
	var body map[string]any
	if err := json.Unmarshal(setCmd.body, &body); err != nil {
		t.Fatal(err)
	}
	if body["summary"] != "初步摘要" || body["model"] != "agent/codex" || body["merge"] != true || body["ifMatchFingerprint"] != "abc123" {
		t.Fatalf("unexpected summary body: %+v", body)
	}

	// Clear summary
	clearCmd, err := parse([]string{"meetings", "summary", "clear", "sess-1", "--if-match-fingerprint", "abc123"})
	if err != nil {
		t.Fatalf("summary clear failed: %v", err)
	}
	if clearCmd.method != http.MethodDelete || clearCmd.path != "/cli/sessions/sess-1/summary" || clearCmd.query.Get("ifMatchFingerprint") != "abc123" {
		t.Fatalf("unexpected clear command: %+v", clearCmd)
	}

	// Explicit empty --if-match-fingerprint must fail with INVALID_ARGUMENT (exit 2)
	for _, emptyArgs := range [][]string{
		{"meetings", "summary", "clear", "sess-1", "--if-match-fingerprint", ""},
		{"meetings", "summary", "clear", "sess-1", "--if-match-fingerprint", "   "},
		{"meetings", "mindmap", "clear", "sess-1", "--if-match-fingerprint", ""},
	} {
		_, err := parse(emptyArgs)
		var ce *cliError
		if !errors.As(err, &ce) || ce.code != "INVALID_ARGUMENT" || ce.exitCode != 2 {
			t.Fatalf("expected INVALID_ARGUMENT exit 2 for %v, got %v", emptyArgs, err)
		}
	}
}

func TestParseMindMapSetShowClearExport(t *testing.T) {
	setCmd, err := parseWithStdin([]string{
		"meetings", "mindmap", "set", "sess-1",
		"--stdin",
		"--title", "会议导图",
		"--force",
	}, strings.NewReader("# 根节点\n## 分支1\n## 分支2\n"))
	if err != nil {
		t.Fatalf("mindmap set failed: %v", err)
	}
	if setCmd.method != http.MethodPut || setCmd.path != "/cli/sessions/sess-1/mindmap" {
		t.Fatalf("unexpected mindmap set: %s %s", setCmd.method, setCmd.path)
	}

	exportCmd, err := parse([]string{"meetings", "mindmap", "export", "sess-1", "--format", "png", "--output", "out.png"})
	if err != nil {
		t.Fatalf("mindmap export failed: %v", err)
	}
	if !exportCmd.export || exportCmd.path != "/cli/sessions/sess-1/mindmap/export" || exportCmd.query.Get("format") != "png" || exportCmd.output != "out.png" {
		t.Fatalf("unexpected export command: %+v", exportCmd)
	}

	clearCmd, err := parse([]string{"meetings", "mindmap", "clear", "sess-1", "--force"})
	if err != nil {
		t.Fatalf("mindmap clear failed: %v", err)
	}
	if clearCmd.method != http.MethodDelete || clearCmd.query.Get("force") != "true" {
		t.Fatalf("unexpected clear command: %+v", clearCmd)
	}
}

func TestParseImagesAndApplyAndTagsTopicsCreate(t *testing.T) {
	dir := t.TempDir()
	imgPath := filepath.Join(dir, "diagram.png")
	if err := os.WriteFile(imgPath, []byte{137, 80, 78, 71, 13, 10, 26, 10}, 0600); err != nil {
		t.Fatal(err)
	}

	// Legacy read images
	readImg, err := parse([]string{"meetings", "images", "sess-1"})
	if err != nil || readImg.method != http.MethodGet || readImg.field != "images" {
		t.Fatalf("unexpected images read: %+v, err=%v", readImg, err)
	}

	// Add image
	addImg, err := parse([]string{"meetings", "images", "add", "sess-1", imgPath, "--at-ms", "12500", "--caption", "架构图"})
	if err != nil {
		t.Fatalf("images add failed: %v", err)
	}
	if addImg.method != http.MethodPost || addImg.path != "/cli/sessions/sess-1/images" {
		t.Fatalf("unexpected images add: %s %s", addImg.method, addImg.path)
	}

	// Missing image path must report "image file", never "audio file" (R3-F09)
	_, missingImgErr := parse([]string{"meetings", "images", "add", "sess-1", filepath.Join(dir, "missing.png")})
	if missingImgErr == nil || !strings.Contains(missingImgErr.Error(), "image file") || strings.Contains(missingImgErr.Error(), "audio file") {
		t.Fatalf("expected image file error message, got %v", missingImgErr)
	}

	// Update & remove image
	updImg, err := parse([]string{"meetings", "images", "update", "sess-1", "img-1", "--caption", "更新说明"})
	if err != nil || updImg.method != http.MethodPatch || updImg.path != "/cli/sessions/sess-1/images/img-1" {
		t.Fatalf("unexpected images update: %+v, err=%v", updImg, err)
	}
	remImg, err := parse([]string{"meetings", "images", "remove", "sess-1", "img-1"})
	if err != nil || remImg.method != http.MethodDelete || remImg.path != "/cli/sessions/sess-1/images/img-1" {
		t.Fatalf("unexpected images remove: %+v, err=%v", remImg, err)
	}

	// Apply meeting via stdin
	applyCmd, err := parseWithStdin([]string{
		"meetings", "apply", "sess-1", "--stdin", "--merge-summary", "--force",
	}, strings.NewReader(`{"title":"新标题","tags":["标签1"],"postProcess":{"summary":"摘要"},"mindMap":{"markdown":"# 导图"}}`))
	if err != nil {
		t.Fatalf("meetings apply failed: %v", err)
	}
	if applyCmd.method != http.MethodPost || applyCmd.path != "/cli/sessions/sess-1/apply" {
		t.Fatalf("unexpected apply: %s %s", applyCmd.method, applyCmd.path)
	}

	// Tags & topics create
	tagCmd, err := parse([]string{"tags", "create", "架构", "--color", "purple"})
	if err != nil || tagCmd.method != http.MethodPost || tagCmd.path != "/cli/tags" {
		t.Fatalf("unexpected tags create: %+v, err=%v", tagCmd, err)
	}
	topicCmd, err := parse([]string{"topics", "create", "产品周会", "--emoji", "📌", "--description", "每周同步"})
	if err != nil || topicCmd.method != http.MethodPost || topicCmd.path != "/cli/topics" {
		t.Fatalf("unexpected topics create: %+v, err=%v", topicCmd, err)
	}
}

func TestExecuteMindMapShowRawExportAndCodedExitCodes(t *testing.T) {
	pngBytes := []byte{137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/sessions/sess-1/summary":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"sessionId":"sess-1","currentInputFingerprint":"fp-1","mindMap":{"markdown":"# 根\n## 子项","title":"导图"}}`))
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/sessions/empty/summary":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"sessionId":"empty"}`))
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/cli/sessions/sess-1/mindmap/export":
			w.Header().Set("Content-Type", "image/png")
			_, _ = w.Write(pngBytes)
		case r.Method == http.MethodPut && r.URL.Path == "/api/v1/cli/sessions/sess-1/mindmap":
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusConflict)
			_, _ = w.Write([]byte(`{"code":"DRAFT_CONFLICT","error":"存在未保存草稿","remediation":"请加 --force"}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(srv.Close)

	conn := localConnection{base: srv.URL, transport: &http.Transport{}}

	// mindmap show --raw
	var rawOut bytes.Buffer
	rawCmd, err := parse([]string{"meetings", "mindmap", "show", "sess-1", "--raw"})
	if err != nil {
		t.Fatal(err)
	}
	if err := executeCommand(rawCmd, conn, &rawOut); err != nil {
		t.Fatalf("mindmap show --raw failed: %v", err)
	}
	if rawOut.String() != "# 根\n## 子项\n" {
		t.Fatalf("unexpected raw mindmap: %q", rawOut.String())
	}

	// mindmap show --raw when empty -> exit 5 MINDMAP_NOT_FOUND
	emptyCmd, err := parse([]string{"meetings", "mindmap", "show", "empty", "--raw"})
	if err != nil {
		t.Fatal(err)
	}
	err = executeCommand(emptyCmd, conn, &bytes.Buffer{})
	var ce *cliError
	if !errors.As(err, &ce) || ce.code != "MINDMAP_NOT_FOUND" || ce.exitCode != 5 {
		t.Fatalf("expected MINDMAP_NOT_FOUND exit 5, got %v", err)
	}

	// mindmap export png to file
	outFile := filepath.Join(t.TempDir(), "map.png")
	expCmd, err := parse([]string{"meetings", "mindmap", "export", "sess-1", "--format", "png", "--output", outFile})
	if err != nil {
		t.Fatal(err)
	}
	if err := executeCommand(expCmd, conn, &bytes.Buffer{}); err != nil {
		t.Fatalf("mindmap export png failed: %v", err)
	}
	written, err := os.ReadFile(outFile)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(written, pngBytes) {
		t.Fatalf("exported png bytes mismatch")
	}

	// DRAFT_CONFLICT -> exit 5
	draftCmd, err := parse([]string{"meetings", "mindmap", "set", "sess-1", "--markdown", "# 根"})
	if err != nil {
		t.Fatal(err)
	}
	err = executeCommand(draftCmd, conn, &bytes.Buffer{})
	if !errors.As(err, &ce) || ce.code != "DRAFT_CONFLICT" || ce.exitCode != 5 {
		t.Fatalf("expected DRAFT_CONFLICT exit 5, got %v", err)
	}

	// Write timeout must return WRITE_RESULT_UNKNOWN (exit 5), not LIBRARY_UNAVAILABLE
	release := make(chan struct{})
	slowSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-release:
		case <-r.Context().Done():
		}
	}))
	t.Cleanup(func() {
		close(release)
		slowSrv.Close()
	})
	slowConn := localConnection{base: slowSrv.URL, transport: &http.Transport{}}
	timeoutCmd, err := parse([]string{"meetings", "update", "sess-1", "--title", "超时测试"})
	if err != nil {
		t.Fatal(err)
	}
	timeoutCmd.timeout = 50_000_000 // 50ms
	err = executeCommand(timeoutCmd, slowConn, &bytes.Buffer{})
	if !errors.As(err, &ce) || ce.code != "WRITE_RESULT_UNKNOWN" || ce.exitCode != 5 {
		t.Fatalf("expected WRITE_RESULT_UNKNOWN exit 5 on write timeout, got %v", err)
	}
}

func TestImagesAtMsDecimalParsingConsistent(t *testing.T) {
	imgPath := filepath.Join(t.TempDir(), "diagram.png")
	if err := os.WriteFile(imgPath, []byte{0x89, 'P', 'N', 'G'}, 0o644); err != nil {
		t.Fatal(err)
	}

	cases := []struct {
		raw  string
		want int64
	}{
		{"0", 0},
		{"01000", 1000},
		{"08000", 8000},
		{"12345", 12345},
	}

	for _, tc := range cases {
		addCmd, err := parse([]string{"meetings", "images", "add", "sess-1", imgPath, "--at-ms", tc.raw})
		if err != nil {
			t.Fatalf("images add --at-ms %s unexpected error: %v", tc.raw, err)
		}
		var addPayload map[string]any
		if err := json.Unmarshal(addCmd.body, &addPayload); err != nil {
			t.Fatal(err)
		}
		if got := int64(addPayload["atMs"].(float64)); got != tc.want {
			t.Fatalf("images add --at-ms %s: got %d, want %d", tc.raw, got, tc.want)
		}

		updCmd, err := parse([]string{"meetings", "images", "update", "sess-1", "img-1", "--at-ms", tc.raw})
		if err != nil {
			t.Fatalf("images update --at-ms %s unexpected error: %v", tc.raw, err)
		}
		var updPayload map[string]any
		if err := json.Unmarshal(updCmd.body, &updPayload); err != nil {
			t.Fatal(err)
		}
		if got := int64(updPayload["atMs"].(float64)); got != tc.want {
			t.Fatalf("images update --at-ms %s: got %d, want %d", tc.raw, got, tc.want)
		}
	}

	for _, bad := range []string{"-1", "0x10", "abc"} {
		if _, err := parse([]string{"meetings", "images", "add", "sess-1", imgPath, "--at-ms", bad}); err == nil {
			t.Fatalf("images add --at-ms %s expected error, got nil", bad)
		}
		if _, err := parse([]string{"meetings", "images", "update", "sess-1", "img-1", "--at-ms", bad}); err == nil {
			t.Fatalf("images update --at-ms %s expected error, got nil", bad)
		}
	}
}
