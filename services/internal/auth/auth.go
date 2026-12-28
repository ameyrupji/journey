// Package auth validates JWTs (HS256 with a shared secret for local dev, RS256 via JWKS in prod).
package auth

import (
	"context"
	"crypto/rsa"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/golang-jwt/jwt/v5"
)

type Claims struct {
	jwt.RegisteredClaims
	PreferredUsername string   `json:"preferred_username"`
	Scope             string   `json:"scope"`
	JourneyApps       []string `json:"journey_apps"`
	JourneyAdmin      bool     `json:"journey_admin"`
}

// Verifier validates bearer tokens.
type Verifier struct {
	hs256 []byte
	jwks  *jwksCache
	iss   string
	aud   string
}

// New builds a verifier. Provide hs256Secret and/or jwksURL. iss and aud are optional checks.
func New(hs256Secret, jwksURL, iss, aud string) (*Verifier, error) {
	if hs256Secret == "" && jwksURL == "" {
		return nil, errors.New("auth: set JWT_HS256_SECRET or JWT_JWKS_URL")
	}
	v := &Verifier{hs256: []byte(hs256Secret), iss: iss, aud: aud}
	if jwksURL != "" {
		v.jwks = &jwksCache{url: jwksURL, client: &http.Client{Timeout: 5 * time.Second}}
	}
	return v, nil
}

// Verify parses and validates the token string.
func (v *Verifier) Verify(ctx context.Context, token string) (*Claims, error) {
	opts := []jwt.ParserOption{jwt.WithValidMethods([]string{"HS256", "RS256"}), jwt.WithExpirationRequired()}
	if v.iss != "" {
		opts = append(opts, jwt.WithIssuer(v.iss))
	}
	if v.aud != "" {
		opts = append(opts, jwt.WithAudience(v.aud))
	}
	c := &Claims{}
	_, err := jwt.ParseWithClaims(token, c, func(t *jwt.Token) (any, error) {
		switch t.Method.Alg() {
		case "HS256":
			if len(v.hs256) == 0 {
				return nil, errors.New("HS256 not enabled")
			}
			return v.hs256, nil
		case "RS256":
			if v.jwks == nil {
				return nil, errors.New("RS256 not enabled")
			}
			kid, _ := t.Header["kid"].(string)
			return v.jwks.key(ctx, kid)
		}
		return nil, errors.New("unsupported alg")
	}, opts...)
	if err != nil {
		return nil, err
	}
	return c, nil
}

// Bearer extracts the token from an Authorization header value.
func Bearer(h string) (string, bool) {
	const p = "Bearer "
	if len(h) > len(p) && strings.EqualFold(h[:len(p)], p) {
		return strings.TrimSpace(h[len(p):]), true
	}
	return "", false
}

type jwksCache struct {
	url    string
	client *http.Client
	mu     sync.Mutex
	keys   map[string]*rsa.PublicKey
	at     time.Time
}

func (c *jwksCache) key(ctx context.Context, kid string) (*rsa.PublicKey, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if k, ok := c.keys[kid]; ok && time.Since(c.at) < time.Hour {
		return k, nil
	}
	// Refresh at most every 30 s on unknown kid.
	if c.keys != nil && time.Since(c.at) < 30*time.Second {
		if k, ok := c.keys[kid]; ok {
			return k, nil
		}
		return nil, fmt.Errorf("unknown kid %q", kid)
	}
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, c.url, nil)
	resp, err := c.client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return nil, fmt.Errorf("jwks: status %d", resp.StatusCode)
	}
	var doc struct {
		Keys []struct {
			Kid string `json:"kid"`
			Kty string `json:"kty"`
			N   string `json:"n"`
			E   string `json:"e"`
		} `json:"keys"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&doc); err != nil {
		return nil, err
	}
	keys := map[string]*rsa.PublicKey{}
	for _, k := range doc.Keys {
		if k.Kty != "RSA" {
			continue
		}
		nb, err1 := base64.RawURLEncoding.DecodeString(k.N)
		eb, err2 := base64.RawURLEncoding.DecodeString(k.E)
		if err1 != nil || err2 != nil {
			continue
		}
		keys[k.Kid] = &rsa.PublicKey{N: new(big.Int).SetBytes(nb), E: int(new(big.Int).SetBytes(eb).Int64())}
	}
	c.keys, c.at = keys, time.Now()
	if k, ok := keys[kid]; ok {
		return k, nil
	}
	return nil, fmt.Errorf("unknown kid %q", kid)
}
