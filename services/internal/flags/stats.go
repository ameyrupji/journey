package flags

import (
	"math"
	"math/rand/v2"
	"sort"
)

// The experiment results are Bayesian, as Google Optimize reported them: each variant's goal rate gets a Beta posterior (a flat prior
// plus what was seen), and the probabilities are counted over many draws from those posteriors. The draws come from a fixed seed, so
// the same data always gives the same numbers.

const (
	draws      = 20000
	WinnerAt   = 0.95 // probability to be best at which a variant is called the winner
	MinPerArm  = 100  // fewer exposed sessions than this in any variant and no winner is called: it is too early to say
	srmAlpha   = 0.001
	seedStream = 0x9e3779b97f4a7c15
)

// Counts is what was seen for one variant: sessions exposed to it, and how many of them reached the goal.
type Counts struct {
	Key string `json:"key"`
	N   uint64 `json:"sessions"`
	X   uint64 `json:"goals"`
}

// Arm is the analysis of one variant.
type Arm struct {
	Counts
	Rate float64 `json:"rate"` // goals / sessions
	// Improvement is the modeled change in the goal rate against the baseline, as a fraction (0.12 is 12% more), with a 95% interval.
	// It is zero for the baseline itself. For a goal where fewer is better, a negative change is the good one.
	Improvement float64 `json:"improvement"`
	Low         float64 `json:"low"`
	High        float64 `json:"high"`
	// BeatsBaseline is the probability that this variant is better than the baseline (in the goal's direction); BestProb that it is the best of all.
	BeatsBaseline float64 `json:"beatsBaseline"`
	BestProb      float64 `json:"bestProb"`
}

// Analysis is the result for an experiment.
type Analysis struct {
	Baseline string `json:"baseline"`
	Arms     []Arm  `json:"arms"`
	// Winner is the variant with at least 95% probability to be best, when every variant has enough sessions; empty otherwise.
	Winner string `json:"winner,omitempty"`
	// EnoughData is false while a variant has fewer than MinPerArm sessions.
	EnoughData bool `json:"enoughData"`
	// SRMp is the p-value of the sample ratio check: do the sessions split between variants as the weights say they should? A tiny value
	// (below 0.001) means assignment or tracking is broken and the results cannot be trusted.
	SRMp float64 `json:"srmP"`
	SRM  bool    `json:"srm"`
}

// Analyze compares the variants. `weights` are the flag's variant weights (for the sample ratio check); `down` means fewer goals is better.
func Analyze(counts []Counts, baseline string, weights map[string]float64, down bool) Analysis {
	a := Analysis{Baseline: baseline, EnoughData: len(counts) > 1, SRMp: 1}
	if len(counts) == 0 {
		return a
	}
	rng := rand.New(rand.NewPCG(seedStream, uint64(len(counts))))
	samples := make([][]float64, len(counts))
	baseAt := 0
	for i, c := range counts {
		if c.Key == baseline {
			baseAt = i
		}
		s := make([]float64, draws)
		for d := range s {
			s[d] = beta(rng, 1+float64(c.X), 1+float64(c.N-min(c.X, c.N)))
		}
		samples[i] = s
		if c.N < MinPerArm {
			a.EnoughData = false
		}
	}
	best := make([]float64, len(counts))
	for d := 0; d < draws; d++ {
		at := 0
		for i := range counts {
			if better(samples[i][d], samples[at][d], down) {
				at = i
			}
		}
		best[at]++
	}
	for i, c := range counts {
		arm := Arm{Counts: c, BestProb: best[i] / draws}
		if c.N > 0 {
			arm.Rate = float64(c.X) / float64(c.N)
		}
		if i != baseAt {
			ratios := make([]float64, draws)
			wins := 0
			for d := 0; d < draws; d++ {
				ratios[d] = samples[i][d]/samples[baseAt][d] - 1
				if better(samples[i][d], samples[baseAt][d], down) {
					wins++
				}
			}
			sort.Float64s(ratios)
			arm.Improvement, arm.Low, arm.High = ratios[draws/2], ratios[int(0.025*draws)], ratios[int(0.975*draws)]
			arm.BeatsBaseline = float64(wins) / draws
		}
		a.Arms = append(a.Arms, arm)
	}
	if a.EnoughData {
		for _, arm := range a.Arms {
			if arm.BestProb >= WinnerAt {
				a.Winner = arm.Key
			}
		}
	}
	a.SRMp = srm(counts, weights)
	a.SRM = a.SRMp < srmAlpha
	return a
}

func better(a, b float64, down bool) bool {
	if down {
		return a < b
	}
	return a > b
}

// beta draws from Beta(a, b) as a ratio of two gamma draws.
func beta(rng *rand.Rand, a, b float64) float64 {
	x, y := gamma(rng, a), gamma(rng, b)
	return x / (x + y)
}

// gamma draws from Gamma(shape, 1) (Marsaglia and Tsang), for shape >= 1, which is all a Beta with a flat prior needs.
func gamma(rng *rand.Rand, shape float64) float64 {
	d := shape - 1.0/3
	c := 1 / math.Sqrt(9*d)
	for {
		x := rng.NormFloat64()
		v := 1 + c*x
		if v <= 0 {
			continue
		}
		v = v * v * v
		u := rng.Float64()
		if math.Log(u) < 0.5*x*x+d-d*v+d*math.Log(v) {
			return d * v
		}
	}
}

// srm is the chi-square test of the session counts against the weights, as a p-value (1 when it cannot be worked out).
func srm(counts []Counts, weights map[string]float64) float64 {
	var total, wsum float64
	for _, c := range counts {
		total += float64(c.N)
		wsum += weights[c.Key]
	}
	if total < 50 || wsum <= 0 || len(counts) < 2 {
		return 1
	}
	var chi float64
	df := 0
	for _, c := range counts {
		exp := total * weights[c.Key] / wsum
		if exp <= 0 {
			continue
		}
		chi += (float64(c.N) - exp) * (float64(c.N) - exp) / exp
		df++
	}
	df--
	if df < 1 {
		return 1
	}
	return chiSquareSF(chi, df)
}

// chiSquareSF is the upper tail of the chi-square distribution: Q(df/2, x/2), the regularised upper incomplete gamma function.
func chiSquareSF(x float64, df int) float64 {
	if x <= 0 {
		return 1
	}
	return gammaQ(float64(df)/2, x/2)
}

func gammaQ(a, x float64) float64 {
	if x < a+1 { // series for P, then Q = 1 - P
		sum, term := 1/a, 1/a
		for n := 1; n < 500; n++ {
			term *= x / (a + float64(n))
			sum += term
			if math.Abs(term) < math.Abs(sum)*1e-14 {
				break
			}
		}
		lg, _ := math.Lgamma(a)
		return 1 - sum*math.Exp(-x+a*math.Log(x)-lg)
	}
	// continued fraction for Q
	lg, _ := math.Lgamma(a)
	b := x + 1 - a
	c := 1 / 1e-300
	d := 1 / b
	h := d
	for i := 1; i < 500; i++ {
		an := -float64(i) * (float64(i) - a)
		b += 2
		d = an*d + b
		if math.Abs(d) < 1e-300 {
			d = 1e-300
		}
		c = b + an/c
		if math.Abs(c) < 1e-300 {
			c = 1e-300
		}
		d = 1 / d
		del := d * c
		h *= del
		if math.Abs(del-1) < 1e-14 {
			break
		}
	}
	return math.Exp(-x+a*math.Log(x)-lg) * h
}
