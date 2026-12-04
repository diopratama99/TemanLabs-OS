package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Self-update from GitHub Releases: the release workflow (.github/workflows/release.yml) uploads
// temanlabsos-linux-<arch> and SHA256SUMS for every tag; TemanLabsOS downloads the binary for its
// architecture, checks it against SHA256SUMS, swaps it in and restarts its service.

// version is set at build time: -ldflags "-X main.version=v1.2.3" (see scripts/build-server.mjs).
var version = "dev"

const defaultUpdateRepo = "diopratama99/TemanLabs-OS"

type releaseStatus struct {
	Current   string    `json:"current"`
	Latest    string    `json:"latest,omitempty"`
	Available bool      `json:"available"`
	Notes     string    `json:"notes,omitempty"`
	URL       string    `json:"url,omitempty"`
	Published time.Time `json:"published,omitzero"`
	Checked   time.Time `json:"checked,omitzero"`
	Error     string    `json:"error,omitempty"`
	Arch      string    `json:"arch"`

	binaryURL string
	sumsURL   string
}

var releases = struct {
	sync.Mutex
	last releaseStatus
}{}

func (s *server) updateRepo() string {
	if s.cfg.UpdateRepo != "" {
		return s.cfg.UpdateRepo
	}
	return defaultUpdateRepo
}

func (s *server) releaseAPI() string {
	if u := os.Getenv("TEMANLABS_UPDATE_API"); u != "" {
		return u
	}
	return "https://api.github.com/repos/" + s.updateRepo() + "/releases/latest"
}

// semver reads "v1.2.3" (or "1.2.3"); ok is false for anything else, e.g. a git hash build.
func semver(v string) (parts [3]int, ok bool) {
	v = strings.TrimPrefix(strings.TrimSpace(v), "v")
	if i := strings.IndexAny(v, "-+"); i >= 0 {
		v = v[:i]
	}
	fields := strings.Split(v, ".")
	if len(fields) != 3 {
		return parts, false
	}
	for i, f := range fields {
		n, err := strconv.Atoi(f)
		if err != nil {
			return parts, false
		}
		parts[i] = n
	}
	return parts, true
}

// newer: latest is a higher version than current; builds without a version always can update.
// A pre-release comes before its release (v1.2.0-beta < v1.2.0), and pre-releases of one version
// go by their numbers (beta.2 < beta.10).
func newer(latest, current string) bool {
	l, okL := semver(latest)
	c, okC := semver(current)
	if !okL {
		return false
	}
	if !okC {
		return true
	}
	for i := range l {
		if l[i] != c[i] {
			return l[i] > c[i]
		}
	}
	lp, cp := prerelease(latest), prerelease(current)
	switch {
	case lp == cp:
		return false
	case lp == "":
		return true
	case cp == "":
		return false
	}
	return prereleaseLess(cp, lp)
}

// prerelease is what follows the version's "-" ("beta.2" in "v1.2.0-beta.2"), without build info.
func prerelease(v string) string {
	v = strings.TrimSpace(v)
	if i := strings.IndexByte(v, '+'); i >= 0 {
		v = v[:i]
	}
	if i := strings.IndexByte(v, '-'); i >= 0 {
		return v[i+1:]
	}
	return ""
}

// prereleaseLess orders pre-release labels as semver does: dot by dot, numbers by value, numbers
// before words, and a shorter label first when it's the other's start.
func prereleaseLess(a, b string) bool {
	as, bs := strings.Split(a, "."), strings.Split(b, ".")
	for i := 0; i < len(as) && i < len(bs); i++ {
		if as[i] == bs[i] {
			continue
		}
		an, aErr := strconv.Atoi(as[i])
		bn, bErr := strconv.Atoi(bs[i])
		switch {
		case aErr == nil && bErr == nil:
			return an < bn
		case aErr == nil:
			return true
		case bErr == nil:
			return false
		}
		return as[i] < bs[i]
	}
	return len(as) < len(bs)
}

