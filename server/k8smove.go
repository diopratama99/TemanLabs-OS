package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os/exec"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"gopkg.in/yaml.v3"
)

// Moving a Docker container to Kubernetes, and back: the container's image is copied into k3s,
// a Deployment and a Service are made from its settings, and the Service takes the same port on
// the server (k3s's ServiceLB), so its address doesn't change. The Docker container is only
// stopped, kept to move back to. The way back is recorded on the Deployment itself.

const (
	moveNamespace = "apps"
	// On everything a move makes, to find (and remove) it all again: the Kubernetes name.
	labelFromDocker = "temanlabs.io/from-docker"
	// On the Deployment: the Docker container's name, and its restart policy to give back.
	annoContainer = "temanlabs.io/docker-container"
	annoRestart   = "temanlabs.io/docker-restart"
	// The image's name in Docker, to take new builds from.
	annoImage   = "temanlabs.io/docker-image"
	moveJob     = "k8s-move"
	maxReplicas = 10
)

type moveInspect struct {
	ID    string `json:"Id"`
	Name  string `json:"Name"`
	Image string `json:"Image"`
	State struct {
		Status  string `json:"Status"`
		Running bool   `json:"Running"`
	} `json:"State"`
	Config struct {
		Image      string            `json:"Image"`
		Env        []string          `json:"Env"`
		Cmd        []string          `json:"Cmd"`
		Entrypoint []string          `json:"Entrypoint"`
		WorkingDir string            `json:"WorkingDir"`
		User       string            `json:"User"`
		Labels     map[string]string `json:"Labels"`
	} `json:"Config"`
	HostConfig struct {
		NetworkMode  string `json:"NetworkMode"`
		Privileged   bool   `json:"Privileged"`
		PortBindings map[string][]struct {
			HostIP   string `json:"HostIp"`
			HostPort string `json:"HostPort"`
		} `json:"PortBindings"`
		RestartPolicy struct {
			Name string `json:"Name"`
		} `json:"RestartPolicy"`
		Devices    []json.RawMessage `json:"Devices"`
		CapAdd     []string          `json:"CapAdd"`
		Memory     int64             `json:"Memory"`
		NanoCpus   int64             `json:"NanoCpus"`
		ExtraHosts []string          `json:"ExtraHosts"`
	} `json:"HostConfig"`
	Mounts []struct {
		Type        string `json:"Type"`
		Source      string `json:"Source"`
		Destination string `json:"Destination"`
		RW          bool   `json:"RW"`
	} `json:"Mounts"`
	NetworkSettings struct {
		Networks map[string]json.RawMessage `json:"Networks"`
	} `json:"NetworkSettings"`
}

func (c moveInspect) name() string { return strings.TrimPrefix(c.Name, "/") }

type imageInspect struct {
	ID     string `json:"Id"`
	Config struct {
		Env        []string `json:"Env"`
		Cmd        []string `json:"Cmd"`
		Entrypoint []string `json:"Entrypoint"`
		WorkingDir string   `json:"WorkingDir"`
		User       string   `json:"User"`
	} `json:"Config"`
}

type movePort struct {
	Host      int    `json:"host"`
	Container int    `json:"container"`
	Protocol  string `json:"protocol"`
}

type moveMount struct {
	Source   string `json:"source"`
	Target   string `json:"target"`
	ReadOnly bool   `json:"readOnly"`
	Kind     string `json:"kind"` // bind, volume, tmpfs
}

// moveNote is a sentence with {0}, {1}… for its args: the window translates the sentence.
type moveNote struct {
	Text string   `json:"text"`
	Args []string `json:"args,omitempty"`
}

func (n moveNote) String() string {
	out := n.Text
	for i, a := range n.Args {
		out = strings.ReplaceAll(out, "{"+strconv.Itoa(i)+"}", a)
	}
	return out
}

// k8sMovePlan says what moving a container would make, and what stands in the way.
type k8sMovePlan struct {
	Container string      `json:"container"`
	Name      string      `json:"name"`
	Image     string      `json:"image"`
	Running   bool        `json:"running"`
	Ports     []movePort  `json:"ports"`
	Mounts    []moveMount `json:"mounts"`
	Env       int         `json:"env"`
	// Writes to a folder: one copy only, replaced (not overlapped) on updates.
	Stateful bool       `json:"stateful"`
	Replicas int        `json:"replicas"`
	Blockers []moveNote `json:"blockers"`
	Warnings []moveNote `json:"warnings"`
	YAML     string     `json:"yaml"`
	// The image's name in Kubernetes: Docker's, with a dated tag (see stampImage).
	K8sImage string `json:"k8sImage"`
}

var (
	notK8sChars = regexp.MustCompile(`[^a-z0-9-]+`)
	// A bare image ID: no name to copy the image by.
	imageID = regexp.MustCompile(`^[0-9a-f]{12,64}$`)
)

