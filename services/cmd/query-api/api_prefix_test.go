package main

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

// The Journey UI calls the API under /api when it is served from CloudFront; the same routes answer with and without the prefix.
func TestAPIPrefix(t *testing.T) {
	_, h := newHarness(t)
	for _, path := range []string{"/healthz", "/api/healthz"} {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest(http.MethodGet, path, nil))
		if w.Code != http.StatusOK {
			t.Fatalf("%s: status %d", path, w.Code)
		}
	}
	// A route that needs a sign-in answers 401 under the prefix, not 404: the request reached the real handler.
	w := httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/api/v1/catalog/services", nil))
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("/api/v1/catalog/services without a token: status %d, want 401", w.Code)
	}
}
