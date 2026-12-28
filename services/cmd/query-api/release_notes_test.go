package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"testing"

	"journeyaws/services/internal/auth"
)

type fakeNotes struct{ m map[string]releaseNote }

func (f *fakeNotes) all(context.Context) ([]releaseNote, error) {
	var out []releaseNote
	for _, n := range f.m {
		out = append(out, n)
	}
	return out, nil
}
func (f *fakeNotes) put(_ context.Context, n releaseNote) error { f.m[n.Release] = n; return nil }
func (f *fakeNotes) remove(_ context.Context, r string) error   { delete(f.m, r); return nil }

func newNotesHarness(t *testing.T) (*fakeNotes, *[]string, *error, http.Handler) {
	t.Helper()
	v, _ := auth.New("secret", "", "", "")
	f := &fakeNotes{m: map[string]releaseNote{}}
	var audits []string
	var auditErr error
	s := &Server{verifier: v, log: slog.New(slog.NewTextHandler(io.Discard, nil)), notes: f}
	s.auditWrite = func(_ context.Context, actor, action, _, _, detail string) error {
		if auditErr != nil {
			return auditErr
		}
		audits = append(audits, actor+"|"+action+"|"+detail)
		return nil
	}
	return f, &audits, &auditErr, s.Routes()
}

func TestEveryoneReadsReleaseNotesButOnlyAdminsEditThem(t *testing.T) {
	f, _, _, routes := newNotesHarness(t)
	f.m["2.4.1"] = releaseNote{Release: "2.4.1", Notes: "Fixes the price bug", UpdatedBy: "ada", UpdatedAt: 5}
	w := call(routes, "GET", "/v1/release-notes", token(false), "")
	var got struct {
		Notes   []releaseNote `json:"notes"`
		CanEdit bool          `json:"canEdit"`
	}
	_ = json.Unmarshal(w.Body.Bytes(), &got)
	if w.Code != 200 || len(got.Notes) != 1 || got.Notes[0].Notes != "Fixes the price bug" || got.CanEdit {
		t.Errorf("%d %s", w.Code, w.Body)
	}
	if call(routes, "GET", "/v1/release-notes", "", "").Code != 401 {
		t.Error("sign in first")
	}
	if w := call(routes, "PUT", "/v1/release-notes/2.4.1", token(false), `{"notes":"x"}`); w.Code != 403 || f.m["2.4.1"].Notes != "Fixes the price bug" {
		t.Errorf("only admins: %d", w.Code)
	}
	if call(routes, "GET", "/v1/release-notes", token(true), "").Body.String() == "" {
		t.Error("admins read too")
	}
}

func TestSavingNotesIsAuditedWithoutTheTextTrimmedValidatedAndRemovedWhenEmpty(t *testing.T) {
	f, audits, auditErr, routes := newNotesHarness(t)
	adm := token(true)
	for _, bad := range []struct{ path, body string }{
		{"/v1/release-notes/bad%20name", `{"notes":"x"}`}, {"/v1/release-notes/2.4.1", `{}`}, {"/v1/release-notes/2.4.1", `{"notes":"x","other":1}`},
		{"/v1/release-notes/2.4.1", `{"notes":"` + strings.Repeat("a", maxNotesChars+1) + `"}`},
	} {
		if w := call(routes, "PUT", bad.path, adm, bad.body); w.Code != 400 {
			t.Errorf("%s: %d", bad.path, w.Code)
		}
	}
	*auditErr = errors.New("down")
	if w := call(routes, "PUT", "/v1/release-notes/2.4.1", adm, `{"notes":"hello"}`); w.Code != 503 || len(f.m) != 0 {
		t.Errorf("no audit, no change: %d", w.Code)
	}
	*auditErr = nil
	if w := call(routes, "PUT", "/v1/release-notes/2.4.1", adm, `{"notes":"  Line one\r\nLine two  "}`); w.Code != 200 {
		t.Fatalf("%d %s", w.Code, w.Body)
	}
	if n := f.m["2.4.1"]; n.Notes != "Line one\nLine two" || n.UpdatedBy != "ada" || n.UpdatedAt == 0 {
		t.Errorf("trimmed, with unix line ends: %+v", n)
	}
	if len(*audits) != 1 || strings.Contains((*audits)[0], "Line one") || !strings.Contains((*audits)[0], "release=2.4.1 chars=17") {
		t.Errorf("the audit has the length, not the text: %v", *audits)
	}
	if w := call(routes, "PUT", "/v1/release-notes/2.4.1", adm, `{"notes":"   "}`); w.Code != 200 || len(f.m) != 0 {
		t.Errorf("empty notes remove them: %d %v", w.Code, f.m)
	}
	if w := call(routes, "PUT", "/v1/release-notes/v2.4.1-rc.1+build5", adm, `{"notes":"ok"}`); w.Code != 200 {
		t.Errorf("a tag is a release too: %d", w.Code)
	}
}