// k8sNameFor turns a container's name into a Kubernetes one: lowercase letters, numbers, dashes.
func k8sNameFor(container string) string {
	n := notK8sChars.ReplaceAllString(strings.ToLower(container), "-")
	n = strings.Trim(n, "-")
	if len(n) > 50 {
		n = strings.TrimRight(n[:50], "-")
	}
	if n == "" || !(n[0] >= 'a' && n[0] <= 'z') {
		n = "app-" + n
	}
	return n
}

func (d *dockerClient) inspectContainer(ctx context.Context, ref string) (moveInspect, error) {
	var c moveInspect
	err := d.do(ctx, http.MethodGet, "/containers/"+url.PathEscape(ref)+"/json", &c)
	return c, err
}

// plan reads a container and its image, and works out the Kubernetes objects for it.
func (s *server) movePlanFor(ctx context.Context, ref string, replicas int) (k8sMovePlan, error) {
	c, err := s.docker.inspectContainer(ctx, ref)
	if err != nil {
		return k8sMovePlan{}, err
	}
	p := k8sMovePlan{Container: c.name(), Name: k8sNameFor(c.name()), Image: c.Config.Image, Running: c.State.Running,
		Ports: []movePort{}, Mounts: []moveMount{}, Blockers: []moveNote{}, Warnings: []moveNote{}}
	block := func(text string, args ...string) { p.Blockers = append(p.Blockers, moveNote{text, args}) }
	warn := func(text string, args ...string) { p.Warnings = append(p.Warnings, moveNote{text, args}) }

	// What can't be moved.
	switch {
	case c.Config.Labels[labelTemanLabs] != "":
		block("It was installed from the App Center, which updates it as a Docker container.")
	case strings.HasPrefix(c.name(), "temanlabsos-"):
		block("It’s part of TemanLabsOS.")
	}
	if c.HostConfig.Privileged {
		block("It runs privileged, with full access to the server.")
	}
	if nm := c.HostConfig.NetworkMode; nm == "host" || strings.HasPrefix(nm, "container:") {
		block("It uses the server’s own network (network mode {0}) instead of ports of its own.", nm)
	}
	if len(c.HostConfig.Devices) > 0 {
		block("It uses the server’s devices (a GPU, a USB stick…).")
	}
	image := c.Config.Image
	if image == "" || strings.HasPrefix(image, "sha256:") || imageID.MatchString(image) {
		block("Its image has no name to copy to Kubernetes.")
	}

	// The image's own settings, to carry over only what the container changed.
	var img imageInspect
	if image != "" {
		if err := s.docker.do(ctx, http.MethodGet, "/images/"+url.PathEscape(image)+"/json", &img); err != nil {
			block("Its image {0} isn’t on this server any more.", image)
		} else if img.ID != c.Image {
			warn("The image {0} has been rebuilt since this container started: Kubernetes runs the newer build.", image)
		}
	}

	// Ports: each published port keeps its number on the server.
	seen := map[string]bool{}
	for spec, binds := range c.HostConfig.PortBindings {
		portStr, proto, _ := strings.Cut(spec, "/")
		inside, _ := strconv.Atoi(portStr)
		if proto == "" {
			proto = "tcp"
		}
		for _, b := range binds {
			if b.HostIP == "127.0.0.1" || b.HostIP == "::1" {
				block("Port {0} is open to this server only; Kubernetes would open it to the network.", b.HostPort)
				continue
			}
			host, err := strconv.Atoi(b.HostPort)
			if err != nil || host == 0 {
				block("Port {0} is published on a random port.", portStr)
				continue
			}
			if key := fmt.Sprintf("%d/%s", host, proto); !seen[key] {
				seen[key] = true
				p.Ports = append(p.Ports, movePort{Host: host, Container: inside, Protocol: strings.ToUpper(proto)})
			}
		}
	}
	slices.SortFunc(p.Ports, func(a, b movePort) int { return a.Host - b.Host })

	// Folders.
	for _, m := range c.Mounts {
		if m.Source == dockerSocket || m.Destination == dockerSocket {
			block("It controls Docker through Docker’s socket.")
			continue
		}
		switch m.Type {
		case "bind", "volume", "tmpfs":
			p.Mounts = append(p.Mounts, moveMount{Source: m.Source, Target: m.Destination, ReadOnly: !m.RW, Kind: m.Type})
			if m.RW && m.Type != "tmpfs" {
				p.Stateful = true
			}
		default:
			block("It uses a {0} mount, which can’t be moved.", m.Type)
		}
	}

	// Containers it shares a network with reach it (and it reaches them) by name, on Docker's
	// network: that stops working once it's moved.
	if neighbours := s.networkNeighbours(ctx, c); len(neighbours) > 0 {
		warn("It shares a network with {0}: they find each other by name on Docker’s network, which Kubernetes isn’t on. Move it only if it works on its own.", strings.Join(neighbours, ", "))
	}
	if len(c.HostConfig.ExtraHosts) > 0 {
		warn("Its extra host names ({0}) aren’t carried over.", strings.Join(c.HostConfig.ExtraHosts, ", "))
	}
	if c.Config.User != "" && c.Config.User != img.Config.User && runAs(c.Config.User) == nil {
		warn("It runs as user {0}, which Kubernetes only takes as a number: it runs as its image’s user instead.", c.Config.User)
	}
	if c.Config.Labels[labelProject] != "" {
		warn("It’s started by Docker Compose ({0}): running docker compose up there again starts the Docker one next to it. To update it, build the image and use Update from Docker.", c.Config.Labels[labelProject])
	}
	if len(p.Ports) == 0 {
		warn("It publishes no ports: it runs in Kubernetes, but nothing outside reaches it.")
	}

	p.Env = len(envChanges(c.Config.Env, img.Config.Env))
	p.Replicas = max(1, min(replicas, maxReplicas))
	if p.Stateful {
		p.Replicas = 1
	}
	if len(p.Blockers) == 0 {
		p.K8sImage = stampImage(p.Image, time.Now())
	}
	p.YAML = moveManifest(c, img, p)
	return p, nil
}

