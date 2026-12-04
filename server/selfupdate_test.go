package main

import "testing"

func TestNewerVersion(t *testing.T) {
	cases := []struct {
		latest, current string
		want            bool
	}{
		{"v0.3.4", "v0.3.3", true},
		{"v0.3.3", "v0.3.4", false},
		{"v0.3.4", "v0.3.4", false},
		{"v0.3.4-beta", "v0.3.3", true},
		// The release after its beta is an update; the beta after its release isn't.
		{"v0.3.4", "v0.3.4-beta", true},
		{"v0.3.4-beta", "v0.3.4", false},
		{"v0.3.4-beta.2", "v0.3.4-beta.1", true},
		{"v0.3.4-beta.10", "v0.3.4-beta.2", true},
		{"v0.3.4-beta.1", "v0.3.4-beta", true},
		{"v0.3.4-rc.1", "v0.3.4-beta.3", true},
		{"v0.3.4-beta", "v0.3.4-beta", false},
		{"v0.3.5-beta", "v0.3.4", true},
		// A local build (git describe) can always update; a tag that isn't a version never offers one.
		{"v0.3.4-beta", "v0.3.3-1-g4638ab0-dirty", true},
		{"nightly", "v0.3.3", false},
	}
	for _, c := range cases {
		if got := newer(c.latest, c.current); got != c.want {
			t.Errorf("newer(%q, %q) = %v, want %v", c.latest, c.current, got, c.want)
		}
	}
}

func TestChangelogSection(t *testing.T) {
	log := "# Changelog\r\n\r\nIntro.\r\n\r\n## v1.1.0\r\n\r\n### Fixed\r\n- A thing.\r\n\r\n## v1.0.0\r\n\r\n- First.\r\n"
	if got, want := changelogSection(log, "v1.1.0"), "### Fixed\n- A thing."; got != want {
		t.Errorf("v1.1.0: got %q, want %q", got, want)
	}
	if got, want := changelogSection(log, "v1.0.0"), "- First."; got != want {
		t.Errorf("v1.0.0: got %q, want %q", got, want)
	}
	if got := changelogSection(log, "v2.0.0"); got != "" {
		t.Errorf("missing tag: got %q", got)
	}
}

func TestCheckReleaseWeb(t *testing.T) {
	if testing.Short() {
		t.Skip("needs github.com")
	}
	s := &server{cfg: &Config{}}
	st := s.checkReleaseWeb(t.Context(), releaseStatus{Current: version})
	t.Logf("latest %s, url %s, binary %s, notes %d bytes, error %q", st.Latest, st.URL, st.binaryURL, len(st.Notes), st.Error)
	if st.Error != "" || st.Latest == "" || st.binaryURL == "" || st.Notes == "" {
		t.Errorf("incomplete: %+v", st)
	}
}
