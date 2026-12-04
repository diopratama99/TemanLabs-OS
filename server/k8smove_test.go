package main

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"gopkg.in/yaml.v3"
)

func TestK8sNameFor(t *testing.T) {
	for in, want := range map[string]string{
		"ingatanku-landing":     "ingatanku-landing",
		"My_App.1":              "my-app-1",
		"realtime-dev.supabase": "realtime-dev-supabase",
		"_9lives":               "app-9lives",
		strings.Repeat("a", 70): strings.Repeat("a", 50),
	} {
		if got := k8sNameFor(in); got != want {
			t.Errorf("k8sNameFor(%q) = %q, want %q", in, got, want)
		}
		if !k8sName.MatchString(k8sNameFor(in)) {
			t.Errorf("k8sNameFor(%q) isn't a Kubernetes name", in)
		}
	}
}

func TestEnvChangesAndRunAs(t *testing.T) {
	env := envChanges([]string{"PATH=/usr/bin", "TOKEN=a=b", "MODE=prod"}, []string{"PATH=/usr/bin", "MODE=dev"})
	if len(env) != 2 || env["TOKEN"] != "a=b" || env["MODE"] != "prod" {
		t.Errorf("envChanges = %v", env)
	}
	if ids := runAs("1000:100"); ids == nil || *ids.user != 1000 || *ids.group != 100 {
		t.Errorf("runAs(1000:100) = %v", ids)
	}
	if runAs("www-data") != nil || runAs("1000:staff") != nil {
		t.Error("named users can't be carried over")
	}
}

// fixture: a container as Docker's inspect describes it.
func fixture(t *testing.T, raw string) moveInspect {
	t.Helper()
	var c moveInspect
	if err := json.Unmarshal([]byte(raw), &c); err != nil {
		t.Fatal(err)
	}
	return c
}

func docsOf(t *testing.T, manifest string) map[string]map[string]any {
	t.Helper()
	docs := map[string]map[string]any{}
	dec := yaml.NewDecoder(strings.NewReader(manifest))
	for {
		var d map[string]any
		if err := dec.Decode(&d); err != nil {
			break
		}
		docs[d["kind"].(string)] = d
	}
	return docs
}

func dig(v any, path ...any) any {
	for _, p := range path {
		switch k := p.(type) {
		case string:
			m, _ := v.(map[string]any)
			v = m[k]
		case int:
			l, _ := v.([]any)
			if k >= len(l) {
				return nil
			}
			v = l[k]
		}
	}
	return v
}

func TestMoveManifestStateless(t *testing.T) {
	c := fixture(t, `{
		"Id": "abc", "Name": "/ingatanku-landing", "Image": "sha256:1",
		"State": {"Running": true},
		"Config": {"Image": "ingatanku-landing", "Env": ["PATH=/bin", "SITE=prod"], "Cmd": ["nginx", "-g", "daemon off;"]},
		"HostConfig": {"RestartPolicy": {"Name": "unless-stopped"}, "PortBindings": {"80/tcp": [{"HostIp": "", "HostPort": "3014"}, {"HostIp": "::", "HostPort": "3014"}]}}
	}`)
	img := imageInspect{ID: "sha256:1"}
	img.Config.Env = []string{"PATH=/bin"}
	img.Config.Cmd = []string{"nginx", "-g", "daemon off;"}
	p := k8sMovePlan{Container: c.name(), Name: "ingatanku-landing", Image: c.Config.Image, Replicas: 2,
		Ports: []movePort{{Host: 3014, Container: 80, Protocol: "TCP"}}}
	docs := docsOf(t, moveManifest(c, img, p))

	d := docs["Deployment"]
	if d == nil || docs["Service"] == nil || docs["Secret"] == nil || docs["Namespace"] == nil {
		t.Fatalf("kinds: %v", docs)
	}
	if got := dig(d, "metadata", "annotations", annoContainer); got != "ingatanku-landing" {
		t.Errorf("container annotation = %v", got)
	}
	if got := dig(d, "metadata", "annotations", annoRestart); got != "unless-stopped" {
		t.Errorf("restart annotation = %v", got)
	}
	ct := dig(d, "spec", "template", "spec", "containers", 0)
	if got := dig(ct, "image"); got != "ingatanku-landing:latest" {
		t.Errorf("image = %v", got)
	}
	if got := dig(ct, "imagePullPolicy"); got != "IfNotPresent" {
		t.Errorf("a local image must not be pulled: %v", got)
	}
	if dig(ct, "args") != nil || dig(ct, "command") != nil {
		t.Error("the image's own command shouldn't be repeated")
	}
	if got := dig(docs["Secret"], "stringData", "SITE"); got != "prod" || dig(docs["Secret"], "stringData", "PATH") != nil {
		t.Errorf("secret = %v", docs["Secret"]["stringData"])
	}
	if got := dig(d, "spec", "strategy", "rollingUpdate", "maxUnavailable"); got != 0 {
		t.Errorf("maxUnavailable = %v", got)
	}
	if got := dig(ct, "readinessProbe", "tcpSocket", "port"); got != 80 {
		t.Errorf("readiness port = %v", got)
	}
	if got := dig(docs["Service"], "spec", "type"); got != "LoadBalancer" {
		t.Errorf("service type = %v", got)
	}
	if got := dig(docs["Service"], "spec", "ports", 0, "port"); got != 3014 {
		t.Errorf("service port = %v", got)
	}
	if got := dig(docs["Service"], "metadata", "labels", labelFromDocker); got != "ingatanku-landing" {
		t.Errorf("service label = %v", got)
	}
}