// networkNeighbours lists the other containers on the container's own (not the default) networks.
func (s *server) networkNeighbours(ctx context.Context, c moveInspect) []string {
	var list []struct {
		ID              string   `json:"Id"`
		Names           []string `json:"Names"`
		NetworkSettings struct {
			Networks map[string]json.RawMessage `json:"Networks"`
		} `json:"NetworkSettings"`
	}
	if s.docker.do(ctx, http.MethodGet, "/containers/json?all=1", &list) != nil {
		return nil
	}
	var out []string
	for _, o := range list {
		if o.ID == c.ID || len(o.Names) == 0 {
			continue
		}
		for net := range o.NetworkSettings.Networks {
			if _, shared := c.NetworkSettings.Networks[net]; shared && net != "bridge" && net != "host" && net != "none" {
				out = append(out, strings.TrimPrefix(o.Names[0], "/"))
				break
			}
		}
	}
	slices.Sort(out)
	return out
}

// envChanges: the container's environment variables that its image doesn't already set.
func envChanges(container, image []string) map[string]string {
	out := map[string]string{}
	for _, kv := range container {
		if slices.Contains(image, kv) {
			continue
		}
		if k, v, ok := strings.Cut(kv, "="); ok && k != "" {
			out[k] = v
		}
	}
	return out
}

type runAsIDs struct{ user, group *int64 }

// runAs reads a numeric Docker user ("1000" or "1000:1000"); names give nil.
func runAs(user string) *runAsIDs {
	u, g, hasGroup := strings.Cut(user, ":")
	uid, err := strconv.ParseInt(u, 10, 64)
	if err != nil {
		return nil
	}
	ids := &runAsIDs{user: &uid}
	if hasGroup {
		gid, err := strconv.ParseInt(g, 10, 64)
		if err != nil {
			return nil
		}
		ids.group = &gid
	}
	return ids
}

// ----- The manifest -----

type kMeta struct {
	Name        string            `yaml:"name,omitempty"`
	Namespace   string            `yaml:"namespace,omitempty"`
	Labels      map[string]string `yaml:"labels,omitempty"`
	Annotations map[string]string `yaml:"annotations,omitempty"`
}

type kHead struct {
	APIVersion string `yaml:"apiVersion"`
	Kind       string `yaml:"kind"`
	Metadata   kMeta  `yaml:"metadata"`
}

type kSecret struct {
	kHead      `yaml:",inline"`
	Type       string            `yaml:"type"`
	StringData map[string]string `yaml:"stringData"`
}

type kDeployment struct {
	kHead `yaml:",inline"`
	Spec  struct {
		Replicas int `yaml:"replicas"`
		Selector struct {
			MatchLabels map[string]string `yaml:"matchLabels"`
		} `yaml:"selector"`
		Strategy struct {
			Type          string         `yaml:"type"`
			RollingUpdate map[string]int `yaml:"rollingUpdate,omitempty"`
		} `yaml:"strategy"`
		Template struct {
			Metadata kMeta    `yaml:"metadata"`
			Spec     kPodSpec `yaml:"spec"`
		} `yaml:"template"`
	} `yaml:"spec"`
}

type kPodSpec struct {
	SecurityContext map[string]int64 `yaml:"securityContext,omitempty"`
	Containers      []kContainer     `yaml:"containers"`
	Volumes         []kVolume        `yaml:"volumes,omitempty"`
}

type kContainer struct {
	Name            string           `yaml:"name"`
	Image           string           `yaml:"image"`
	ImagePullPolicy string           `yaml:"imagePullPolicy"`
	Command         []string         `yaml:"command,omitempty"`
	Args            []string         `yaml:"args,omitempty"`
	WorkingDir      string           `yaml:"workingDir,omitempty"`
	EnvFrom         []map[string]any `yaml:"envFrom,omitempty"`
	Ports           []map[string]any `yaml:"ports,omitempty"`
	VolumeMounts    []map[string]any `yaml:"volumeMounts,omitempty"`
	Resources       map[string]any   `yaml:"resources,omitempty"`
	SecurityContext map[string]any   `yaml:"securityContext,omitempty"`
	ReadinessProbe  map[string]any   `yaml:"readinessProbe,omitempty"`
	Lifecycle       map[string]any   `yaml:"lifecycle,omitempty"`
}

