// Package userhash derives the searchable keyed hash of a username.
package userhash

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"strings"
)

// Hash returns lowercase hex HMAC-SHA256(key, lower(trim(username))).
func Hash(key []byte, username string) string {
	m := hmac.New(sha256.New, key)
	m.Write([]byte(strings.ToLower(strings.TrimSpace(username))))
	return hex.EncodeToString(m.Sum(nil))
}