func (s *server) checkRelease(ctx context.Context) releaseStatus {
	st := releaseStatus{Current: version, Arch: runtime.GOARCH, Checked: time.Now()}
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, s.releaseAPI(), nil)
	req.Header.Set("Accept", "application/vnd.github+json")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		st.Error = err.Error()
		return st
	}
	defer res.Body.Close()
	if res.StatusCode == http.StatusNotFound {
		st.Error = "no release published yet"
		return st
	}
	// GitHub's API answers 60 requests an hour per address when not signed in, and an address can
	// be shared by a whole neighbourhood (carrier-grade NAT). Past that it says 403 or 429; the
	// release pages themselves have no such limit, so the check goes through them instead.
	if (res.StatusCode == http.StatusForbidden || res.StatusCode == http.StatusTooManyRequests) && os.Getenv("TEMANLABS_UPDATE_API") == "" {
		return s.checkReleaseWeb(ctx, st)
	}
	if res.StatusCode != http.StatusOK {
		st.Error = "GitHub: " + res.Status
		return st
	}
	var rel struct {
		Tag       string    `json:"tag_name"`
		Body      string    `json:"body"`
		HTMLURL   string    `json:"html_url"`
		Published time.Time `json:"published_at"`
		Assets    []struct {
			Name string `json:"name"`
			URL  string `json:"browser_download_url"`
		} `json:"assets"`
	}
	if err := json.NewDecoder(io.LimitReader(res.Body, 4<<20)).Decode(&rel); err != nil {
		st.Error = "unreadable release: " + err.Error()
		return st
	}
	st.Latest, st.Notes, st.URL, st.Published = rel.Tag, rel.Body, rel.HTMLURL, rel.Published
	for _, a := range rel.Assets {
		switch a.Name {
		case "temanlabsos-linux-" + runtime.GOARCH:
			st.binaryURL = a.URL
		case "SHA256SUMS":
			st.sumsURL = a.URL
		}
	}
	st.Available = newer(rel.Tag, version) && st.binaryURL != "" && st.sumsURL != ""
	return st
}

// checkReleaseWeb finds the latest release without GitHub's API: /releases/latest redirects to the
// tag's page, the files are at /releases/download/<tag>/, and the notes are the tag's section of
// CHANGELOG.md (which is what the release workflow puts on the release page).
func (s *server) checkReleaseWeb(ctx context.Context, st releaseStatus) releaseStatus {
	repo := s.updateRepo()
	noRedirect := &http.Client{
		Timeout:       20 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, "https://github.com/"+repo+"/releases/latest", nil)
	res, err := noRedirect.Do(req)
	if err != nil {
		st.Error = err.Error()
		return st
	}
	res.Body.Close()
	loc := res.Header.Get("Location")
	_, tag, found := strings.Cut(loc, "/releases/tag/")
	if res.StatusCode/100 != 3 || !found || tag == "" {
		st.Error = "GitHub is limiting update checks from this address for now; try again in an hour"
		return st
	}
	st.Latest, st.URL = tag, loc
	base := "https://github.com/" + repo + "/releases/download/" + tag + "/"
	st.binaryURL, st.sumsURL = base+"temanlabsos-linux-"+runtime.GOARCH, base+"SHA256SUMS"
	// The release exists before its files do while the workflow builds them.
	head, _ := http.NewRequestWithContext(ctx, http.MethodHead, st.sumsURL, nil)
	if res, err := http.DefaultClient.Do(head); err != nil || res.StatusCode != http.StatusOK {
		if err == nil {
			res.Body.Close()
		}
		st.binaryURL, st.sumsURL = "", ""
	} else {
		res.Body.Close()
	}
	if b, err := download(ctx, "https://raw.githubusercontent.com/"+repo+"/"+tag+"/CHANGELOG.md", 4<<20); err == nil {
		st.Notes = changelogSection(string(b), tag)
	}
	st.Available = newer(tag, version) && st.binaryURL != ""
	return st
}