type kVolume struct {
	Name     string            `yaml:"name"`
	HostPath map[string]string `yaml:"hostPath,omitempty"`
	EmptyDir map[string]string `yaml:"emptyDir,omitempty"`
}

type kService struct {
	kHead `yaml:",inline"`
	Spec  struct {
		Type     string            `yaml:"type"`
		Selector map[string]string `yaml:"selector"`
		Ports    []map[string]any  `yaml:"ports"`
	} `yaml:"spec"`
}

// moveManifest writes the Namespace, Secret (the environment), Deployment and Service.
func moveManifest(c moveInspect, img imageInspect, p k8sMovePlan) string {
	labels := map[string]string{"app": p.Name, labelFromDocker: p.Name, "app.kubernetes.io/managed-by": "temanlabsos"}
	meta := func(name string) kMeta { return kMeta{Name: name, Namespace: moveNamespace, Labels: labels} }
	var docs []any

	docs = append(docs, kHead{APIVersion: "v1", Kind: "Namespace", Metadata: kMeta{Name: moveNamespace}})

	image := p.K8sImage
	if image == "" {
		image = withTag(p.Image)
	}
	ct := kContainer{Name: p.Name, Image: image, ImagePullPolicy: "IfNotPresent"}
	// Docker's entrypoint and command become Kubernetes' command and args; a new command
	// replaces the image's arguments too, so both are given then.
	if !slices.Equal(c.Config.Entrypoint, img.Config.Entrypoint) {
		ct.Command, ct.Args = c.Config.Entrypoint, c.Config.Cmd
	} else if !slices.Equal(c.Config.Cmd, img.Config.Cmd) {
		ct.Args = c.Config.Cmd
	}
	if c.Config.WorkingDir != img.Config.WorkingDir {
		ct.WorkingDir = c.Config.WorkingDir
	}
	if env := envChanges(c.Config.Env, img.Config.Env); len(env) > 0 {
		sec := kSecret{kHead: kHead{APIVersion: "v1", Kind: "Secret", Metadata: meta(p.Name + "-env")}, Type: "Opaque", StringData: env}
		docs = append(docs, sec)
		ct.EnvFrom = []map[string]any{{"secretRef": map[string]string{"name": p.Name + "-env"}}}
	}
	firstTCP := 0
	for _, port := range p.Ports {
		ct.Ports = append(ct.Ports, map[string]any{"containerPort": port.Container, "protocol": port.Protocol})
		if port.Protocol == "TCP" && firstTCP == 0 {
			firstTCP = port.Container
		}
	}
	var volumes []kVolume
	for i, m := range p.Mounts {
		name := fmt.Sprintf("data-%d", i+1)
		mount := map[string]any{"name": name, "mountPath": m.Target}
		if m.ReadOnly {
			mount["readOnly"] = true
		}
		ct.VolumeMounts = append(ct.VolumeMounts, mount)
		if m.Kind == "tmpfs" {
			volumes = append(volumes, kVolume{Name: name, EmptyDir: map[string]string{"medium": "Memory"}})
		} else {
			// One server: the same folder Docker used.
			volumes = append(volumes, kVolume{Name: name, HostPath: map[string]string{"path": m.Source}})
		}
	}
	limits := map[string]string{}
	if c.HostConfig.Memory > 0 {
		limits["memory"] = strconv.FormatInt(c.HostConfig.Memory, 10)
	}
	if c.HostConfig.NanoCpus > 0 {
		limits["cpu"] = fmt.Sprintf("%dm", c.HostConfig.NanoCpus/1_000_000)
	}
	if len(limits) > 0 {
		ct.Resources = map[string]any{"limits": limits}
	}
	if len(c.HostConfig.CapAdd) > 0 {
		caps := make([]string, len(c.HostConfig.CapAdd))
		for i, cp := range c.HostConfig.CapAdd {
			caps[i] = strings.TrimPrefix(strings.ToUpper(cp), "CAP_")
		}
		ct.SecurityContext = map[string]any{"capabilities": map[string]any{"add": caps}}
	}

	d := kDeployment{kHead: kHead{APIVersion: "apps/v1", Kind: "Deployment", Metadata: meta(p.Name)}}
	d.Metadata.Annotations = map[string]string{annoContainer: c.name(), annoRestart: c.HostConfig.RestartPolicy.Name, annoImage: p.Image}
	d.Spec.Replicas = p.Replicas
	d.Spec.Selector.MatchLabels = map[string]string{"app": p.Name}
	if p.Stateful {
		// Two copies must never write to the same folder: the old one stops before the new starts.
		d.Spec.Strategy.Type = "Recreate"
	} else {
		// A new copy is ready before an old one goes, so updates don't interrupt anything.
		d.Spec.Strategy.Type = "RollingUpdate"
		d.Spec.Strategy.RollingUpdate = map[string]int{"maxSurge": 1, "maxUnavailable": 0}
		if firstTCP > 0 {
			// A moment for the Service to stop sending to a copy before it stops.
			ct.Lifecycle = map[string]any{"preStop": map[string]any{"sleep": map[string]int{"seconds": 3}}}
		}
	}
	if firstTCP > 0 {
		ct.ReadinessProbe = map[string]any{"tcpSocket": map[string]int{"port": firstTCP}, "periodSeconds": 3}
	}
	d.Spec.Template.Metadata = kMeta{Labels: labels}
	d.Spec.Template.Spec.Containers = []kContainer{ct}
	d.Spec.Template.Spec.Volumes = volumes
	if c.Config.User != "" && c.Config.User != img.Config.User {
		if ids := runAs(c.Config.User); ids != nil {
			d.Spec.Template.Spec.SecurityContext = map[string]int64{"runAsUser": *ids.user}
			if ids.group != nil {
				d.Spec.Template.Spec.SecurityContext["runAsGroup"] = *ids.group
			}
		}
	}
	docs = append(docs, d)

	if len(p.Ports) > 0 {
		svc := kService{kHead: kHead{APIVersion: "v1", Kind: "Service", Metadata: meta(p.Name)}}
		// LoadBalancer: k3s's ServiceLB opens the port on the server itself, as Docker did.
		svc.Spec.Type = "LoadBalancer"
		svc.Spec.Selector = map[string]string{"app": p.Name}
		for _, port := range p.Ports {
			svc.Spec.Ports = append(svc.Spec.Ports, map[string]any{
				"name": fmt.Sprintf("%s-%d", strings.ToLower(port.Protocol), port.Host), "port": port.Host, "targetPort": port.Container, "protocol": port.Protocol,
			})
		}
		docs = append(docs, svc)
	}

	var parts []string
	for _, doc := range docs {
		out, _ := yaml.Marshal(doc)
		parts = append(parts, strings.TrimSpace(string(out)))
	}
	return strings.Join(parts, "\n---\n") + "\n"
}

