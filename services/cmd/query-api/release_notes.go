package main

import (
	"context"
	"net/http"
	"regexp"
	"sort"
	"strings"
	"time"
	"unicode/utf8"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"
)

// Release notes: what changed in a release, written by an admin and shown wherever a chart marks the release (Performance, Releases, an
// issue). They are plain text about the software, kept per release name (such as 2.4.1) and open to every signed-in user, like the
// release name itself. They must not hold personal data; the page says so where they are edited.

const maxNotesChars = 4000

// releaseRe is what a release name looks like: a version or a tag, as it is reported by session.start.
var releaseRe = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$`)

type releaseNote struct {
	Release   string `json:"release" bson:"_id"`
	Notes     string `json:"notes" bson:"notes"`
	UpdatedBy string `json:"updatedBy,omitempty" bson:"updatedBy"`
	UpdatedAt int64  `json:"updatedAt,omitempty" bson:"updatedAt"`
}

// notesStore is the persistence these handlers need.
type notesStore interface {
	all(ctx context.Context) ([]releaseNote, error)
	put(ctx context.Context, n releaseNote) error
	remove(ctx context.Context, release string) error
}

type mongoNotes struct{ db *mongo.Database }

func (m *mongoNotes) all(ctx context.Context) ([]releaseNote, error) {
	cur, err := m.db.Collection("release_notes").Find(ctx, bson.M{}, options.Find().SetLimit(listCap))
	if err != nil {
		return nil, err
	}
	var out []releaseNote
	return out, cur.All(ctx, &out)
}

func (m *mongoNotes) put(ctx context.Context, n releaseNote) error {
	_, err := m.db.Collection("release_notes").ReplaceOne(ctx, bson.M{"_id": n.Release}, n, options.Replace().SetUpsert(true))
	return err
}

func (m *mongoNotes) remove(ctx context.Context, release string) error {
	_, err := m.db.Collection("release_notes").DeleteOne(ctx, bson.M{"_id": release})
	return err
}

// GET /v1/release-notes: the notes of every release that has some (any signed-in user), and whether the caller may change them.
func (s *Server) listReleaseNotes(w http.ResponseWriter, r *http.Request, p principal) {
	list, err := s.notes.all(r.Context())
	if err != nil {
		s.log.Error("release notes", "err", err)
		writeErr(w, 500, "could not read the release notes")
		return
	}
	if list == nil {
		list = []releaseNote{}
	}
	sort.Slice(list, func(i, j int) bool { return list[i].Release < list[j].Release })
	writeJSON(w, 200, map[string]any{"notes": list, "canEdit": p.admin})
}

// PUT /v1/release-notes/{release} with {"notes": "..."} (admins only): set the notes of a release; empty notes remove them.
func (s *Server) putReleaseNotes(w http.ResponseWriter, r *http.Request, p principal) {
	if !p.admin {
		writeErr(w, 403, "only admins can edit release notes")
		return
	}
	release := r.PathValue("release")
	if !releaseRe.MatchString(release) {
		writeErr(w, 400, "the release is a version or tag such as 2.4.1")
		return
	}
	var in struct {
		Notes *string `json:"notes"`
	}
	if err := decodeSmall(w, r, &in); err != nil || in.Notes == nil {
		writeErr(w, 400, `the body is {"notes": "what changed"}`)
		return
	}
	text := strings.TrimSpace(strings.ReplaceAll(*in.Notes, "\r\n", "\n"))
	if utf8.RuneCountInString(text) > maxNotesChars {
		writeErr(w, 400, "the notes are at most 4000 characters")
		return
	}
	// Audit first, and without the text: only that it changed and how long it is.
	if err := s.auditErr(r.Context(), p.sub, "release.notes", "", "", "release="+release+" chars="+itoaInt(utf8.RuneCountInString(text))); err != nil {
		s.log.Error("release notes audit", "err", err)
		writeErr(w, 503, "could not record the change; try again")
		return
	}
	if text == "" {
		if err := s.notes.remove(r.Context(), release); err != nil {
			writeErr(w, 500, "could not save")
			return
		}
		writeJSON(w, 200, releaseNote{Release: release})
		return
	}
	n := releaseNote{Release: release, Notes: text, UpdatedBy: p.sub, UpdatedAt: time.Now().UnixMilli()}
	if err := s.notes.put(r.Context(), n); err != nil {
		writeErr(w, 500, "could not save")
		return
	}
	writeJSON(w, 200, n)
}

func itoaInt(n int) string {
	b := make([]byte, 0, 8)
	if n == 0 {
		return "0"
	}
	for n > 0 {
		b = append([]byte{byte('0' + n%10)}, b...)
		n /= 10
	}
	return string(b)
}