func TestMoveManifestStateful(t *testing.T) {
	c := fixture(t, `{
		"Id": "abc", "Name": "/notes", "Image": "sha256:1",
		"Config": {"Image": "ghcr.io/me/notes:1.2", "Entrypoint": ["/app/run"], "Cmd": ["--fast"], "User": "1000:1000"},
		"HostConfig": {"RestartPolicy": {"Name": "always"}, "Memory": 268435456, "NanoCpus": 500000000}
	}`)
	img := imageInspect{ID: "sha256:1"}
	img.Config.Entrypoint = []string{"/app/start"}
	p := k8sMovePlan{Container: "notes", Name: "notes", Image: c.Config.Image, Replicas: 1, Stateful: true,
		Mounts: []moveMount{{Source: "/DATA/notes", Target: "/data", Kind: "bind"}, {Source: "/etc/notes", Target: "/conf", ReadOnly: true, Kind: "bind"}}}
	docs := docsOf(t, moveManifest(c, img, p))
	d := docs["Deployment"]
	if docs["Service"] != nil || docs["Secret"] != nil {
		t.Error("no ports and no environment: no Service and no Secret")
	}
	if got := dig(d, "spec", "strategy", "type"); got != "Recreate" {
		t.Errorf("strategy = %v", got)
	}
	ct := dig(d, "spec", "template", "spec", "containers", 0)
	if got := dig(ct, "image"); got != "ghcr.io/me/notes:1.2" {
		t.Errorf("image = %v", got)
	}
	if dig(ct, "command", 0) != "/app/run" || dig(ct, "args", 0) != "--fast" {
		t.Errorf("command %v args %v", dig(ct, "command"), dig(ct, "args"))
	}
	if dig(ct, "readinessProbe") != nil || dig(ct, "lifecycle") != nil {
		t.Error("no ports: no probe")
	}
	if dig(ct, "resources", "limits", "memory") != "268435456" || dig(ct, "resources", "limits", "cpu") != "500m" {
		t.Errorf("limits = %v", dig(ct, "resources"))
	}
	if dig(d, "spec", "template", "spec", "securityContext", "runAsUser") != 1000 {
		t.Errorf("securityContext = %v", dig(d, "spec", "template", "spec", "securityContext"))
	}
	if dig(d, "spec", "template", "spec", "volumes", 0, "hostPath", "path") != "/DATA/notes" || dig(ct, "volumeMounts", 1, "readOnly") != true {
		t.Errorf("volumes = %v mounts = %v", dig(d, "spec", "template", "spec", "volumes"), dig(ct, "volumeMounts"))
	}
}

func TestImageNames(t *testing.T) {
	at := time.Date(2026, 12, 4, 22, 1, 30, 0, time.UTC)
	for in, want := range map[string][2]string{
		"my-site":              {"my-site:latest-20261204-220130", "docker.io/library/my-site:latest"},
		"me/site:2":            {"me/site:2-20261204-220130", "docker.io/me/site:2"},
		"ghcr.io/me/blog:2.1":  {"ghcr.io/me/blog:2.1-20261204-220130", "ghcr.io/me/blog:2.1"},
		"localhost:5000/x":     {"localhost:5000/x:latest-20261204-220130", "localhost:5000/x:latest"},
		"nginx@sha256:abcdef0": {"nginx@sha256:abcdef0", "docker.io/library/nginx@sha256:abcdef0"},
	} {
		if got := stampImage(in, at); got != want[0] {
			t.Errorf("stampImage(%q) = %q, want %q", in, got, want[0])
		}
		if got := fullImageRef(in); got != want[1] {
			t.Errorf("fullImageRef(%q) = %q, want %q", in, got, want[1])
		}
	}
}