// ----- Handlers -----

func (s *server) handleK8sMovePlan(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !containerRef.MatchString(id) {
		writeError(w, http.StatusBadRequest, "invalid container")
		return
	}
	replicas, _ := strconv.Atoi(r.URL.Query().Get("replicas"))
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()
	p, err := s.movePlanFor(ctx, id, replicas)
	if err != nil {
		writeError(w, http.StatusBadGateway, err.Error())
		return
	}
	if k3sInstalled() {
		if _, _, err := kubectl(ctx, "", "get", "deployment", p.Name, "-n", moveNamespace, "-o", "name"); err == nil {
			p.Blockers = append(p.Blockers, moveNote{"Kubernetes already has an app called {0}.", []string{p.Name}})
		}
	}
	writeJSON(w, http.StatusOK, p)
}

func (s *server) handleK8sMove(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Container string `json:"container"`
		Replicas  int    `json:"replicas"`
	}
	if decodeJSON(r, &req) != nil || !containerRef.MatchString(req.Container) {
		writeError(w, http.StatusBadRequest, "invalid request")
		return
	}
	if !k3sInstalled() {
		writeError(w, http.StatusConflict, "Install Kubernetes first.")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	p, err := s.movePlanFor(ctx, req.Container, req.Replicas)
	cancel()
	if err != nil {
		writeError(w, http.StatusBadGateway, err.Error())
		return
	}
	if len(p.Blockers) > 0 {
		writeError(w, http.StatusConflict, p.Blockers[0].String())
		return
	}
	if _, err := startFuncJob(moveJob, "Moving "+p.Container+" to Kubernetes", func(ctx context.Context, logf func(string, ...any)) error {
		return s.moveToK8s(ctx, logf, p)
	}); err != nil {
		writeJobError(w, err)
		return
	}
	w.WriteHeader(http.StatusAccepted)
}

