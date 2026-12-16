//go:build dbtest

package smw_test

import (
	"context"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/labstack/echo/v5"
	"github.com/nimling/samna-auth-middleware/v2/analytics"
	sdb "github.com/nimling/samna-auth-middleware/v2/disciple/sdb"
	"github.com/nimling/samna-auth-middleware/v2/smw"
)

func rateRequest(t *testing.T, mw echo.MiddlewareFunc, ip string, cookie string) *httptest.ResponseRecorder {
	t.Helper()
	ok := func(ctx *echo.Context) error { return ctx.NoContent(http.StatusOK) }
	e := echo.New()
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	req.RemoteAddr = net.JoinHostPort(ip, "1234")
	if cookie != "" {
		req.AddCookie(&http.Cookie{Name: analytics.AnonymousCookie, Value: cookie})
	}
	rec := httptest.NewRecorder()
	ctx := e.NewContext(req, rec)
	if err := mw(ok)(ctx); err != nil {
		e.HTTPErrorHandler(ctx, err)
	}
	return rec
}

func TestTheFallbackBudgetAnswers429WithRetryAfterPastTheRate(t *testing.T) {
	getCodeFixture(t)
	mw := smw.RateLimiter(uuid.NewString(), smw.RateBudget{Rate: 3, Burst: 3, Period: time.Minute})

	for i := range 3 {
		if rec := rateRequest(t, mw, "203.0.113.7", ""); rec.Code != http.StatusOK {
			t.Fatalf("request %d under the rate is served, got %d", i+1, rec.Code)
		}
	}
	rec := rateRequest(t, mw, "203.0.113.7", "")
	if rec.Code != http.StatusTooManyRequests {
		t.Fatalf("the request past the rate answers 429, got %d", rec.Code)
	}
	if wait, err := strconv.Atoi(rec.Header().Get("Retry-After")); err != nil || wait < 1 {
		t.Fatalf("a 429 carries Retry-After in whole seconds, got %q", rec.Header().Get("Retry-After"))
	}
	if rec := rateRequest(t, mw, "203.0.113.8", ""); rec.Code != http.StatusOK {
		t.Fatalf("another address holds its own budget, got %d", rec.Code)
	}
}

func TestAnIPv4AddressHoldsOneBudgetAndAnIPv6SixtyFourHoldsOne(t *testing.T) {
	getCodeFixture(t)
	mw := smw.RateLimiter(uuid.NewString(), smw.RateBudget{Rate: 1, Burst: 1, Period: time.Minute})

	if rec := rateRequest(t, mw, "2001:db8:1:2::1", ""); rec.Code != http.StatusOK {
		t.Fatalf("the first address of a /64 is served, got %d", rec.Code)
	}
	if rec := rateRequest(t, mw, "2001:db8:1:2:ffff:ffff:ffff:ffff", ""); rec.Code != http.StatusTooManyRequests {
		t.Fatalf("two addresses of one /64 share one partition, got %d", rec.Code)
	}
	if rec := rateRequest(t, mw, "2001:db8:1:3::1", ""); rec.Code != http.StatusOK {
		t.Fatalf("another /64 holds its own partition, got %d", rec.Code)
	}
}

func TestADifferentAnonymousCookieDoesNotGiveANewPartition(t *testing.T) {
	getCodeFixture(t)
	mw := smw.RateLimiter(uuid.NewString(), smw.RateBudget{Rate: 1, Burst: 1, Period: time.Minute})

	if rec := rateRequest(t, mw, "203.0.113.20", uuid.NewString()); rec.Code != http.StatusOK {
		t.Fatalf("the first request is served, got %d", rec.Code)
	}
	if rec := rateRequest(t, mw, "203.0.113.20", uuid.NewString()); rec.Code != http.StatusTooManyRequests {
		t.Fatalf("a new sauth_anonymous_id from the same address stays in the same partition, got %d", rec.Code)
	}
	if rec := rateRequest(t, mw, "203.0.113.20", ""); rec.Code != http.StatusTooManyRequests {
		t.Fatalf("no cookie stays in the same partition, got %d", rec.Code)
	}
}

