package main

import (
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"
)

const maxCliWriteInputBytes = 1024 * 1024 // 1 MiB

type multiStringFlag []string

func (m *multiStringFlag) String() string {
	return strings.Join(*m, ",")
}

func (m *multiStringFlag) Set(value string) error {
	*m = append(*m, value)
	return nil
}

func validateIDArg(raw, label string) (string, error) {
	id := strings.TrimSpace(raw)
	if id == "" || strings.HasPrefix(id, "--") || id == "." || id == ".." {
		return "", &cliError{code: "INVALID_ARGUMENT", message: fmt.Sprintf("a valid %s is required", label), exitCode: 2}
	}
	return id, nil
}

func readLimitedBytes(r io.Reader, limit int64, sourceDesc string) ([]byte, error) {
	data, err := io.ReadAll(io.LimitReader(r, limit+1))
	if err != nil {
		return nil, &cliError{code: "FILE_UNREADABLE", message: fmt.Sprintf("failed to read %s: %v", sourceDesc, err), exitCode: 2}
	}
	if int64(len(data)) > limit {
		return nil, &cliError{code: "FILE_TOO_LARGE", message: fmt.Sprintf("%s exceeds %d KiB limit", sourceDesc, limit/1024), exitCode: 2}
	}
	return data, nil
}

func readInputFileOrStdin(filePath string, useStdin bool, stdin io.Reader) ([]byte, error) {
	if filePath != "" && useStdin {
		return nil, &cliError{code: "INVALID_ARGUMENT", message: "cannot specify both --file and --stdin", exitCode: 2}
	}
	if useStdin {
		if stdin == nil {
			stdin = os.Stdin
		}
		return readLimitedBytes(stdin, maxCliWriteInputBytes, "stdin")
	}
	if filePath == "" {
		return nil, nil
	}
	f, err := os.Open(filePath)
	if err != nil {
		if os.IsPermission(err) {
			return nil, &cliError{code: "FILE_UNREADABLE", message: fmt.Sprintf("cannot read file %s: permission denied", filePath), exitCode: 2}
		}
		return nil, &cliError{code: "INVALID_FILE", message: fmt.Sprintf("cannot open file %s: %v", filePath, err), exitCode: 2}
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() {
		return nil, &cliError{code: "INVALID_FILE", message: fmt.Sprintf("path must point to a regular file: %s", filePath), exitCode: 2}
	}
	return readLimitedBytes(f, maxCliWriteInputBytes, filePath)
}

func parseJSONObject(raw []byte, label string) (map[string]any, error) {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" {
		return nil, &cliError{code: "INVALID_ARGUMENT", message: fmt.Sprintf("%s JSON input is empty", label), exitCode: 2}
	}
	var parsed map[string]any
	if err := json.Unmarshal([]byte(trimmed), &parsed); err != nil {
		return nil, &cliError{code: "INVALID_ARGUMENT", message: fmt.Sprintf("invalid %s JSON: %v", label, err), exitCode: 2}
	}
	if parsed == nil {
		return nil, &cliError{code: "INVALID_ARGUMENT", message: fmt.Sprintf("%s JSON must be an object", label), exitCode: 2}
	}
	return parsed, nil
}

func splitTagValues(values []string) []string {
	var out []string
	for _, entry := range values {
		for _, part := range strings.Split(entry, ",") {
			if trimmed := strings.TrimSpace(part); trimmed != "" {
				out = append(out, trimmed)
			}
		}
	}
	return out
}