func (s *server) moveToK8s(ctx context.Context, logf func(string, ...any), p k8sMovePlan) (err error) {
	c, err := s.docker.inspectContainer(ctx, p.Container)
	if err != nil {
		return err
	}
	if _, _, err := kubectl(ctx, "", "get", "deployment", p.Name, "-n", moveNamespace, "-o", "name"); err == nil {
		return fmt.Errorf("Kubernetes already has an app called %s", p.Name)
	}
	logf("Copying the image %s from Docker to Kubernetes…", p.Image)
	if err := s.copyImage(ctx, p.Image, p.K8sImage); err != nil {
		return err
	}
	logf("$ kubectl apply -f - (namespace %s: Deployment%s)", moveNamespace, map[bool]string{true: ", Service", false: ""}[len(p.Ports) > 0])
	if out, _, err := kubectl(ctx, p.YAML, "apply", "-f", "-"); err != nil {
		return err
	} else {
		for _, line := range strings.Split(strings.TrimSpace(string(out)), "\n") {
			logf("  %s", line)
		}
	}

	// From here a failure puts everything back as it was.
	stopped := false
	defer func() {
		if err == nil {
			return
		}
		logf("Putting %s back on Docker…", p.Container)
		back := context.WithoutCancel(ctx)
		s.removeMoved(back, p.Name, logf)
		_ = s.docker.setRestartPolicy(back, c.ID, c.HostConfig.RestartPolicy.Name)
		if stopped && c.State.Running {
			if e := s.docker.startContainer(back, c.ID); e != nil {
				logf("Couldn’t start it again: %v", e)
			}
		}
	}()

	logf("Stopping the Docker container %s (it’s kept, to move back to)…", p.Container)
	// Docker mustn't start it again when the server restarts.
	if err := s.docker.setRestartPolicy(ctx, c.ID, "no"); err != nil {
		return err
	}
	if c.State.Running {
		if err := s.docker.stopContainer(ctx, c.ID); err != nil {
			return err
		}
		stopped = true
	}

	logf("Waiting for %d %s to start…", p.Replicas, map[bool]string{true: "copy", false: "copies"}[p.Replicas == 1])
	if err := s.waitRollout(ctx, p.Name, logf); err != nil {
		return err
	}
	for _, port := range p.Ports {
		if port.Protocol == "TCP" {
			if waitPort(ctx, port.Host, 30*time.Second) {
				logf("Port %d answers.", port.Host)
			} else {
				logf("Port %d isn’t answering yet; the app may still be starting.", port.Host)
			}
		}
	}
	logf("Done: %s runs on Kubernetes.", p.Name)
	return nil
}

// withTag gives an image name its implicit tag: "nginx" is "nginx:latest".
func withTag(image string) string {
	if strings.Contains(image, "@") || strings.Contains(image[strings.LastIndex(image, "/")+1:], ":") {
		return image
	}
	return image + ":latest"
}

// stampImage dates an image's tag (my-site:latest → my-site:latest-20261204-220130): each copy
// in Kubernetes gets a name of its own, so the build before stays there to roll back to.
func stampImage(image string, t time.Time) string {
	if strings.Contains(image, "@") {
		return image
	}
	return withTag(image) + "-" + t.Format("20060102-150405")
}

// fullImageRef is an image name as containerd keeps it: nginx → docker.io/library/nginx:latest.
func fullImageRef(image string) string {
	image = withTag(image)
	first, _, hasSlash := strings.Cut(image, "/")
	switch {
	case !hasSlash:
		return "docker.io/library/" + image
	case !strings.ContainsAny(first, ".:") && first != "localhost":
		return "docker.io/" + image
	}
	return image
}

// copyImage streams an image out of Docker (docker save) into k3s's containerd (ctr import),
// and names the copy as (dated) for Kubernetes.
func (s *server) copyImage(ctx context.Context, image, as string) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://docker/images/get?"+url.Values{"names": {image}}.Encode(), nil)
	if err != nil {
		return err
	}
	// Big images outlast the client's usual timeout.
	res, err := (&http.Client{Transport: s.docker.http.Transport}).Do(req)
	if err != nil {
		return fmt.Errorf("docker: %w", err)
	}
	defer res.Body.Close()
	if res.StatusCode >= 300 {
		raw, _ := io.ReadAll(io.LimitReader(res.Body, 4096))
		return fmt.Errorf("docker save %s: %s", image, strings.TrimSpace(string(raw)))
	}
	cmd := exec.CommandContext(ctx, k3sBinary, "ctr", "-n", "k8s.io", "images", "import", "-")
	cmd.Stdin = res.Body
	if out, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("importing into Kubernetes: %s", strings.TrimSpace(string(out)))
	}
	if as == "" || fullImageRef(as) == fullImageRef(image) {
		return nil
	}
	if out, err := exec.CommandContext(ctx, k3sBinary, "ctr", "-n", "k8s.io", "images", "tag", "--force", fullImageRef(image), fullImageRef(as)).CombinedOutput(); err != nil {
		return fmt.Errorf("naming the copy %s: %s", as, strings.TrimSpace(string(out)))
	}
	return nil
}

// waitRollout waits for a moved app's Deployment, and on failure says why its pods didn't start.
func (s *server) waitRollout(ctx context.Context, name string, logf func(string, ...any)) error {
	_, _, err := kubectl(ctx, "", "rollout", "status", "deployment/"+name, "-n", moveNamespace, "--timeout=180s")
	if err == nil {
		return nil
	}
	reason := err.Error()
	if out, _, e := kubectl(ctx, "", "get", "pods", "-n", moveNamespace, "-l", "app="+name, "-o",
		`jsonpath={range .items[*]}{.metadata.name}{" "}{.status.containerStatuses[0].state.waiting.reason}{" "}{.status.containerStatuses[0].state.waiting.message}{"\n"}{end}`); e == nil {
		for _, line := range strings.Split(strings.TrimSpace(string(out)), "\n") {
			if strings.TrimSpace(line) != "" {
				logf("  %s", line)
			}
		}
	}
	if out, _, e := kubectl(ctx, "", "logs", "deployment/"+name, "-n", moveNamespace, "--tail=15"); e == nil && len(out) > 0 {
		logf("Its last output:")
		for _, line := range strings.Split(strings.TrimSpace(string(out)), "\n") {
			logf("  %s", line)
		}
	}
	return errors.New("it didn’t start on Kubernetes: " + reason)
}

