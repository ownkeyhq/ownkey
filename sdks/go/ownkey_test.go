package ownkey_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/ownkeyhq/ownkey/sdks/go"
)

const (
	publicKey   = "l-LIz8EVkML-WamN7Bg1-BEjxhpePGuezxkDK0Am4yU"
	license     = "eyJ2IjoxLCJwcm9kdWN0X2lkIjoicHJkX2RlbW8iLCJwbGFuX2lkIjoicGxuX3RlYW0iLCJpbnN0YW5jZV9pZCI6ImQwMzBiODcyLTQyMDAtNGQ2ZC1iMjczLTI5ODFiMDNjYTkzMiIsImZlYXR1cmVzIjpbImV4cG9ydC5wZGYiLCJzeW5jIl0sInBhaWRfdW50aWwiOm51bGwsInRyaWFsIjpmYWxzZSwiZmluZ2VycHJpbnRfaGFzaCI6IjgwNjZmNTljOTFjMzk1MTMxOTlhZjQ1ZmJjODMwNDE4MGU0ZWY2ZDRlMzYwMWI0ZDY3Y2U1NTQ4ZmEwYjgyOWYiLCJpYXQiOjE3OTk5OTk0MDAsImV4cCI6MTgwMDAwMzYwMH0.CEPsIqa8x91gLv7jlj47iK3X4EzZqca2MjWaOGT-jt19PRFNr30MsW225ZZM2l64pzKmjWtGMe3KfzezNxPYAA"
	instance    = "d030b872-4200-4d6d-b273-2981b03ca932"
	fingerprint = "demo-Installation-42"
	product     = "prd_demo"
	now         = 1800000000
)

func TestOffline(t *testing.T) {
	c := ownkey.Client{ProductID: product, Fingerprint: fingerprint}
	for _, ts := range []int64{1799999400, now, 1800003599} {
		a, err := c.VerifyOffline(publicKey, license, instance, time.Unix(ts, 0))
		if err != nil || !slices.Equal(a.Features, []string{"export.pdf", "sync"}) || a.PlanID != "pln_team" {
			t.Fatalf("%+v: %v", a, err)
		}
	}
	for _, bad := range []struct {
		key, token, id, product, fp string
		ts                          int64
	}{
		{publicKey, license, instance, product, fingerprint, 1799999399},
		{publicKey, license, instance, product, fingerprint, 1800003600},
		{publicKey, license, "other", product, fingerprint, now},
		{publicKey, license, instance, "other", fingerprint, now},
		{publicKey, license, instance, product, strings.ToLower(fingerprint), now},
		{"a" + publicKey[1:], license, instance, product, fingerprint, now},
		{publicKey, strings.Replace(license, ".C", ".D", 1), instance, product, fingerprint, now},
		{publicKey, license + "=", instance, product, fingerprint, now},
		{"short", license, instance, product, fingerprint, now},
	} {
		c := ownkey.Client{ProductID: bad.product, Fingerprint: bad.fp}
		if _, err := c.VerifyOffline(bad.key, bad.token, bad.id, time.Unix(bad.ts, 0)); !errors.Is(err, ownkey.ErrInvalidLicense) {
			t.Errorf("expected invalid license, got %v", err)
		}
	}
}

func TestCheckTimeout(t *testing.T) {
	release := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		<-release
	}))
	defer server.Close()
	defer close(release)
	c := ownkey.Client{BaseURL: server.URL, ProductID: product, Fingerprint: fingerprint, HTTP: &http.Client{Timeout: 50 * time.Millisecond}}
	d := ownkey.Device{InstanceID: instance, DeviceToken: "token"}
	var offline *ownkey.TransportError
	if _, err := c.Check(context.Background(), d); !errors.As(err, &offline) {
		t.Fatalf("client timeout: %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := c.Check(ctx, d); !errors.Is(err, context.Canceled) || errors.As(err, &offline) {
		t.Fatalf("caller cancellation: %v", err)
	}
}

func TestDeviceFlow(t *testing.T) {
	const credential = `{"instance_id":"i","device_token":"token"}`
	requests := []struct {
		action   string
		fields   map[string]string
		status   int
		response string
	}{
		{"start", map[string]string{}, 200, `{"user_code":"ABC","device_code":"code","verification_uri":"https://example.org","interval":5,"expires_at":"2027-01-01T00:00:00Z"}`},
		{"poll", map[string]string{"device_code": "code"}, 409, `{"error":{"code":"authorization_pending"}}`},
		{"poll", map[string]string{"device_code": "code"}, 200, credential},
		{"activate", map[string]string{"key": "secret"}, 200, credential},
		{"check", map[string]string{"device_token": "token"}, 200, `{"instance_id":"i","product_id":"prd_demo","plan_id":"p","features":[],"paid_until":"2027-02-01T00:00:00Z","trial":true,"offline_license":"saved"}`},
		{"check", map[string]string{"device_token": "token"}, 200, `{"instance_id":"i","product_id":"prd_demo","plan_id":"p","features":[],"paid_until":null,"trial":true,"offline_license":"saved"}`},
		{"deactivate", map[string]string{"device_token": "token"}, 200, `{"deactivated":true}`},
		{"check", map[string]string{"device_token": "token"}, 403, `{"error":{"code":"invalid_device"}}`},
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		step := requests[0]
		requests = requests[1:]
		step.fields["fingerprint"] = fingerprint
		var got map[string]string
		if r.Method != "POST" || r.RequestURI != "/v1/products/prd_demo/devices/"+step.action || r.Header.Get("Authorization") != "" || json.NewDecoder(r.Body).Decode(&got) != nil || !maps.Equal(got, step.fields) {
			t.Errorf("unexpected request for %s", step.action)
		}
		w.WriteHeader(step.status)
		fmt.Fprint(w, step.response)
	}))
	defer server.Close()
	ctx := context.Background()
	c := ownkey.Client{BaseURL: server.URL, ProductID: product, Fingerprint: fingerprint}
	ch, err := c.Start(ctx)
	if err != nil || ch.Interval != 5 {
		t.Fatalf("start: %v", err)
	}
	if _, err = c.Poll(ctx, ch.DeviceCode); !errors.Is(err, ownkey.ErrPending) {
		t.Fatalf("poll: %v", err)
	}
	d, err := c.Poll(ctx, ch.DeviceCode)
	if err != nil {
		t.Fatal(err)
	}
	if keyed, err := c.Activate(ctx, "secret"); err != nil || keyed != d {
		t.Fatalf("activate: %v", err)
	}
	if check, err := c.Check(ctx, d); err != nil || !check.Trial || check.OfflineLicense == nil || *check.OfflineLicense != "saved" {
		t.Fatalf("check: %v", err)
	}
	if _, err := c.Check(ctx, d); err == nil {
		t.Fatal("accepted a trial without an end")
	}
	if err := c.Deactivate(ctx, d); err != nil {
		t.Fatal(err)
	}
	var denied *ownkey.APIError
	if _, err := c.Check(ctx, d); !errors.As(err, &denied) || denied.Status != 403 || denied.Code != "invalid_device" {
		t.Fatalf("denial: %v", err)
	}
	server.Close()
	var offline *ownkey.TransportError
	if _, err := c.Check(ctx, d); !errors.As(err, &offline) {
		t.Fatalf("disconnect: %v", err)
	}
}
