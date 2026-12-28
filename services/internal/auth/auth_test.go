package auth

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"encoding/base64"
	"encoding/json"
	"math/big"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
)

func hsToken(t *testing.T, secret string, exp time.Duration, extra jwt.MapClaims) string {
	t.Helper()
	c := jwt.MapClaims{"sub": "u1", "preferred_username": "Jane", "exp": time.Now().Add(exp).Unix()}
	for k, v := range extra {
		c[k] = v
	}
	s, err := jwt.NewWithClaims(jwt.SigningMethodHS256, c).SignedString([]byte(secret))
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func TestHS256(t *testing.T) {
	v, _ := New("secret", "", "", "")
	ctx := context.Background()
	c, err := v.Verify(ctx, hsToken(t, "secret", time.Hour, jwt.MapClaims{"journey_apps": []string{"claims"}, "journey_admin": true}))
	if err != nil {
		t.Fatal(err)
	}
	if c.PreferredUsername != "Jane" || !c.JourneyAdmin || len(c.JourneyApps) != 1 {
		t.Fatalf("claims: %+v", c)
	}
	if _, err := v.Verify(ctx, hsToken(t, "other", time.Hour, nil)); err == nil {
		t.Error("wrong secret accepted")
	}
	if _, err := v.Verify(ctx, hsToken(t, "secret", -time.Hour, nil)); err == nil {
		t.Error("expired token accepted")
	}
	// token without exp
	noExp, _ := jwt.NewWithClaims(jwt.SigningMethodHS256, jwt.MapClaims{"sub": "u"}).SignedString([]byte("secret"))
	if _, err := v.Verify(ctx, noExp); err == nil {
		t.Error("token without exp accepted")
	}
	// alg none
	none, _ := jwt.NewWithClaims(jwt.SigningMethodNone, jwt.MapClaims{"sub": "u", "exp": time.Now().Add(time.Hour).Unix()}).SignedString(jwt.UnsafeAllowNoneSignatureType)
	if _, err := v.Verify(ctx, none); err == nil {
		t.Error("alg none accepted")
	}
}

func TestIssuerAudience(t *testing.T) {
	v, _ := New("secret", "", "https://issuer", "journey")
	ok := hsToken(t, "secret", time.Hour, jwt.MapClaims{"iss": "https://issuer", "aud": "journey"})
	if _, err := v.Verify(context.Background(), ok); err != nil {
		t.Fatal(err)
	}
	bad := hsToken(t, "secret", time.Hour, jwt.MapClaims{"iss": "https://evil", "aud": "journey"})
	if _, err := v.Verify(context.Background(), bad); err == nil {
		t.Error("wrong issuer accepted")
	}
}

func TestRS256JWKS(t *testing.T) {
	key, _ := rsa.GenerateKey(rand.Reader, 2048)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		json.NewEncoder(w).Encode(map[string]any{"keys": []map[string]string{{
			"kid": "k1", "kty": "RSA",
			"n": base64.RawURLEncoding.EncodeToString(key.N.Bytes()),
			"e": base64.RawURLEncoding.EncodeToString(big.NewInt(int64(key.E)).Bytes()),
		}}})
	}))
	defer srv.Close()
	v, err := New("", srv.URL, "", "")
	if err != nil {
		t.Fatal(err)
	}
	tok := jwt.NewWithClaims(jwt.SigningMethodRS256, jwt.MapClaims{"sub": "u", "exp": time.Now().Add(time.Hour).Unix()})
	tok.Header["kid"] = "k1"
	s, _ := tok.SignedString(key)
	if _, err := v.Verify(context.Background(), s); err != nil {
		t.Fatal(err)
	}
	// unknown kid
	tok.Header["kid"] = "nope"
	s2, _ := tok.SignedString(key)
	if _, err := v.Verify(context.Background(), s2); err == nil {
		t.Error("unknown kid accepted")
	}
	// HS256 not enabled when only JWKS is configured
	if _, err := v.Verify(context.Background(), hsToken(t, "secret", time.Hour, nil)); err == nil {
		t.Error("HS256 accepted without secret configured")
	}
}

func TestBearer(t *testing.T) {
	if tok, ok := Bearer("Bearer abc"); !ok || tok != "abc" {
		t.Error("bearer")
	}
	if _, ok := Bearer("Basic abc"); ok {
		t.Error("basic accepted")
	}
	if _, ok := Bearer(""); ok {
		t.Error("empty accepted")
	}
}

func TestNeedsConfig(t *testing.T) {
	if _, err := New("", "", "", ""); err == nil {
		t.Error("expected error")
	}
}
