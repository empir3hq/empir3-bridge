package main

import (
	"errors"
	"path/filepath"
	"testing"
	"time"
)

// Phase A update-channel policy: a valid signature alone must not let a held,
// staged or test manifest, or an old replayed one, change the Windows runtime.

func signedPolicyManifest(t *testing.T, mutate func(map[string]string)) *Manifest {
	t.Helper()
	pub, priv := testKey(t)
	fields := fullFixture()
	fields["publishedAt"] = "2026-12-01T00:00:00.000Z"
	if mutate != nil {
		mutate(fields)
	}
	m, err := ParseAndVerifyManifest(signFixture(t, priv, fields), pub)
	if err != nil {
		t.Fatalf("fixture did not verify: %v", err)
	}
	return m
}

func TestLegacyStubRejectsHeldSchema3(t *testing.T) {
	m := signedPolicyManifest(t, func(f map[string]string) {
		f["schemaVersion"] = "3"
		f["releaseChannel"] = "test"
		f["rolloutState"] = "hold"
		f["rolloutPercent"] = "0"
	})
	if err := legacyStubEligible(m); !errors.Is(err, errManifestNotLegacyEligible) {
		t.Fatalf("held test-channel schema 3 manifest was accepted by the stub: %v", err)
	}
	if err := acceptManifestPolicy(m, time.Time{}); !errors.Is(err, errManifestNotLegacyEligible) {
		t.Fatalf("acceptManifestPolicy accepted a held manifest: %v", err)
	}
}

func TestLegacyStubRejectsStagedProductionSchema3(t *testing.T) {
	for _, c := range []struct{ state, percent, channel string }{
		{"staged", "25", "production"},
		{"live", "50", "production"},
		{"live", "100", "beta"},
		{"rollback", "100", "production"},
	} {
		m := signedPolicyManifest(t, func(f map[string]string) {
			f["schemaVersion"] = "3"
			f["releaseChannel"] = c.channel
			f["rolloutState"] = c.state
			f["rolloutPercent"] = c.percent
		})
		if err := legacyStubEligible(m); !errors.Is(err, errManifestNotLegacyEligible) {
			t.Fatalf("schema 3 %s/%s/%s accepted: %v", c.channel, c.state, c.percent, err)
		}
	}
}

func TestLegacyStubRejectsUnknownSchema(t *testing.T) {
	m := signedPolicyManifest(t, func(f map[string]string) { f["schemaVersion"] = "9" })
	if err := legacyStubEligible(m); !errors.Is(err, errManifestNotLegacyEligible) {
		t.Fatalf("unknown schema accepted: %v", err)
	}
}

func TestLegacyStubAcceptsLiveProductionSchema3(t *testing.T) {
	m := signedPolicyManifest(t, func(f map[string]string) {
		f["schemaVersion"] = "3"
		f["releaseChannel"] = "production"
		f["rolloutState"] = "live"
		f["rolloutPercent"] = "100"
	})
	if err := acceptManifestPolicy(m, time.Time{}); err != nil {
		t.Fatalf("fully-live production schema 3 rejected: %v", err)
	}
}

func TestLegacyStubAcceptsSchema2(t *testing.T) {
	m := signedPolicyManifest(t, nil)
	if err := acceptManifestPolicy(m, time.Time{}); err != nil {
		t.Fatalf("schema 2 manifest rejected: %v", err)
	}
}

func TestFreshnessRejectsOlderPublishedAt(t *testing.T) {
	m := signedPolicyManifest(t, nil)
	high := time.Date(2026, 12, 2, 0, 0, 0, 0, time.UTC)
	if err := checkFreshness(m, high); !errors.Is(err, errManifestStale) {
		t.Fatalf("older manifest accepted after a newer one: %v", err)
	}
	// Equal is the live manifest fetched again on the next launch.
	same := time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)
	if err := checkFreshness(m, same); err != nil {
		t.Fatalf("re-fetching the same manifest was rejected: %v", err)
	}
}

func TestFreshnessRejectsMissingPublishedAt(t *testing.T) {
	m := signedPolicyManifest(t, func(f map[string]string) { delete(f, "publishedAt") })
	if err := checkFreshness(m, time.Time{}); !errors.Is(err, errManifestStale) {
		t.Fatalf("manifest without publishedAt accepted: %v", err)
	}
	bad := signedPolicyManifest(t, func(f map[string]string) { f["publishedAt"] = "yesterday" })
	if err := checkFreshness(bad, time.Time{}); !errors.Is(err, errManifestStale) {
		t.Fatalf("manifest with malformed publishedAt accepted: %v", err)
	}
}

func TestHighWaterIsMonotonic(t *testing.T) {
	path := filepath.Join(t.TempDir(), "payload", "manifest-highwater.json")
	if !readManifestHighWater(path).IsZero() {
		t.Fatal("missing high-water file must read as zero")
	}
	newer := signedPolicyManifest(t, func(f map[string]string) { f["publishedAt"] = "2026-12-05T00:00:00.000Z" })
	older := signedPolicyManifest(t, func(f map[string]string) { f["publishedAt"] = "2026-11-01T00:00:00.000Z" })
	if err := writeManifestHighWater(path, newer); err != nil {
		t.Fatal(err)
	}
	if err := writeManifestHighWater(path, older); err != nil {
		t.Fatal(err)
	}
	got := readManifestHighWater(path)
	if !got.Equal(time.Date(2026, 12, 5, 0, 0, 0, 0, time.UTC)) {
		t.Fatalf("high-water moved backwards: %v", got)
	}
	if err := acceptManifestPolicy(older, got); !errors.Is(err, errManifestStale) {
		t.Fatalf("replayed older manifest accepted after the high-water: %v", err)
	}
}
