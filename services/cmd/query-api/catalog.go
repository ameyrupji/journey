package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"regexp"
	"sort"
	"strings"
	"time"
	"unicode"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"
)

// The API catalog says which app, team and category each backend service belongs to, so the Backend view can show it.
// It is display only: it never changes who may see a span (that stays with the span's app and the caller's access).
//
// Two collections hold it, so a re-import can never wipe a hand edit:
//
//	api_catalog_imported   one row per service, replaced by each import (the import endpoint comes later)
//	api_catalog_overrides  hand edits made in Journey; only the fields that were set
//
// The effective entry is the imported row with the override's fields on top. Services match by exact name, ignoring case.

// CatalogFields are the facts kept about a service.
type CatalogFields struct {
	AppID    string `json:"appId,omitempty" bson:"appId,omitempty"`
	AppName  string `json:"appName,omitempty" bson:"appName,omitempty"`
	Team     string `json:"team,omitempty" bson:"team,omitempty"`
	Contact  string `json:"contact,omitempty" bson:"contact,omitempty"` // an email address or a chat channel
	Category string `json:"category,omitempty" bson:"category,omitempty"`
	APIURL   string `json:"apiUrl,omitempty" bson:"apiUrl,omitempty"` // the API's base URL or path prefix, joined to backend span paths
}

type importedDoc struct {
	Key           string `bson:"_id"`
	Service       string `bson:"service"`
	CatalogFields `bson:",inline"`
	ImportedAt    int64 `bson:"importedAt"`
}

type overrideDoc struct {
	Key           string `bson:"_id"`
	Service       string `bson:"service"`
	CatalogFields `bson:",inline"`
	UpdatedBy     string `bson:"updatedBy"`
	UpdatedAt     int64  `bson:"updatedAt"`
}

// catalogEntry is what the API returns for one service.
type catalogEntry struct {
	Service       string   `json:"service"`
	CatalogFields          // flattened into the JSON object
	Imported      bool     `json:"imported"`            // an imported row exists
	Overridden    []string `json:"overridden"`          // fields a hand edit set
	UpdatedBy     string   `json:"updatedBy,omitempty"` // who made the hand edit
	UpdatedAt     int64    `json:"updatedAt,omitempty"` // epoch ms of the hand edit
}

func serviceKey(s string) string { return strings.ToLower(strings.TrimSpace(s)) }

var serviceRe = regexp.MustCompile(`^[A-Za-z0-9._:-]{1,128}$`)

type fieldRef struct {
	name string
	get  func(*CatalogFields) *string
}

var fieldRefs = []fieldRef{
	{"appId", func(f *CatalogFields) *string { return &f.AppID }},
	{"appName", func(f *CatalogFields) *string { return &f.AppName }},
	{"team", func(f *CatalogFields) *string { return &f.Team }},
	{"contact", func(f *CatalogFields) *string { return &f.Contact }},
	{"category", func(f *CatalogFields) *string { return &f.Category }},
	{"apiUrl", func(f *CatalogFields) *string { return &f.APIURL }},
}

// mergeCatalog combines imported rows and overrides into effective entries, sorted by service name.
func mergeCatalog(imported []importedDoc, overrides []overrideDoc) []catalogEntry {
	byKey := map[string]*catalogEntry{}
	get := func(key, service string) *catalogEntry {
		e := byKey[key]
		if e == nil {
			e = &catalogEntry{Service: service, Overridden: []string{}}
			byKey[key] = e
		}
		return e
	}
	for _, d := range imported {
		e := get(d.Key, d.Service)
		e.CatalogFields, e.Imported = d.CatalogFields, true
	}
	for _, o := range overrides {
		e := get(o.Key, o.Service)
		for _, f := range fieldRefs {
			if v := *f.get(&o.CatalogFields); v != "" {
				*f.get(&e.CatalogFields) = v
				e.Overridden = append(e.Overridden, f.name)
			}
		}
		e.UpdatedBy, e.UpdatedAt = o.UpdatedBy, o.UpdatedAt
	}
	out := make([]catalogEntry, 0, len(byKey))
	for _, e := range byKey {
		out = append(out, *e)
	}
	sort.Slice(out, func(i, j int) bool { return strings.ToLower(out[i].Service) < strings.ToLower(out[j].Service) })
	return out
}

// catalogStore is the persistence the catalog handlers need.
type catalogStore interface {
	imported(ctx context.Context) ([]importedDoc, error)
	overrides(ctx context.Context) ([]overrideDoc, error)
	importedOne(ctx context.Context, key string) (*importedDoc, error) // nil when there is none
	setOverride(ctx context.Context, o overrideDoc) error
	deleteOverride(ctx context.Context, key string) (bool, error)
}

type mongoCatalog struct{ db *mongo.Database }

func (m *mongoCatalog) imported(ctx context.Context) ([]importedDoc, error) {
	cur, err := m.db.Collection("api_catalog_imported").Find(ctx, bson.M{}, options.Find().SetLimit(maxCatalogRows))
	if err != nil {
		return nil, err
	}
	var out []importedDoc
	return out, cur.All(ctx, &out)
}

func (m *mongoCatalog) overrides(ctx context.Context) ([]overrideDoc, error) {
	cur, err := m.db.Collection("api_catalog_overrides").Find(ctx, bson.M{}, options.Find().SetLimit(maxCatalogRows))
	if err != nil {
		return nil, err
	}
	var out []overrideDoc
	return out, cur.All(ctx, &out)
}

func (m *mongoCatalog) importedOne(ctx context.Context, key string) (*importedDoc, error) {
	var d importedDoc
	err := m.db.Collection("api_catalog_imported").FindOne(ctx, bson.M{"_id": key}).Decode(&d)
	if err == mongo.ErrNoDocuments {
		return nil, nil
	}
	return &d, err
}

