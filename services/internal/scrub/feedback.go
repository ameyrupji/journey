package scrub

import (
	"math"
	"regexp"
	"strings"
	"unicode/utf8"
)

// FeedbackEvent is the name of the event that carries an NPS answer.
const FeedbackEvent = "feedback.nps"

// MaxComment is the longest comment kept, in characters.
const MaxComment = 500

var (
	emailRe = regexp.MustCompile(`[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}`)
	// a run of 5 or more digits, allowing spaces, dots and dashes between them: phone, id, card, member and ssn numbers
	digitsRe = regexp.MustCompile(`\d(?:[ .\-]?\d){4,}`)
)

// The other survey questions, recorded like the NPS answer (see docs/contracts.md, "CSAT, CES and task completion").
const (
	CSATEvent = "feedback.csat" // score 1..5
	CESEvent  = "feedback.ces"  // score 1..7
	TaskEvent = "feedback.task" // task, outcome, durationMs
)

// MaxTaskMs is the longest task duration kept: an hour.
const MaxTaskMs = 3_600_000

var idRe = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{0,63}$`)

// IsAnswer reports whether an event name is one of the survey answers (NPS, CSAT, CES or task completion).
func IsAnswer(name string) bool {
	return name == FeedbackEvent || name == CSATEvent || name == CESEvent || name == TaskEvent
}

// Answer checks and cleans any survey answer in place, by the event name, and reports whether the event may be kept. For a CSAT, CES or task
// answer only the attributes of the contract are kept (anything else is removed), a bad score, task or outcome drops the event, and a bad
// optional value (subject, task of a CES, durationMs) drops just that attribute. The comment is handled as for NPS.
func Answer(name string, attrs map[string]any) bool {
	switch name {
	case FeedbackEvent:
		return Feedback(attrs)
	case CSATEvent:
		return keepOnly(attrs, "score", "subject", "comment") && wholeScore(attrs, 1, 5) && optionalID(attrs, "subject") && cleanComment(attrs)
	case CESEvent:
		return keepOnly(attrs, "score", "task", "comment") && wholeScore(attrs, 1, 7) && optionalID(attrs, "task") && cleanComment(attrs)
	case TaskEvent:
		return keepOnly(attrs, "task", "outcome", "durationMs", "comment") && requiredID(attrs, "task") && outcome(attrs) && duration(attrs) && cleanComment(attrs)
	}
	return true
}

func keepOnly(attrs map[string]any, keep ...string) bool {
	for k := range attrs {
		found := false
		for _, w := range keep {
			if k == w {
				found = true
				break
			}
		}
		if !found {
			delete(attrs, k)
		}
	}
	return true
}

func wholeScore(attrs map[string]any, lo, hi int) bool {
	f, ok := attrs["score"].(float64)
	if !ok || f != math.Trunc(f) || f < float64(lo) || f > float64(hi) {
		return false
	}
	attrs["score"] = int(f)
	return true
}

func requiredID(attrs map[string]any, key string) bool {
	v, ok := attrs[key].(string)
	return ok && idRe.MatchString(v)
}

func optionalID(attrs map[string]any, key string) bool {
	if v, ok := attrs[key]; ok {
		if s, isStr := v.(string); !isStr || !idRe.MatchString(s) {
			delete(attrs, key)
		}
	}
	return true
}

func outcome(attrs map[string]any) bool {
	switch attrs["outcome"] {
	case "completed", "partial", "failed":
		return true
	}
	return false
}

func duration(attrs map[string]any) bool {
	if v, ok := attrs["durationMs"]; ok {
		f, isNum := v.(float64)
		if !isNum || f != math.Trunc(f) || f < 0 || f > MaxTaskMs {
			delete(attrs, "durationMs")
		} else {
			attrs["durationMs"] = int(f)
		}
	}
	return true
}

// cleanComment cuts, masks and trims the optional comment, removing it when nothing is left.
func cleanComment(attrs map[string]any) bool {
	if c, ok := attrs["comment"].(string); ok {
		c = strings.TrimSpace(c)
		if utf8.RuneCountInString(c) > MaxComment {
			c = string([]rune(c)[:MaxComment])
		}
		c = digitsRe.ReplaceAllString(emailRe.ReplaceAllString(c, "[email]"), "[number]")
		if c == "" {
			delete(attrs, "comment")
		} else {
			attrs["comment"] = c
		}
	} else {
		delete(attrs, "comment")
	}
	return true
}

// Feedback checks an NPS answer and cleans it in place. The score must be a whole number from 0 to 10, otherwise the event is dropped
// (false). The comment is free text and may hold health information, so it is cut to MaxComment characters and emails and long
// digit sequences are masked. The browser does the same first; this is the second line, since a browser cannot be trusted.
func Feedback(attrs map[string]any) bool {
	f, ok := attrs["score"].(float64)
	if !ok || f != math.Trunc(f) || f < 0 || f > 10 {
		return false
	}
	attrs["score"] = int(f)
	return cleanComment(attrs)
}
