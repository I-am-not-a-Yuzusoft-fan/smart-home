// Command microbench exercises two local copies of one smart-home channel.
// Use a fresh, disposable test database. The command creates simulated devices
// and users and never contacts a host outside the two requested loopback ports.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"
)

const lampsPerHome = 8

type config struct {
	Ports    [2]int `json:"ports"`
	Homes    int    `json:"homes"`
	Workers  int    `json:"workers"`
	Requests int    `json:"requests,omitempty"`
	Duration string `json:"duration,omitempty"`
	Failures bool   `json:"failures"`
	Rate     int    `json:"requestedRps,omitempty"`
	duration time.Duration
}

func parseConfig(args []string) (config, error) {
	var c config
	flags := flag.NewFlagSet("microbench", flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	ports := flags.String("ports", "18841,18842", "two distinct TCP ports on 127.0.0.1")
	flags.IntVar(&c.Homes, "homes", 3, "1, 2 or 3 households")
	flags.IntVar(&c.Workers, "workers", 24, "parallel workers")
	flags.IntVar(&c.Requests, "requests", 1500, "requests in a fixed-count run")
	flags.DurationVar(&c.duration, "duration", 0, "run duration, e.g. 15m")
	flags.BoolVar(&c.Failures, "failures", false, "expect explicit unavailable responses from a separately configured failing simulator")
	flags.IntVar(&c.Rate, "rate", 0, "aggregate requests/sec; 0 for unpaced load")
	usage := errors.New("microbench --ports 18841,18842 --homes 1|2|3 --workers 24 [--requests 1500 | --duration 15m --rate 8] [--failures]")
	if err := flags.Parse(args); err != nil || flags.NArg() != 0 {
		return c, usage
	}
	parts := strings.Split(*ports, ",")
	if len(parts) != 2 {
		return c, usage
	}
	for i, s := range parts {
		p, err := strconv.Atoi(s)
		if err != nil || strconv.Itoa(p) != s || p < 1 || p > 65535 {
			return c, usage
		}
		c.Ports[i] = p
	}
	if c.Ports[0] == c.Ports[1] || c.Homes < 1 || c.Homes > 3 || c.Workers < 1 || c.Workers > 256 || c.Rate < 0 || c.Rate > 10000 {
		return c, usage
	}
	supplied := map[string]bool{}
	flags.Visit(func(f *flag.Flag) { supplied[f.Name] = true })
	if supplied["duration"] {
		if supplied["requests"] || c.duration <= 0 || c.duration > 24*time.Hour {
			return c, usage
		}
		c.Duration = c.duration.String()
		c.Requests = 0
	} else if c.Requests < 1 || c.Requests > 10000000 {
		return c, usage
	}
	return c, nil
}

type localClient struct {
	http  *http.Client
	hosts [2]string
}

func newClient(c config) *localClient {
	var hosts [2]string
	for i, port := range c.Ports {
		hosts[i] = "127.0.0.1:" + strconv.Itoa(port)
	}
	d := net.Dialer{Timeout: 3 * time.Second}
	tr := &http.Transport{
		Proxy: nil, MaxIdleConns: 2*c.Workers + 16, MaxIdleConnsPerHost: c.Workers + 8,
		MaxResponseHeaderBytes: 32 << 10, ResponseHeaderTimeout: 12 * time.Second, IdleConnTimeout: 45 * time.Second,
		DialContext: func(ctx context.Context, network, address string) (net.Conn, error) {
			if network != "tcp" || (address != hosts[0] && address != hosts[1]) {
				return nil, errors.New("loopback endpoints only")
			}
			return d.DialContext(ctx, "tcp4", address)
		},
	}
	return &localClient{hosts: hosts, http: &http.Client{Transport: tr, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}}
}

type response struct {
	status int
	body   []byte
	cookie *http.Cookie
}

func (c *localClient) do(ctx context.Context, server int, cookie *http.Cookie, path string, payload any) response {
	method := http.MethodGet
	var body io.Reader
	if payload != nil {
		encoded, err := json.Marshal(payload)
		if err != nil {
			return response{}
		}
		method = http.MethodPost
		body = strings.NewReader(string(encoded))
	}
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, method, "http://"+c.hosts[server]+path, body)
	if err != nil {
		return response{}
	}
	if cookie != nil {
		req.AddCookie(cookie)
	}
	if payload != nil {
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-Requested-With", "fetch")
	}
	raw, err := c.http.Do(req)
	if err != nil {
		return response{}
	}
	defer raw.Body.Close()
	const maxResponse = 2 << 20
	data, err := io.ReadAll(io.LimitReader(raw.Body, maxResponse+1))
	if err != nil || len(data) > maxResponse {
		return response{}
	}
	out := response{status: raw.StatusCode, body: data}
	if path == "/api/auth/register" {
		for _, v := range raw.Cookies() {
			if v.Name == "session" && v.Value != "" && v.HttpOnly {
				out.cookie = &http.Cookie{Name: v.Name, Value: v.Value}
			}
		}
	}
	return out
}

// Do not include raw HTTP failures, headers, credentials or URLs in reports.
// Each step name is a compile-time diagnostic string.
func failure(step string, status int) error { return fmt.Errorf("%s (HTTP %d)", step, status) }

type report struct {
	Config         config        `json:"config"`
	Passed         bool          `json:"passed"`
	Failure        string        `json:"failure,omitempty"`
	Checks         checks        `json:"checks"`
	Faults         *faultSummary `json:"faultChecks,omitempty"`
	Load           loadSummary   `json:"load"`
	WS             wsSummary     `json:"websocket"`
	ElapsedSeconds float64       `json:"elapsedSeconds"`
}

func run(ctx context.Context, c config, code string) (r report) {
	start := time.Now()
	r.Config = c
	client := newClient(c)
	defer client.http.CloseIdleConnections()
	suite := scenario{client: client, result: &r}
	if err := suite.exercise(ctx, c, code); err != nil {
		r.Failure = err.Error()
	}
	r.Passed = r.Failure == "" && r.Load.Unexpected == 0 && r.Load.Success > 0
	r.ElapsedSeconds = time.Since(start).Seconds()
	return r
}

func main() {
	c, err := parseConfig(os.Args[1:])
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(2)
	}
	code := os.Getenv("HOUSEHOLD_REGISTRATION_CODE")
	if len(strings.TrimSpace(code)) < 16 {
		fmt.Fprintln(os.Stderr, "Set HOUSEHOLD_REGISTRATION_CODE on local test servers and client.")
		os.Exit(2)
	}
	result := run(context.Background(), c, code)
	if json.NewEncoder(os.Stdout).Encode(result) != nil || !result.Passed {
		os.Exit(1)
	}
}