func waitPort(ctx context.Context, port int, limit time.Duration) bool {
	deadline := time.Now().Add(limit)
	for time.Now().Before(deadline) && ctx.Err() == nil {
		if conn, err := net.DialTimeout("tcp", fmt.Sprintf("127.0.0.1:%d", port), time.Second); err == nil {
			conn.Close()
			return true
		}
		time.Sleep(500 * time.Millisecond)
	}
	return false
}

// removeMoved deletes what a move made, and waits for its ports to be let go.
func (s *server) removeMoved(ctx context.Context, name string, logf func(string, ...any)) {
	sel := labelFromDocker + "=" + name
	if _, shown, err := kubectl(ctx, "", "delete", "deployment,service,secret", "-n", moveNamespace, "-l", sel, "--wait=true", "--timeout=90s"); err != nil {
		logf("$ %s: %v", shown, err)
	} else {
		logf("$ %s", shown)
	}
	// ServiceLB's port forwarders (kube-system) go a moment after their Service.
	for range 30 {
		out, _, err := kubectl(ctx, "", "get", "pods", "-n", "kube-system", "-l", "svccontroller.k3s.cattle.io/svcname="+name, "-o", "name")
		if err != nil || strings.TrimSpace(string(out)) == "" {
			return
		}
		time.Sleep(time.Second)
	}
}

type movedDeployment struct {
	Metadata struct {
		Name              string            `json:"name"`
		CreationTimestamp string            `json:"creationTimestamp"`
		Annotations       map[string]string `json:"annotations"`
	} `json:"metadata"`
	Spec struct {
		Replicas *int `json:"replicas"`
		Strategy struct {
			Type string `json:"type"`
		} `json:"strategy"`
		Template struct {
			Spec struct {
				Containers []struct {
					Name  string `json:"name"`
					Image string `json:"image"`
				} `json:"containers"`
			} `json:"spec"`
		} `json:"template"`
	} `json:"spec"`
	Status struct {
		ReadyReplicas int `json:"readyReplicas"`
	} `json:"status"`
}

func movedOne(ctx context.Context, name string) (movedDeployment, error) {
	var d movedDeployment
	if !k8sName.MatchString(name) {
		return d, errors.New("invalid name")
	}
	out, _, err := kubectl(ctx, "", "get", "deployment", name, "-n", moveNamespace, "-o", "json")
	if err != nil {
		return d, err
	}
	if err := json.Unmarshal(out, &d); err != nil {
		return d, err
	}
	if d.Metadata.Annotations[annoContainer] == "" {
		return d, fmt.Errorf("%s wasn’t moved from Docker", name)
	}
	return d, nil
}

func (s *server) handleK8sMoveBack(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Name string `json:"name"`
	}
	if decodeJSON(r, &req) != nil {
		writeError(w, http.StatusBadRequest, "invalid request")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	d, err := movedOne(ctx, req.Name)
	if err != nil {
		cancel()
		writeError(w, http.StatusNotFound, err.Error())
		return
	}
	container := d.Metadata.Annotations[annoContainer]
	c, err := s.docker.inspectContainer(ctx, container)
	cancel()
	if err != nil {
		writeError(w, http.StatusConflict, fmt.Sprintf("The Docker container %s isn’t there any more, so there’s nothing to move back to.", container))
		return
	}
	restart := d.Metadata.Annotations[annoRestart]
	if _, err := startFuncJob(moveJob, "Moving "+container+" back to Docker", func(ctx context.Context, logf func(string, ...any)) error {
		logf("Removing %s from Kubernetes…", req.Name)
		s.removeMoved(ctx, req.Name, logf)
		logf("Starting the Docker container %s…", container)
		if err := s.docker.startContainer(ctx, c.ID); err != nil {
			return err
		}
		if restart != "" {
			if err := s.docker.setRestartPolicy(ctx, c.ID, restart); err != nil {
				logf("Couldn’t set its restart policy back to %s: %v", restart, err)
			}
		}
		if back, err := s.docker.inspectContainer(ctx, c.ID); err == nil {
			for _, binds := range back.HostConfig.PortBindings {
				for _, b := range binds {
					if port, _ := strconv.Atoi(b.HostPort); port > 0 && waitPort(ctx, port, 20*time.Second) {
						logf("Port %d answers.", port)
						break
					}
				}
			}
		}
		logf("Done: %s runs on Docker again.", container)
		return nil
	}); err != nil {
		writeJobError(w, err)
		return
	}
	w.WriteHeader(http.StatusAccepted)
}

