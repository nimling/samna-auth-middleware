//go:build dbtest

package echo_test

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/labstack/echo/v5"
	sdb "github.com/nimling/samna-auth-middleware/v2/disciple/sdb"
)

func TestPostAnalyticsCountCarriesTheDailyHashOfNetworkAndAgent(t *testing.T) {
	seed := []byte("count-seed-bytes")
	consentStub(t, false)
	t.Setenv("SAUTH_DEBUG_USER_ID", uuid.NewString())
	t.Setenv("SAUTH_DEBUG_PRIVATE_SEED", hex.EncodeToString(seed))
	if _, err := sdb.Init(echo.New().Logger); err != nil {
		t.Fatalf("connect: %v", err)
	}
	recorder, _ := postCountBatch(t, countBody, http.Header{})
	if len(recorder.records) != 1 {
		t.Fatalf("records = %d, want one count", len(recorder.records))
	}
	mac := hmac.New(sha256.New, seed)
	mac.Write([]byte(time.Now().UTC().Format(time.DateOnly) + "|192.0.2.1/32|count-agent"))
	if got, want := attributeOf(recorder.records[0].record, "user.hash"), hex.EncodeToString(mac.Sum(nil)); got != want {
		t.Fatalf("user.hash = %q, want %q", got, want)
	}
}