func TestTheRateLimitHeadersAnswerAllowedAndRefusedRequests(t *testing.T) {
	getCodeFixture(t)
	mw := smw.RateLimiter(uuid.NewString(), smw.RateBudget{Rate: 2, Burst: 2, Period: time.Minute})

	allowed := rateRequest(t, mw, "203.0.113.50", "")
	if allowed.Code != http.StatusOK || allowed.Header().Get("X-RateLimit-Limit") != "2" || allowed.Header().Get("X-RateLimit-Remaining") != "1" {
		t.Fatalf("an allowed request carries the budget and what remains, got %d %v", allowed.Code, allowed.Header())
	}
	if reset, err := strconv.Atoi(allowed.Header().Get("X-RateLimit-Reset")); err != nil || reset < 1 || reset > 60 {
		t.Fatalf("an allowed request carries the seconds to reset, got %q", allowed.Header().Get("X-RateLimit-Reset"))
	}
	if allowed.Header().Get("Retry-After") != "" {
		t.Fatalf("an allowed request carries no Retry-After, got %q", allowed.Header().Get("Retry-After"))
	}

	rateRequest(t, mw, "203.0.113.50", "")
	refused := rateRequest(t, mw, "203.0.113.50", "")
	if refused.Code != http.StatusTooManyRequests || refused.Header().Get("X-RateLimit-Limit") != "2" || refused.Header().Get("X-RateLimit-Remaining") != "0" {
		t.Fatalf("a refused request carries the budget and none remaining, got %d %v", refused.Code, refused.Header())
	}
	if reset, err := strconv.Atoi(refused.Header().Get("X-RateLimit-Reset")); err != nil || reset < 1 {
		t.Fatalf("a refused request carries the seconds to reset, got %q", refused.Header().Get("X-RateLimit-Reset"))
	}
	if wait, err := strconv.Atoi(refused.Header().Get("Retry-After")); err != nil || wait < 1 {
		t.Fatalf("a refused request carries Retry-After, got %q", refused.Header().Get("Retry-After"))
	}
}

func TestARateLimitScopeOnTheAnonymousUsersClaimOverridesTheFallbackOnTheDisciple(t *testing.T) {
	f := getCodeFixture(t)
	ctx := context.Background()
	db := sdb.Instance()
	feature := uuid.NewString()

	var limits uuid.UUID
	if err := db.NewRaw(`
		SELECT (claimius.insert_claim(p_name => 'Limits', p_description => NULL, p_sa_access => 8,
		        p_sa_owner_id => ?0, p_sa_root_id => ?0, p_sa_created_by => ?1) -> 'claim' ->> 'id')::UUID
	`, f.org, f.owner).Scan(ctx, &limits); err != nil {
		t.Fatalf("limits claim: %v", err)
	}
	if _, err := db.ExecContext(ctx, `
		SELECT claimius.insert_claim_object(p_claim_id => ?, p_sa_owner_id => ?, p_sa_root_id => ?, p_sa_created_by => ?,
		       p_scope => jsonb_build_object('rate_limit', jsonb_build_object('rate', 5, 'burst', 5, 'period', 60,
		                'features', jsonb_build_object(?::text, jsonb_build_object('rate', 2, 'burst', 2)))))
	`, limits, f.org, f.org, f.owner, feature); err != nil {
		t.Fatalf("bind the rate limit scope: %v", err)
	}
	f.grantPublic(t, limits, nil, nil)

	mw := smw.RateLimiter(feature, smw.RateBudget{Rate: 1, Burst: 1, Period: time.Minute})
	for i := range 2 {
		if rec := rateRequest(t, mw, "203.0.113.80", ""); rec.Code != http.StatusOK {
			t.Fatalf("request %d is within the feature budget of the claim, got %d", i+1, rec.Code)
		}
	}
	if rec := rateRequest(t, mw, "203.0.113.80", ""); rec.Code != http.StatusTooManyRequests {
		t.Fatalf("the feature rate of the claim, not the fallback of 1, caps the third request, got %d", rec.Code)
	}
}
