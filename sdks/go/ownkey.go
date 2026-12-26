// Package ownkey activates an installation and checks its desktop license.
package ownkey

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"time"
)

type Client struct {
	BaseURL, ProductID, Fingerprint string
	HTTP                            *http.Client // Optional; redirects are never followed.
}

type Challenge struct {
	UserCode        string    `json:"user_code"`
	DeviceCode      string    `json:"device_code"`
	VerificationURI string    `json:"verification_uri"`
	ExpiresAt       time.Time `json:"expires_at"`
	Interval        int       `json:"interval"` // Seconds between polls.
}

type Device struct {
	DeviceToken string `json:"device_token"`
	InstanceID  string `json:"instance_id"`
}

type Access struct {
	ProductID  string     `json:"product_id"`
	PlanID     string     `json:"plan_id"`
	InstanceID string     `json:"instance_id"`
	Features   []string   `json:"features"`
	PaidUntil  *time.Time `json:"paid_until"`
	Trial      bool       `json:"trial"`
}

type CheckResult struct {
	Access
	OfflineLicense *string `json:"offline_license"`
}

var (
	ErrPending        = errors.New("ownkey: authorization pending")
	ErrInvalidLicense = errors.New("ownkey: invalid offline license")
	errResponse       = errors.New("ownkey: invalid response")
)

type APIError struct {
	Status int
	Code   string
}

func (e *APIError) Error() string { return fmt.Sprintf("ownkey: HTTP %d (%s)", e.Status, e.Code) }

// TransportError means there was no HTTP response, not an API denial.
type TransportError struct{ Err error }

func (e *TransportError) Error() string { return e.Err.Error() }
func (e *TransportError) Unwrap() error { return e.Err }

func (c Client) validContext() bool {
	return c.ProductID != "" && c.ProductID != "." && c.ProductID != ".." && c.Fingerprint != ""
}

func (c Client) post(ctx context.Context, action string, fields map[string]string, out any) error {
	if !c.validContext() {
		return errors.New("ownkey: product ID and fingerprint required")
	}
	fields["fingerprint"] = c.Fingerprint
	body, err := json.Marshal(fields)
	if err != nil {
		return err
	}
	endpoint := strings.TrimRight(c.BaseURL, "/") + "/v1/products/" + url.PathEscape(c.ProductID) + "/devices/" + action
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	client := http.Client{Timeout: 15 * time.Second}
	if c.HTTP != nil {
		client = *c.HTTP
	}
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	res, err := client.Do(req)
	if err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		var network *net.OpError
		var timeout net.Error
		if errors.As(err, &network) || errors.Is(err, context.DeadlineExceeded) || errors.Is(err, io.EOF) ||
			(errors.As(err, &timeout) && timeout.Timeout()) {
			return &TransportError{err}
		}
		return err
	}
	defer res.Body.Close()
	data, err := io.ReadAll(io.LimitReader(res.Body, 1<<20))
	if res.StatusCode != http.StatusOK {
		var failure struct{ Error struct{ Code string } }
		if err != nil || json.Unmarshal(data, &failure) != nil {
			return &APIError{Status: res.StatusCode}
		}
		if action == "poll" && res.StatusCode == 409 && failure.Error.Code == "authorization_pending" {
			return ErrPending
		}
		return &APIError{res.StatusCode, failure.Error.Code}
	}
	if err != nil || json.Unmarshal(data, out) != nil {
		return errResponse
	}
	return nil
}

func (c Client) Start(ctx context.Context) (Challenge, error) {
	var ch Challenge
	if err := c.post(ctx, "start", map[string]string{}, &ch); err != nil {
		return Challenge{}, err
	}
	if ch.DeviceCode == "" || ch.UserCode == "" || ch.VerificationURI == "" || ch.Interval <= 0 || ch.ExpiresAt.IsZero() {
		return Challenge{}, errResponse
	}
	return ch, nil
}

func (c Client) claim(ctx context.Context, action, name, value string) (Device, error) {
	var d Device
	if err := c.post(ctx, action, map[string]string{name: value}, &d); err != nil {
		return Device{}, err
	}
	if d.DeviceToken == "" || d.InstanceID == "" {
		return Device{}, errResponse
	}
	return d, nil
}

// Poll makes one attempt. Retry only ErrPending, after the challenge interval.
func (c Client) Poll(ctx context.Context, deviceCode string) (Device, error) {
	return c.claim(ctx, "poll", "device_code", deviceCode)
}

func (c Client) Activate(ctx context.Context, key string) (Device, error) {
	return c.claim(ctx, "activate", "key", key)
}

func (c Client) matches(a Access, instanceID string) bool {
	return a.ProductID == c.ProductID && a.InstanceID == instanceID && instanceID != "" && a.PlanID != "" &&
		a.Features != nil && !slices.Contains(a.Features, "") && (!a.Trial || a.PaidUntil != nil)
}

func (c Client) Check(ctx context.Context, device Device) (CheckResult, error) {
	var result CheckResult
	if err := c.post(ctx, "check", map[string]string{"device_token": device.DeviceToken}, &result); err != nil {
		return CheckResult{}, err
	}
	if !c.matches(result.Access, device.InstanceID) || (result.OfflineLicense != nil && *result.OfflineLicense == "") {
		return CheckResult{}, errResponse
	}
	return result, nil
}

func (c Client) Deactivate(ctx context.Context, device Device) error {
	var result struct{ Deactivated bool }
	if err := c.post(ctx, "deactivate", map[string]string{"device_token": device.DeviceToken}, &result); err != nil {
		return err
	}
	if !result.Deactivated {
		return errResponse
	}
	return nil
}

// VerifyOffline checks a saved license locally. Pin the raw Ed25519 public key
// (unpadded base64url) in the application, independently of the response.
func (c Client) VerifyOffline(publicKey, license, instanceID string, now time.Time) (Access, error) {
	payload, signature, ok := strings.Cut(license, ".")
	if !ok || !c.validContext() || len(publicKey) != 43 || len(signature) != 86 || strings.ContainsAny(payload, "\r\n") {
		return Access{}, ErrInvalidLicense
	}
	b64 := base64.RawURLEncoding.Strict()
	key, keyErr := b64.DecodeString(publicKey)
	sig, sigErr := b64.DecodeString(signature)
	if keyErr != nil || len(key) != ed25519.PublicKeySize || sigErr != nil || !ed25519.Verify(key, []byte(payload), sig) {
		return Access{}, ErrInvalidLicense
	}
	var claims struct {
		Access
		V               int    `json:"v"`
		FingerprintHash string `json:"fingerprint_hash"`
		Iat             int64  `json:"iat"`
		Exp             int64  `json:"exp"`
	}
	data, err := b64.DecodeString(payload)
	hash := sha256.Sum256([]byte(instanceID + ":" + c.Fingerprint))
	if err != nil || json.Unmarshal(data, &claims) != nil || claims.V != 1 || !c.matches(claims.Access, instanceID) ||
		claims.FingerprintHash != hex.EncodeToString(hash[:]) || claims.Iat <= 0 || now.Unix() < claims.Iat ||
		now.Unix() >= claims.Exp || claims.Exp-claims.Iat > 30*86400 ||
		(claims.PaidUntil != nil && claims.Exp > claims.PaidUntil.Unix()) {
		return Access{}, ErrInvalidLicense
	}
	return claims.Access, nil
}