// handleK8sMoveUpdate takes a new build of a moved app's image from Docker and rolls it out,
// a copy at a time.
func (s *server) handleK8sMoveUpdate(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Name string `json:"name"`
	}
	if decodeJSON(r, &req) != nil {
		writeError(w, http.StatusBadRequest, "invalid request")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	d, err := movedOne(ctx, req.Name)
	cancel()
	if err != nil {
		writeError(w, http.StatusNotFound, err.Error())
		return
	}
	if len(d.Spec.Template.Spec.Containers) == 0 {
		writeError(w, http.StatusConflict, "it has no container")
		return
	}
	container := d.Spec.Template.Spec.Containers[0].Name
	image := d.Metadata.Annotations[annoImage]
	if image == "" {
		image = d.Spec.Template.Spec.Containers[0].Image
	}
	if _, err := startFuncJob(moveJob, "Updating "+req.Name+" from Docker", func(ctx context.Context, logf func(string, ...any)) error {
		logf("Copying the image %s from Docker to Kubernetes…", image)
		stamped := stampImage(image, time.Now())
		if err := s.copyImage(ctx, image, stamped); err != nil {
			return err
		}
		// A new tag makes a new revision, which Roll Back can go back from.
		_, shown, err := kubectl(ctx, "", "set", "image", "deployment/"+req.Name, container+"="+stamped, "-n", moveNamespace)
		logf("$ %s", shown)
		if err != nil {
			return err
		}
		if d.Spec.Strategy.Type == "Recreate" {
			logf("Replacing it (it writes to a folder, so the old copy stops first)…")
		} else {
			logf("Replacing the copies one at a time; the app keeps answering…")
		}
		if err := s.waitRollout(ctx, req.Name, logf); err != nil {
			return err
		}
		logf("Done: %s runs the new build.", req.Name)
		return nil
	}); err != nil {
		writeJobError(w, err)
		return
	}
	w.WriteHeader(http.StatusAccepted)
}

type movedApp struct {
	Name      string `json:"name"`
	Container string `json:"container"`
	Image     string `json:"image"`
	Desired   int    `json:"desired"`
	Ready     int    `json:"ready"`
	Ports     []int  `json:"ports"`
	Stateful  bool   `json:"stateful"`
	// The Docker container's state: exited (as it should be), running (started again, beside
	// the Kubernetes one) or missing (removed: there's no way back).
	DockerState string `json:"dockerState"`
	Created     string `json:"created"`
}

func (s *server) handleK8sMoved(w http.ResponseWriter, r *http.Request) {
	list := []movedApp{}
	if !k3sInstalled() {
		writeJSON(w, http.StatusOK, list)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	out, _, err := kubectl(ctx, "", "get", "deployments,services", "-n", moveNamespace, "-l", labelFromDocker, "-o", "json")
	if err != nil {
		writeJSON(w, http.StatusOK, list)
		return
	}
	var items struct {
		Items []json.RawMessage `json:"items"`
	}
	_ = json.Unmarshal(out, &items)
	ports := map[string][]int{}
	var deployments []movedDeployment
	for _, raw := range items.Items {
		var head struct {
			Kind     string `json:"kind"`
			Metadata struct {
				Name string `json:"name"`
			} `json:"metadata"`
			Spec struct {
				Ports []struct {
					Port int `json:"port"`
				} `json:"ports"`
			} `json:"spec"`
		}
		_ = json.Unmarshal(raw, &head)
		switch head.Kind {
		case "Service":
			for _, p := range head.Spec.Ports {
				ports[head.Metadata.Name] = append(ports[head.Metadata.Name], p.Port)
			}
		case "Deployment":
			var d movedDeployment
			if json.Unmarshal(raw, &d) == nil {
				deployments = append(deployments, d)
			}
		}
	}
	states := map[string]string{}
	if cs, err := s.docker.containers(ctx); err == nil {
		for _, c := range cs {
			states[c.name()] = c.State
		}
	}
	for _, d := range deployments {
		a := movedApp{Name: d.Metadata.Name, Container: d.Metadata.Annotations[annoContainer], Ready: d.Status.ReadyReplicas,
			Ports: ports[d.Metadata.Name], Stateful: d.Spec.Strategy.Type == "Recreate", Created: d.Metadata.CreationTimestamp}
		if a.Ports == nil {
			a.Ports = []int{}
		}
		if d.Spec.Replicas != nil {
			a.Desired = *d.Spec.Replicas
		}
		if len(d.Spec.Template.Spec.Containers) > 0 {
			a.Image = d.Spec.Template.Spec.Containers[0].Image
		}
		if from := d.Metadata.Annotations[annoImage]; from != "" {
			a.Image = from
		}
		switch st := states[a.Container]; st {
		case "":
			a.DockerState = "missing"
		case "running", "restarting":
			a.DockerState = "running"
		default:
			a.DockerState = "exited"
		}
		list = append(list, a)
	}
	slices.SortFunc(list, func(a, b movedApp) int { return strings.Compare(a.Name, b.Name) })
	writeJSON(w, http.StatusOK, list)
}