func (m *mongoCatalog) setOverride(ctx context.Context, o overrideDoc) error {
	_, err := m.db.Collection("api_catalog_overrides").ReplaceOne(ctx, bson.M{"_id": o.Key}, o, options.Replace().SetUpsert(true))
	return err
}

func (m *mongoCatalog) deleteOverride(ctx context.Context, key string) (bool, error) {
	res, err := m.db.Collection("api_catalog_overrides").DeleteOne(ctx, bson.M{"_id": key})
	if err != nil {
		return false, err
	}
	return res.DeletedCount > 0, nil
}

const (
	maxCatalogRows  = 5000 // a few thousand services is the design size; the whole list is sent in one response
	maxOverrideBody = 8 << 10
)

// GET /v1/catalog/services: every signed-in user may read the catalog (it holds no health data).
func (s *Server) listCatalog(w http.ResponseWriter, r *http.Request, _ principal) {
	imp, err := s.catalog.imported(r.Context())
	if err == nil {
		var ovr []overrideDoc
		if ovr, err = s.catalog.overrides(r.Context()); err == nil {
			w.Header().Set("Cache-Control", "private, no-cache") // always revalidate: an admin edit must show on the next page load
			writeJSON(w, 200, map[string]any{"services": mergeCatalog(imp, ovr)})
			return
		}
	}
	s.log.Error("catalog list", "err", err)
	writeErr(w, 500, "query failed")
}

// validField trims a value and rejects control characters and anything over max runes.
// validAPIURL accepts a path prefix ("/api/checkout") or an http(s) URL. Nothing else is stored, so the UI never shows a javascript: link.
func validAPIURL(v string) bool {
	if strings.HasPrefix(v, "/") {
		return !strings.HasPrefix(v, "//")
	}
	u, err := url.Parse(v)
	return err == nil && (u.Scheme == "http" || u.Scheme == "https") && u.Host != ""
}

func validField(v string, max int) (string, bool) {
	v = strings.TrimSpace(v)
	if len([]rune(v)) > max {
		return "", false
	}
	for _, r := range v {
		if unicode.IsControl(r) {
			return "", false
		}
	}
	return v, true
}

// PUT /v1/catalog/services/{service}/override: set hand-edited fields (admins only). Fields left out keep their imported value.
func (s *Server) putOverride(w http.ResponseWriter, r *http.Request, p principal) {
	if !p.admin {
		writeErr(w, 403, "only admins can edit the catalog")
		return
	}
	service := r.PathValue("service")
	if !serviceRe.MatchString(service) {
		writeErr(w, 400, "service name must be 1 to 128 letters, digits, dots, dashes, underscores or colons")
		return
	}
	var in CatalogFields
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxOverrideBody))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&in); err != nil {
		writeErr(w, 400, "invalid body")
		return
	}
	limits := map[string]int{"appId": 64, "appName": 120, "team": 120, "contact": 200, "category": 80, "apiUrl": 300}
	var set []string
	for _, f := range fieldRefs {
		v, ok := validField(*f.get(&in), limits[f.name])
		if !ok {
			writeErr(w, 400, f.name+" is too long or has control characters")
			return
		}
		if f.name == "apiUrl" && v != "" && !validAPIURL(v) {
			writeErr(w, 400, "apiUrl must be a path starting with / or an http(s) URL")
			return
		}
		*f.get(&in) = v
		if v != "" {
			set = append(set, f.name)
		}
	}
	if len(set) == 0 {
		writeErr(w, 400, "set at least one of appId, appName, team, contact, category, apiUrl")
		return
	}
	key := serviceKey(service)
	// Audit first: if the record cannot be written, the change is not made.
	if err := s.auditErr(r.Context(), p.sub, "catalog.override.set", "", "", "service="+service+" fields="+strings.Join(set, ",")); err != nil {
		s.log.Error("catalog audit", "err", err)
		writeErr(w, 503, "could not record the change; try again")
		return
	}
	doc := overrideDoc{Key: key, Service: service, CatalogFields: in, UpdatedBy: p.sub, UpdatedAt: time.Now().UnixMilli()}
	if err := s.catalog.setOverride(r.Context(), doc); err != nil {
		s.log.Error("catalog set override", "err", err)
		writeErr(w, 500, "could not save")
		return
	}
	var imp []importedDoc
	if d, err := s.catalog.importedOne(r.Context(), key); err == nil && d != nil {
		imp = append(imp, *d)
	}
	writeJSON(w, 200, mergeCatalog(imp, []overrideDoc{doc})[0])
}

// DELETE /v1/catalog/services/{service}/override: drop the hand edit, so the imported values show again (admins only).
func (s *Server) deleteOverride(w http.ResponseWriter, r *http.Request, p principal) {
	if !p.admin {
		writeErr(w, 403, "only admins can edit the catalog")
		return
	}
	service := r.PathValue("service")
	if !serviceRe.MatchString(service) {
		writeErr(w, 400, "invalid service name")
		return
	}
	if err := s.auditErr(r.Context(), p.sub, "catalog.override.delete", "", "", "service="+service); err != nil {
		s.log.Error("catalog audit", "err", err)
		writeErr(w, 503, "could not record the change; try again")
		return
	}
	found, err := s.catalog.deleteOverride(r.Context(), serviceKey(service))
	if err != nil {
		s.log.Error("catalog delete override", "err", err)
		writeErr(w, 500, "could not delete")
		return
	}
	if !found {
		writeErr(w, 404, "no override for that service")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
