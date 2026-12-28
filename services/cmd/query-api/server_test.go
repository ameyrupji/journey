package main

import (
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"

	"journeyaws/services/internal/auth"
)

func TestCursorRoundTrip(t *testing.T) {
	c := encodeCursor(1732400000123, "evt-1")
	ts, id, ok := decodeCursor(c)
	if !ok || ts != 1732400000123 || id != "evt-1" {
		t.Errorf("%v %v %v", ts, id, ok)
	}
	for _, bad := range []string{"", "!!!", "bm9waXBl"} { // "nopipe"
		if _, _, ok := decodeCursor(bad); ok {
			t.Errorf("accepted %q", bad)
		}
	}
}

func TestAccessFromClaims(t *testing.T) {
	a := accessFromClaims(&auth.Claims{JourneyApps: []string{"claims"}})
	if !a.Allows("claims") || a.Allows("billing") {
		t.Error("per-app access")
	}
	if !accessFromClaims(&auth.Claims{JourneyApps: []string{"*"}}).Allows("anything") {
		t.Error("wildcard")
	}
	if !accessFromClaims(&auth.Claims{JourneyAdmin: true}).Allows("anything") {
		t.Error("admin")
	}
	if accessFromClaims(&auth.Claims{}).Allows("claims") {
		t.Error("no claims must mean skeleton only")
	}
}

func TestAuthMiddlewareAndCORS(t *testing.T) {
	v, _ := auth.New("secret", "", "", "")
	s := &Server{verifier: v, origins: []string{"http://localhost:5173"}}
	h := s.Routes()

	r := httptest.NewRequest("GET", "/v1/sessions", nil)
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != http.StatusUnauthorized {
		t.Errorf("no token: %d", w.Code)
	}

	r = httptest.NewRequest("OPTIONS", "/v1/sessions", nil)
	r.Header.Set("Origin", "http://localhost:5173")
	w = httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != 204 || w.Header().Get("Access-Control-Allow-Origin") != "http://localhost:5173" {
		t.Errorf("preflight: %d %v", w.Code, w.Header())
	}

	r = httptest.NewRequest("OPTIONS", "/v1/sessions", nil)
	r.Header.Set("Origin", "http://evil.test")
	w = httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Header().Get("Access-Control-Allow-Origin") != "" {
		t.Error("unlisted origin allowed")
	}

	// A valid skeleton-only token is rejected from a replay chunk it cannot open (before any storage access).
	tok, _ := jwt.NewWithClaims(jwt.SigningMethodHS256, jwt.MapClaims{"sub": "u", "exp": time.Now().Add(time.Hour).Unix()}).SignedString([]byte("secret"))
	r = httptest.NewRequest("GET", "/v1/sessions/abc/replay/claims/1", nil)
	r.Header.Set("Authorization", "Bearer "+tok)
	w = httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != 403 {
		t.Errorf("replay chunk without access: %d", w.Code)
	}
	r = httptest.NewRequest("GET", "/v1/sessions/abc/replay?app=claims", nil)
	r.Header.Set("Authorization", "Bearer "+tok)
	w = httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != 403 {
		t.Errorf("replay list without access: %d", w.Code)
	}
}