func parseTagsCommand(args []string) (command, error) {
	c := command{method: http.MethodGet, path: "/tags", query: url.Values{}, timeout: 15 * time.Second}
	if len(args) > 0 && args[0] == "create" {
		rest := args[1:]
		if len(rest) == 0 || strings.TrimSpace(rest[0]) == "" || strings.HasPrefix(rest[0], "--") {
			return c, &cliError{code: "INVALID_ARGUMENT", message: "tag name is required: delive tags create NAME [--color COLOR]", exitCode: 2}
		}
		name := strings.TrimSpace(rest[0])
		flags := flag.NewFlagSet("tags create", flag.ContinueOnError)
		flags.SetOutput(io.Discard)
		color := flags.String("color", "", "tag color")
		flags.Bool("json", true, "JSON output")
		if err := flags.Parse(rest[1:]); err != nil {
			return c, &cliError{code: "INVALID_ARGUMENT", message: err.Error(), exitCode: 2}
		}
		if flags.NArg() != 0 {
			return c, &cliError{code: "INVALID_ARGUMENT", message: "unexpected argument in tags create", exitCode: 2}
		}
		payload := map[string]any{"name": name}
		if strings.TrimSpace(*color) != "" {
			payload["color"] = strings.TrimSpace(*color)
		}
		body, err := json.Marshal(payload)
		if err != nil {
			return c, &cliError{code: "INTERNAL_ERROR", message: err.Error(), exitCode: 1}
		}
		c.method = http.MethodPost
		c.path = "/cli/tags"
		c.body = body
		return c, nil
	}
	flags := flag.NewFlagSet("tags", flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	flags.Bool("json", true, "JSON output")
	if err := flags.Parse(args); err != nil {
		return c, &cliError{code: "INVALID_ARGUMENT", message: err.Error(), exitCode: 2}
	}
	if flags.NArg() != 0 {
		return c, &cliError{code: "INVALID_ARGUMENT", message: "unexpected argument; see delive --help", exitCode: 2}
	}
	return c, nil
}

func parseTopicsCommand(args []string) (command, error) {
	c := command{method: http.MethodGet, path: "/topics", query: url.Values{}, timeout: 15 * time.Second}
	if len(args) > 0 && args[0] == "create" {
		rest := args[1:]
		if len(rest) == 0 || strings.TrimSpace(rest[0]) == "" || strings.HasPrefix(rest[0], "--") {
			return c, &cliError{code: "INVALID_ARGUMENT", message: "topic name is required: delive topics create NAME [--emoji EMOJI] [--description TEXT]", exitCode: 2}
		}
		name := strings.TrimSpace(rest[0])
		flags := flag.NewFlagSet("topics create", flag.ContinueOnError)
		flags.SetOutput(io.Discard)
		emoji := flags.String("emoji", "", "topic emoji")
		description := flags.String("description", "", "topic description")
		flags.Bool("json", true, "JSON output")
		if err := flags.Parse(rest[1:]); err != nil {
			return c, &cliError{code: "INVALID_ARGUMENT", message: err.Error(), exitCode: 2}
		}
		if flags.NArg() != 0 {
			return c, &cliError{code: "INVALID_ARGUMENT", message: "unexpected argument in topics create", exitCode: 2}
		}
		payload := map[string]any{"name": name}
		if strings.TrimSpace(*emoji) != "" {
			payload["emoji"] = strings.TrimSpace(*emoji)
		}
		if strings.TrimSpace(*description) != "" {
			payload["description"] = strings.TrimSpace(*description)
		}
		body, err := json.Marshal(payload)
		if err != nil {
			return c, &cliError{code: "INTERNAL_ERROR", message: err.Error(), exitCode: 1}
		}
		c.method = http.MethodPost
		c.path = "/cli/topics"
		c.body = body
		return c, nil
	}
	flags := flag.NewFlagSet("topics", flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	flags.Bool("json", true, "JSON output")
	if err := flags.Parse(args); err != nil {
		return c, &cliError{code: "INVALID_ARGUMENT", message: err.Error(), exitCode: 2}
	}
	if flags.NArg() != 0 {
		return c, &cliError{code: "INVALID_ARGUMENT", message: "unexpected argument; see delive --help", exitCode: 2}
	}
	return c, nil
}

func parseMeetingsUpdate(args []string) (command, error) {
	c := command{method: http.MethodPatch, query: url.Values{}, timeout: 30 * time.Second}
	if len(args) == 0 {
		return c, &cliError{code: "INVALID_ARGUMENT", message: "a meeting ID is required", exitCode: 2}
	}
	id, err := validateIDArg(args[0], "meeting ID")
	if err != nil {
		return c, err
	}
	flags := flag.NewFlagSet("meetings update", flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	title := flags.String("title", "", "new meeting title")
	topic := flags.String("topic", "", "topic ID or name")
	clearTopic := flags.Bool("clear-topic", false, "clear assigned topic")
	clearTags := flags.Bool("clear-tags", false, "clear all tags")
	noCreateTags := flags.Bool("no-create-tags", false, "fail instead of auto-creating missing tags")
	var tagsFlag, addTagFlag, removeTagFlag multiStringFlag
	flags.Var(&tagsFlag, "tags", "replace tags (comma-separated or repeatable)")
	flags.Var(&addTagFlag, "add-tag", "add a tag (repeatable)")
	flags.Var(&removeTagFlag, "remove-tag", "remove a tag (repeatable)")
	flags.Bool("json", true, "JSON output")
	if err := flags.Parse(args[1:]); err != nil {
		return c, &cliError{code: "INVALID_ARGUMENT", message: err.Error(), exitCode: 2}
	}
	if flags.NArg() != 0 {
		return c, &cliError{code: "INVALID_ARGUMENT", message: "unexpected argument in meetings update", exitCode: 2}
	}

	seen := map[string]bool{}
	flags.Visit(func(f *flag.Flag) { seen[f.Name] = true })

	if seen["topic"] && *clearTopic {
		return c, &cliError{code: "INVALID_ARGUMENT", message: "cannot specify both --topic and --clear-topic", exitCode: 2}
	}
	if *clearTags && (seen["tags"] || seen["add-tag"] || seen["remove-tag"]) {
		return c, &cliError{code: "INVALID_ARGUMENT", message: "--clear-tags cannot be combined with --tags, --add-tag, or --remove-tag", exitCode: 2}
	}
	if seen["tags"] && (seen["add-tag"] || seen["remove-tag"]) {
		return c, &cliError{code: "INVALID_ARGUMENT", message: "--tags cannot be combined with --add-tag or --remove-tag", exitCode: 2}
	}

	payload := map[string]any{}
	if seen["title"] {
		payload["title"] = *title
	}
	if *clearTopic {
		payload["topic"] = nil
	} else if seen["topic"] {
		payload["topic"] = *topic
	}
	if *clearTags {
		payload["tags"] = []string{}
	} else if seen["tags"] {
		payload["tags"] = splitTagValues(tagsFlag)
	}
	if seen["add-tag"] {
		payload["addTags"] = splitTagValues(addTagFlag)
	}
	if seen["remove-tag"] {
		payload["removeTags"] = splitTagValues(removeTagFlag)
	}
	if *noCreateTags {
		payload["createMissingTags"] = false
	}
	if len(payload) == 0 || (len(payload) == 1 && *noCreateTags) {
		return c, &cliError{code: "INVALID_ARGUMENT", message: "specify at least one update flag (--title, --topic, --clear-topic, --tags, --clear-tags, --add-tag, --remove-tag)", exitCode: 2}
	}

	body, err := json.Marshal(payload)
	if err != nil {
		return c, &cliError{code: "INTERNAL_ERROR", message: err.Error(), exitCode: 1}
	}
	c.path = "/cli/sessions/" + url.PathEscape(id)
	c.body = body
	return c, nil
}

func parseMeetingsSummary(args []string, stdin io.Reader) (command, error) {
	c := command{method: http.MethodGet, query: url.Values{}, timeout: 30 * time.Second}
	if len(args) == 0 {
		return c, &cliError{code: "INVALID_ARGUMENT", message: "a meeting ID or subcommand (set|clear) is required", exitCode: 2}
	}

	switch args[0] {
	case "set":
		rest := args[1:]
		if len(rest) == 0 {
			return c, &cliError{code: "INVALID_ARGUMENT", message: "a meeting ID is required for summary set", exitCode: 2}
		}
		id, err := validateIDArg(rest[0], "meeting ID")
		if err != nil {
			return c, err
		}
		flags := flag.NewFlagSet("meetings summary set", flag.ContinueOnError)
		flags.SetOutput(io.Discard)
		filePath := flags.String("file", "", "path to JSON summary payload")
		useStdin := flags.Bool("stdin", false, "read JSON summary payload from stdin")
		summaryText := flags.String("summary", "", "markdown summary text")
		summaryFile := flags.String("summary-file", "", "path to markdown summary file")
		titleSuggestion := flags.String("title-suggestion", "", "suggested meeting title")
		sourceModel := flags.String("source-model", "", "source model or agent identifier")
		merge := flags.Bool("merge", false, "merge with existing summary fields")
		ifMatch := flags.String("if-match-fingerprint", "", "expected currentInputFingerprint")
		var actionItems, keywords, tagSuggestions, imageIds multiStringFlag
		flags.Var(&actionItems, "action-item", "action item (repeatable)")
		flags.Var(&keywords, "keyword", "keyword (repeatable)")
		flags.Var(&tagSuggestions, "tag-suggestion", "suggested tag (repeatable)")
		flags.Var(&imageIds, "image-id", "referenced image ID (repeatable)")
		flags.Bool("json", true, "JSON output")
		if err := flags.Parse(rest[1:]); err != nil {
			return c, &cliError{code: "INVALID_ARGUMENT", message: err.Error(), exitCode: 2}
		}
		if flags.NArg() != 0 {
			return c, &cliError{code: "INVALID_ARGUMENT", message: "unexpected argument in meetings summary set", exitCode: 2}
		}
		seen := map[string]bool{}
		flags.Visit(func(f *flag.Flag) { seen[f.Name] = true })

		if seen["summary"] && seen["summary-file"] {
			return c, &cliError{code: "INVALID_ARGUMENT", message: "cannot specify both --summary and --summary-file", exitCode: 2}
		}

		payload := map[string]any{}
		if *filePath != "" || *useStdin {
			raw, err := readInputFileOrStdin(*filePath, *useStdin, stdin)
			if err != nil {
				return c, err
			}
			payload, err = parseJSONObject(raw, "summary")
			if err != nil {
				return c, err
			}
		}

		if seen["summary-file"] {
			rawMd, err := readInputFileOrStdin(*summaryFile, false, nil)
			if err != nil {
				return c, err
			}
			payload["summary"] = string(rawMd)
		} else if seen["summary"] {
			payload["summary"] = *summaryText
		}
		if seen["action-item"] {
			payload["actionItems"] = []string(actionItems)
		}
		if seen["keyword"] {
			payload["keywords"] = splitTagValues(keywords)
		}
		if seen["title-suggestion"] {
			payload["titleSuggestion"] = *titleSuggestion
		}
		if seen["tag-suggestion"] {
			payload["tagSuggestions"] = splitTagValues(tagSuggestions)
		}
		if seen["image-id"] {
			payload["imageIds"] = splitTagValues(imageIds)
		}
		if seen["source-model"] {
			payload["model"] = *sourceModel
		}
		if *merge {
			payload["merge"] = true
		}
		if seen["if-match-fingerprint"] {
			payload["ifMatchFingerprint"] = strings.TrimSpace(*ifMatch)
		}
		if len(payload) == 0 {
			return c, &cliError{code: "INVALID_ARGUMENT", message: "provide summary content via --file, --stdin, --summary, --summary-file, --action-item, or --keyword", exitCode: 2}
		}

		body, err := json.Marshal(payload)
		if err != nil {
			return c, &cliError{code: "INTERNAL_ERROR", message: err.Error(), exitCode: 1}
		}
		c.method = http.MethodPut
		c.path = "/cli/sessions/" + url.PathEscape(id) + "/summary"
		c.body = body
		return c, nil

	case "clear":
		rest := args[1:]
		if len(rest) == 0 {
			return c, &cliError{code: "INVALID_ARGUMENT", message: "a meeting ID is required for summary clear", exitCode: 2}
		}
		id, err := validateIDArg(rest[0], "meeting ID")
		if err != nil {
			return c, err
		}
		flags := flag.NewFlagSet("meetings summary clear", flag.ContinueOnError)
		flags.SetOutput(io.Discard)
		ifMatch := flags.String("if-match-fingerprint", "", "expected currentInputFingerprint")
		flags.Bool("json", true, "JSON output")
		if err := flags.Parse(rest[1:]); err != nil {
			return c, &cliError{code: "INVALID_ARGUMENT", message: err.Error(), exitCode: 2}
		}
		if flags.NArg() != 0 {
			return c, &cliError{code: "INVALID_ARGUMENT", message: "unexpected argument in meetings summary clear", exitCode: 2}
		}
		seen := map[string]bool{}
		flags.Visit(func(f *flag.Flag) { seen[f.Name] = true })
		if seen["if-match-fingerprint"] {
			trimmedFp := strings.TrimSpace(*ifMatch)
			if trimmedFp == "" {
				return c, &cliError{code: "INVALID_ARGUMENT", message: "--if-match-fingerprint cannot be empty", exitCode: 2}
			}
			c.query.Set("ifMatchFingerprint", trimmedFp)
		}
		c.method = http.MethodDelete
		c.path = "/cli/sessions/" + url.PathEscape(id) + "/summary"
		return c, nil

	case "show":
		args = args[1:]
		if len(args) == 0 {
			return c, &cliError{code: "INVALID_ARGUMENT", message: "a meeting ID is required", exitCode: 2}
		}
	}

	id, err := validateIDArg(args[0], "meeting ID")
	if err != nil {
		return c, err
	}
	flags := flag.NewFlagSet("meetings summary", flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	flags.Bool("json", true, "JSON output")
	if err := flags.Parse(args[1:]); err != nil {
		return c, &cliError{code: "INVALID_ARGUMENT", message: err.Error(), exitCode: 2}
	}
	if flags.NArg() != 0 {
		return c, &cliError{code: "INVALID_ARGUMENT", message: "unexpected argument in meetings summary", exitCode: 2}
	}
	c.path = "/sessions/" + url.PathEscape(id) + "/summary"
	c.timeout = 15 * time.Second
	return c, nil
}

func parseMeetingsMindMap(args []string, stdin io.Reader) (command, error) {
	c := command{method: http.MethodGet, query: url.Values{}, timeout: 30 * time.Second}
	if len(args) == 0 {
		return c, &cliError{code: "INVALID_ARGUMENT", message: "mindmap subcommand required: show|set|clear|export", exitCode: 2}
	}
	sub, rest := args[0], args[1:]
	switch sub {
	case "show":
		if len(rest) == 0 {
			return c, &cliError{code: "INVALID_ARGUMENT", message: "a meeting ID is required for mindmap show", exitCode: 2}
		}
		id, err := validateIDArg(rest[0], "meeting ID")
		if err != nil {
			return c, err
		}
		flags := flag.NewFlagSet("meetings mindmap show", flag.ContinueOnError)
		flags.SetOutput(io.Discard)
		raw := flags.Bool("raw", false, "output raw Markmap Markdown")
		flags.Bool("json", true, "JSON output")
		if err := flags.Parse(rest[1:]); err != nil {
			return c, &cliError{code: "INVALID_ARGUMENT", message: err.Error(), exitCode: 2}
		}
		if flags.NArg() != 0 {
			return c, &cliError{code: "INVALID_ARGUMENT", message: "unexpected argument in meetings mindmap show", exitCode: 2}
		}
		c.path = "/sessions/" + url.PathEscape(id) + "/summary"
		if *raw {
			c.rawMindMap = true
		} else {
			c.field = "mindMap"
		}
		c.timeout = 15 * time.Second
		return c, nil

	case "set":
		if len(rest) == 0 {
			return c, &cliError{code: "INVALID_ARGUMENT", message: "a meeting ID is required for mindmap set", exitCode: 2}
		}
		id, err := validateIDArg(rest[0], "meeting ID")
		if err != nil {
			return c, err
		}
		flags := flag.NewFlagSet("meetings mindmap set", flag.ContinueOnError)
		flags.SetOutput(io.Discard)
		filePath := flags.String("file", "", "path to Markmap Markdown file")
		useStdin := flags.Bool("stdin", false, "read Markmap Markdown from stdin")
		inlineMd := flags.String("markdown", "", "inline Markmap Markdown text")
		title := flags.String("title", "", "mind map title")
		sourceModel := flags.String("source-model", "", "source model or agent identifier")
		force := flags.Bool("force", false, "overwrite unsaved desktop draft if present")
		ifMatch := flags.String("if-match-fingerprint", "", "expected currentInputFingerprint")
		var imageIds multiStringFlag
		flags.Var(&imageIds, "image-id", "referenced image ID (repeatable)")
		flags.Bool("json", true, "JSON output")
		if err := flags.Parse(rest[1:]); err != nil {
			return c, &cliError{code: "INVALID_ARGUMENT", message: err.Error(), exitCode: 2}
		}
		if flags.NArg() != 0 {
			return c, &cliError{code: "INVALID_ARGUMENT", message: "unexpected argument in meetings mindmap set", exitCode: 2}
		}
		seen := map[string]bool{}
		flags.Visit(func(f *flag.Flag) { seen[f.Name] = true })

		sources := 0
		if *filePath != "" {
			sources++
		}
		if *useStdin {
			sources++
		}
		if seen["markdown"] {
			sources++
		}
		if sources == 0 {
			return c, &cliError{code: "INVALID_ARGUMENT", message: "provide mind map markdown via --file, --stdin, or --markdown", exitCode: 2}
		}
		if sources > 1 {
			return c, &cliError{code: "INVALID_ARGUMENT", message: "specify only one of --file, --stdin, or --markdown", exitCode: 2}
		}

		var markdown string
		if seen["markdown"] {
			markdown = *inlineMd
		} else {
			raw, err := readInputFileOrStdin(*filePath, *useStdin, stdin)
			if err != nil {
				return c, err
			}
			markdown = string(raw)
		}
		if strings.TrimSpace(markdown) == "" {
			return c, &cliError{code: "INVALID_MINDMAP", message: "mind map markdown cannot be empty", exitCode: 2}
		}

		payload := map[string]any{"markdown": markdown}
		if seen["title"] {
			payload["title"] = *title
		}
		if seen["source-model"] {
			payload["model"] = *sourceModel
		}
		if seen["image-id"] {
			payload["imageIds"] = splitTagValues(imageIds)
		}
		if *force {
			payload["force"] = true
		}
		if seen["if-match-fingerprint"] {
			payload["ifMatchFingerprint"] = strings.TrimSpace(*ifMatch)
		}

		body, err := json.Marshal(payload)
		if err != nil {
			return c, &cliError{code: "INTERNAL_ERROR", message: err.Error(), exitCode: 1}
		}
		c.method = http.MethodPut
		c.path = "/cli/sessions/" + url.PathEscape(id) + "/mindmap"
		c.body = body
		return c, nil

	case "clear":
		if len(rest) == 0 {
			return c, &cliError{code: "INVALID_ARGUMENT", message: "a meeting ID is required for mindmap clear", exitCode: 2}
		}
		id, err := validateIDArg(rest[0], "meeting ID")
		if err != nil {
			return c, err
		}
		flags := flag.NewFlagSet("meetings mindmap clear", flag.ContinueOnError)
		flags.SetOutput(io.Discard)
		force := flags.Bool("force", false, "overwrite unsaved desktop draft if present")
		ifMatch := flags.String("if-match-fingerprint", "", "expected currentInputFingerprint")
		flags.Bool("json", true, "JSON output")
		if err := flags.Parse(rest[1:]); err != nil {
			return c, &cliError{code: "INVALID_ARGUMENT", message: err.Error(), exitCode: 2}
		}
		if flags.NArg() != 0 {
			return c, &cliError{code: "INVALID_ARGUMENT", message: "unexpected argument in meetings mindmap clear", exitCode: 2}
		}
		seen := map[string]bool{}
		flags.Visit(func(f *flag.Flag) { seen[f.Name] = true })
		if *force {
			c.query.Set("force", "true")
		}
		if seen["if-match-fingerprint"] {
			trimmedFp := strings.TrimSpace(*ifMatch)
			if trimmedFp == "" {
				return c, &cliError{code: "INVALID_ARGUMENT", message: "--if-match-fingerprint cannot be empty", exitCode: 2}
			}
			c.query.Set("ifMatchFingerprint", trimmedFp)
		}
		c.method = http.MethodDelete
		c.path = "/cli/sessions/" + url.PathEscape(id) + "/mindmap"
		return c, nil

	case "export":
		if len(rest) == 0 {
			return c, &cliError{code: "INVALID_ARGUMENT", message: "a meeting ID is required for mindmap export", exitCode: 2}
		}
		id, err := validateIDArg(rest[0], "meeting ID")
		if err != nil {
			return c, err
		}
		flags := flag.NewFlagSet("meetings mindmap export", flag.ContinueOnError)
		flags.SetOutput(io.Discard)
		format := flags.String("format", "md", "export format: md|svg|png")
		flags.StringVar(&c.output, "output", "", "new output file")
		if err := flags.Parse(rest[1:]); err != nil {
			return c, &cliError{code: "INVALID_ARGUMENT", message: err.Error(), exitCode: 2}
		}
		if flags.NArg() != 0 {
			return c, &cliError{code: "INVALID_ARGUMENT", message: "unexpected argument in meetings mindmap export", exitCode: 2}
		}
		fmtLower := strings.ToLower(strings.TrimSpace(*format))
		if fmtLower != "md" && fmtLower != "svg" && fmtLower != "png" {
			return c, &cliError{code: "INVALID_ARGUMENT", message: "mindmap export --format must be md, svg, or png", exitCode: 2}
		}
		c.export = true
		c.path = "/cli/sessions/" + url.PathEscape(id) + "/mindmap/export"
		c.query.Set("format", fmtLower)
		c.timeout = 50 * time.Second
		return c, nil

	default:
		return c, &cliError{code: "INVALID_ARGUMENT", message: fmt.Sprintf("unknown mindmap subcommand %q (use show|set|clear|export)", sub), exitCode: 2}
	}
}

func parseNonNegativeMs(raw string) (int64, error) {
	n, err := strconv.ParseInt(strings.TrimSpace(raw), 10, 64)
	if err != nil || n < 0 {
		return 0, errors.New("--at-ms must be a non-negative decimal integer")
	}
	return n, nil
}

func parseMeetingsImages(args []string) (command, error) {
	c := command{method: http.MethodGet, query: url.Values{}, timeout: 45 * time.Second}
	if len(args) == 0 {
		return c, &cliError{code: "INVALID_ARGUMENT", message: "a meeting ID or subcommand (add|update|remove) is required", exitCode: 2}
	}

	switch args[0] {
	case "add":
		rest := args[1:]
		if len(rest) < 2 {
			return c, &cliError{code: "INVALID_ARGUMENT", message: "usage: delive meetings images add ID FILE [--at-ms MS] [--caption TEXT]", exitCode: 2}
		}
		id, err := validateIDArg(rest[0], "meeting ID")
		if err != nil {
			return c, err
		}
		flags := flag.NewFlagSet("meetings images add", flag.ContinueOnError)
		flags.SetOutput(io.Discard)
		var atMs int64
		var caption string
		flags.Func("at-ms", "timestamp in milliseconds", func(s string) error {
			n, parseErr := parseNonNegativeMs(s)
			if parseErr != nil {
				return parseErr
			}
			atMs = n
			return nil
		})
		flags.StringVar(&caption, "caption", "", "image caption")
		flags.Bool("json", true, "JSON output")

		var positional []string
		var flagArgs []string
		endOfFlags := false
		for i := 1; i < len(rest); i++ {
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
				if arg == "--at-ms" || arg == "-at-ms" || arg == "--caption" || arg == "-caption" {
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
		if flags.NArg() != 0 || len(positional) != 1 {
			return c, &cliError{code: "INVALID_ARGUMENT", message: "usage: delive meetings images add ID FILE [--at-ms MS] [--caption TEXT]", exitCode: 2}
		}
		if atMs < 0 {
			return c, &cliError{code: "INVALID_ARGUMENT", message: "--at-ms must be >= 0", exitCode: 2}
		}
		absPath, err := resolveImageFilePath(positional[0])
		if err != nil {
			return c, err
		}
		payload := map[string]any{
			"filePath": absPath,
			"atMs":     atMs,
			"caption":  caption,
		}
		body, err := json.Marshal(payload)
		if err != nil {
			return c, &cliError{code: "INTERNAL_ERROR", message: err.Error(), exitCode: 1}
		}
		c.method = http.MethodPost
		c.path = "/cli/sessions/" + url.PathEscape(id) + "/images"
		c.body = body
		return c, nil

	case "update":
		rest := args[1:]
		if len(rest) < 2 {
			return c, &cliError{code: "INVALID_ARGUMENT", message: "usage: delive meetings images update ID IMAGE_ID [--at-ms MS] [--caption TEXT]", exitCode: 2}
		}
		id, err := validateIDArg(rest[0], "meeting ID")
		if err != nil {
			return c, err
		}
		imageID, err := validateIDArg(rest[1], "image ID")
		if err != nil {
			return c, err
		}
		flags := flag.NewFlagSet("meetings images update", flag.ContinueOnError)
		flags.SetOutput(io.Discard)
		var atMs int64
		var caption string
		flags.Func("at-ms", "timestamp in milliseconds", func(s string) error {
			n, parseErr := parseNonNegativeMs(s)
			if parseErr != nil {
				return parseErr
			}
			atMs = n
			return nil
		})
		flags.StringVar(&caption, "caption", "", "image caption")
		flags.Bool("json", true, "JSON output")
		if err := flags.Parse(rest[2:]); err != nil {
			return c, &cliError{code: "INVALID_ARGUMENT", message: err.Error(), exitCode: 2}
		}
		if flags.NArg() != 0 {
			return c, &cliError{code: "INVALID_ARGUMENT", message: "unexpected argument in meetings images update", exitCode: 2}
		}
		seen := map[string]bool{}
		flags.Visit(func(f *flag.Flag) { seen[f.Name] = true })
		payload := map[string]any{}
		if seen["at-ms"] {
			payload["atMs"] = atMs
		}
		if seen["caption"] {
			payload["caption"] = caption
		}
		if len(payload) == 0 {
			return c, &cliError{code: "INVALID_ARGUMENT", message: "specify at least one of --at-ms or --caption", exitCode: 2}
		}
		body, err := json.Marshal(payload)
		if err != nil {
			return c, &cliError{code: "INTERNAL_ERROR", message: err.Error(), exitCode: 1}
		}
		c.method = http.MethodPatch
		c.path = "/cli/sessions/" + url.PathEscape(id) + "/images/" + url.PathEscape(imageID)
		c.body = body
		return c, nil

	case "remove":
		rest := args[1:]
		if len(rest) < 2 {
			return c, &cliError{code: "INVALID_ARGUMENT", message: "usage: delive meetings images remove ID IMAGE_ID", exitCode: 2}
		}
		id, err := validateIDArg(rest[0], "meeting ID")
		if err != nil {
			return c, err
		}
		imageID, err := validateIDArg(rest[1], "image ID")
		if err != nil {
			return c, err
		}
		flags := flag.NewFlagSet("meetings images remove", flag.ContinueOnError)
		flags.SetOutput(io.Discard)
		flags.Bool("json", true, "JSON output")
		if err := flags.Parse(rest[2:]); err != nil {
			return c, &cliError{code: "INVALID_ARGUMENT", message: err.Error(), exitCode: 2}
		}
		if flags.NArg() != 0 {
			return c, &cliError{code: "INVALID_ARGUMENT", message: "unexpected argument in meetings images remove", exitCode: 2}
		}
		c.method = http.MethodDelete
		c.path = "/cli/sessions/" + url.PathEscape(id) + "/images/" + url.PathEscape(imageID)
		return c, nil
	}

	// Default: read images manifest (existing behavior).
	id, err := validateIDArg(args[0], "meeting ID")
	if err != nil {
		return c, err
	}
	flags := flag.NewFlagSet("meetings images", flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	flags.Bool("json", true, "JSON output")
	if err := flags.Parse(args[1:]); err != nil {
		return c, &cliError{code: "INVALID_ARGUMENT", message: err.Error(), exitCode: 2}
	}
	if flags.NArg() != 0 {
		return c, &cliError{code: "INVALID_ARGUMENT", message: "unexpected argument in meetings images", exitCode: 2}
	}
	c.path = "/sessions/" + url.PathEscape(id)
	c.field = "images"
	c.timeout = 15 * time.Second
	return c, nil
}

func parseMeetingsApply(args []string, stdin io.Reader) (command, error) {
	c := command{method: http.MethodPost, query: url.Values{}, timeout: 35 * time.Second}
	if len(args) == 0 {
		return c, &cliError{code: "INVALID_ARGUMENT", message: "a meeting ID is required for meetings apply", exitCode: 2}
	}
	id, err := validateIDArg(args[0], "meeting ID")
	if err != nil {
		return c, err
	}
	flags := flag.NewFlagSet("meetings apply", flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	filePath := flags.String("file", "", "path to JSON apply payload")
	useStdin := flags.Bool("stdin", false, "read JSON apply payload from stdin")
	noCreateTags := flags.Bool("no-create-tags", false, "fail instead of auto-creating missing tags")
	mergeSummary := flags.Bool("merge-summary", false, "merge postProcess with existing summary")
	force := flags.Bool("force", false, "overwrite unsaved mind map draft if present")
	ifMatch := flags.String("if-match-fingerprint", "", "expected currentInputFingerprint")
	flags.Bool("json", true, "JSON output")
	if err := flags.Parse(args[1:]); err != nil {
		return c, &cliError{code: "INVALID_ARGUMENT", message: err.Error(), exitCode: 2}
	}
	if flags.NArg() != 0 {
		return c, &cliError{code: "INVALID_ARGUMENT", message: "unexpected argument in meetings apply", exitCode: 2}
	}
	if *filePath == "" && !*useStdin {
		return c, &cliError{code: "INVALID_ARGUMENT", message: "meetings apply requires --file JSON or --stdin", exitCode: 2}
	}
	raw, err := readInputFileOrStdin(*filePath, *useStdin, stdin)
	if err != nil {
		return c, err
	}
	payload, err := parseJSONObject(raw, "apply")
	if err != nil {
		return c, err
	}

	seen := map[string]bool{}
	flags.Visit(func(f *flag.Flag) { seen[f.Name] = true })
	if *noCreateTags {
		payload["createMissingTags"] = false
	}
	if *mergeSummary {
		payload["mergeSummary"] = true
	}
	if *force {
		payload["force"] = true
	}
	if seen["if-match-fingerprint"] {
		payload["ifMatchFingerprint"] = strings.TrimSpace(*ifMatch)
	}

	body, err := json.Marshal(payload)
	if err != nil {
		return c, &cliError{code: "INTERNAL_ERROR", message: err.Error(), exitCode: 1}
	}
	c.path = "/cli/sessions/" + url.PathEscape(id) + "/apply"
	c.body = body
	return c, nil
}
