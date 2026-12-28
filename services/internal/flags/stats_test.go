package flags

import (
	"math"
	"testing"
)

var even = map[string]float64{"control": 50, "green": 50}

func TestAClearWinnerIsCalledWithItsImprovement(t *testing.T) {
	a := Analyze([]Counts{{"control", 2000, 200}, {"green", 2000, 280}}, "control", even, false) // 10% against 14%
	if !a.EnoughData || a.Winner != "green" || a.SRM {
		t.Fatalf("%+v", a)
	}
	g := a.Arms[1]
	if g.BeatsBaseline < 0.99 || g.BestProb < 0.99 || g.Improvement < 0.25 || g.Improvement > 0.55 || g.Low <= 0 || g.High <= g.Improvement {
		t.Errorf("%+v", g)
	}
	if b := a.Arms[0]; b.Improvement != 0 || b.BeatsBaseline != 0 || math.Abs(b.Rate-0.1) > 1e-9 {
		t.Errorf("the baseline is the reference: %+v", b)
	}
}

func TestNoDifferenceIsNotCalledAWinner(t *testing.T) {
	a := Analyze([]Counts{{"control", 2000, 200}, {"green", 2000, 204}}, "control", even, false)
	if a.Winner != "" || a.Arms[1].BeatsBaseline < 0.3 || a.Arms[1].BeatsBaseline > 0.7 || a.Arms[1].Low >= 0 || a.Arms[1].High <= 0 {
		t.Errorf("%+v", a.Arms[1])
	}
}

func TestTooLittleDataCallsNoWinnerHoweverGoodItLooks(t *testing.T) {
	a := Analyze([]Counts{{"control", 40, 2}, {"green", 40, 20}}, "control", even, false)
	if a.EnoughData || a.Winner != "" {
		t.Errorf("%+v", a)
	}
	if a.Arms[1].BeatsBaseline < 0.9 {
		t.Error("the probability itself is still reported")
	}
}

func TestWhenFewerIsBetterTheLowerRateWins(t *testing.T) {
	a := Analyze([]Counts{{"control", 2000, 300}, {"green", 2000, 200}}, "control", even, true) // fewer errors
	if a.Winner != "green" || a.Arms[1].BeatsBaseline < 0.99 || a.Arms[1].Improvement >= 0 {
		t.Errorf("%+v", a.Arms[1])
	}
}

func TestSeveralVariantsShareTheProbabilityOfBeingBest(t *testing.T) {
	a := Analyze([]Counts{{"control", 3000, 300}, {"a", 3000, 305}, {"b", 3000, 420}}, "control", map[string]float64{"control": 1, "a": 1, "b": 1}, false)
	var sum float64
	for _, arm := range a.Arms {
		sum += arm.BestProb
	}
	if math.Abs(sum-1) > 1e-9 || a.Winner != "b" || a.Arms[2].BestProb < 0.99 {
		t.Errorf("%+v sum %v", a, sum)
	}
}

func TestTheSameDataAlwaysGivesTheSameNumbers(t *testing.T) {
	c := []Counts{{"control", 500, 50}, {"green", 520, 61}}
	a, b := Analyze(c, "control", even, false), Analyze(c, "control", even, false)
	if a.Arms[1] != b.Arms[1] {
		t.Error("the draws are seeded")
	}
}

func TestSampleRatioMismatchIsFlaggedWhenTheSplitIsNotWhatTheWeightsSay(t *testing.T) {
	if a := Analyze([]Counts{{"control", 5000, 500}, {"green", 5030, 500}}, "control", even, false); a.SRM {
		t.Errorf("a normal split is fine: p=%v", a.SRMp)
	}
	a := Analyze([]Counts{{"control", 5000, 500}, {"green", 4500, 450}}, "control", even, false)
	if !a.SRM || a.SRMp >= 0.001 {
		t.Errorf("a 5000/4500 split of a 50/50 test is broken: p=%v", a.SRMp)
	}
	if p := chiSquareSF(3.841, 1); math.Abs(p-0.05) > 0.001 {
		t.Errorf("chi-square tail: %v", p)
	}
	if p := chiSquareSF(11.07, 5); math.Abs(p-0.05) > 0.001 {
		t.Errorf("chi-square tail: %v", p)
	}
	if Analyze(nil, "x", nil, false).SRMp != 1 {
		t.Error("nothing to check")
	}
}