// changelogSection is the part of CHANGELOG.md under "## <tag>", up to the next "## " heading.
func changelogSection(changelog, tag string) string {
	var out []string
	on := false
	for _, line := range strings.Split(strings.ReplaceAll(changelog, "\r\n", "\n"), "\n") {
		if strings.HasPrefix(line, "## ") {
			if on {
				break
			}
			on = strings.TrimSpace(line[3:]) == tag
			continue
		}
		if on {
			out = append(out, line)
		}
	}
	return strings.TrimSpace(strings.Join(out, "\n"))
}

func (s *server) handleReleaseStatus(w http.ResponseWriter, r *http.Request) {
	releases.Lock()
	last := releases.last
	releases.Unlock()
	if r.URL.Query().Get("refresh") == "1" || last.Checked.IsZero() || time.Since(last.Checked) > 6*time.Hour {
		ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
		defer cancel()
		last = s.checkRelease(ctx)
		releases.Lock()
		releases.last = last
		releases.Unlock()
	}
	writeJSON(w, http.StatusOK, last)
}

func download(ctx context.Context, url string, limit int64) ([]byte, error) {
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	res, err := (&http.Client{Timeout: 10 * time.Minute}).Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("download %s: %s", filepath.Base(url), res.Status)
	}
	return io.ReadAll(io.LimitReader(res.Body, limit))
}

func (s *server) handleSelfUpdate(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	st := s.checkRelease(ctx)
	cancel()
	if !st.Available {
		msg := "TemanLabsOS is up to date."
		if st.Error != "" {
			msg = st.Error
		}
		writeError(w, http.StatusBadRequest, msg)
		return
	}
	exe, err := os.Executable()
	if err == nil {
		exe, err = filepath.EvalSymlinks(exe)
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	_, err = startFuncJob("self-update", "Updating TemanLabsOS to "+st.Latest, func(ctx context.Context, logf func(string, ...any)) error {
		logf("Downloading %s…", filepath.Base(st.binaryURL))
		bin, err := download(ctx, st.binaryURL, 200<<20)
		if err != nil {
			return err
		}
		sums, err := download(ctx, st.sumsURL, 1<<20)
		if err != nil {
			return err
		}
		sum := sha256.Sum256(bin)
		want := ""
		for _, line := range strings.Split(string(sums), "\n") {
			if f := strings.Fields(line); len(f) == 2 && strings.TrimPrefix(f[1], "*") == "temanlabsos-linux-"+runtime.GOARCH {
				want = f[0]
			}
		}
		if want == "" || !strings.EqualFold(want, hex.EncodeToString(sum[:])) {
			return errors.New("the download doesn't match SHA256SUMS; nothing was changed")
		}
		logf("Checksum OK (%s…).", want[:16])
		tmp := exe + ".new"
		if err := os.WriteFile(tmp, bin, 0o755); err != nil {
			return err
		}
		// Renaming over a running binary is safe on Linux: the old one stays open until exit.
		if err := os.Rename(tmp, exe); err != nil {
			return err
		}
		logf("Installed %s. Restarting…", st.Latest)
		go restartSelf()
		return nil
	})
	if err != nil {
		writeError(w, http.StatusConflict, err.Error())
		return
	}
	writeJSON(w, http.StatusAccepted, map[string]string{"job": "self-update"})
}

// restartSelf restarts the systemd service TemanLabsOS runs as, or exits so whatever started it
// can start the new binary.
func restartSelf() {
	time.Sleep(1500 * time.Millisecond)
	unit := ""
	if data, err := os.ReadFile("/proc/self/cgroup"); err == nil {
		for _, part := range strings.Split(strings.TrimSpace(string(data)), "/") {
			if strings.HasSuffix(part, ".service") {
				unit = part
			}
		}
	}
	if unit != "" && unit != "user@.service" {
		log.Printf("self-update: restarting %s", unit)
		_ = exec.Command("systemctl", "restart", "--no-block", unit).Run()
		return
	}
	log.Printf("self-update: not a systemd service; exiting so the new version can start")
	os.Exit(0)
}
