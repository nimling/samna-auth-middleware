//go:build dbtest

package echo_test

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/labstack/echo/v5"
	psdb "github.com/nimling/samna-auth-middleware/v2/prophet/sdb"
	"github.com/nimling/samna-auth-middleware/v2/shared"
	"github.com/nimling/samna-auth-middleware/v2/smw"
)

func TestAnActorCountsAcrossAppsOnTheProphetAndTheAnonymousNetworkCountsPerApp(t *testing.T) {
	getGrantFixture(t)
	first := postPeerApp(t, grantUser)
	second := postPeerApp(t, grantUser)
	mw := smw.RateLimiter(uuid.NewString(), smw.RateBudget{Rate: 1, Burst: 1, Period: time.Minute})
	ok := func(ctx *echo.Context) error { return ctx.NoContent(http.StatusOK) }
	serve := func(appID uuid.UUID, actor uuid.UUID) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodGet, "/", nil)
		req.RemoteAddr = "203.0.113.60:1234"
		rec := httptest.NewRecorder()
		ctx := echo.New().NewContext(req, rec)
		ctx.Set("app_id", appID)
		if actor != uuid.Nil {
			ctx.Set(smw.UserIDKey, actor)
		}
		if err := mw(ok)(ctx); err != nil {
			t.Fatalf("serve: %v", err)
		}
		return rec
	}

	if rec := serve(first.ID, grantUser); rec.Code != http.StatusOK {
		t.Fatalf("the first request of the actor is served, got %d", rec.Code)
	}
	if rec := serve(second.ID, grantUser); rec.Code != http.StatusTooManyRequests {
		t.Fatalf("a samna_user is one row across apps, so the actor counts across them, got %d", rec.Code)
	}

	if rec := serve(first.ID, uuid.Nil); rec.Code != http.StatusOK {
		t.Fatalf("the anonymous network of the first app is served, got %d", rec.Code)
	}
	if rec := serve(second.ID, uuid.Nil); rec.Code != http.StatusOK {
		t.Fatalf("the anonymous network holds one partition per app, got %d", rec.Code)
	}
	if rec := serve(first.ID, uuid.Nil); rec.Code != http.StatusTooManyRequests {
		t.Fatalf("the anonymous network of the first app is spent, got %d", rec.Code)
	}
}

func TestARateLimitScopeOnTheAnonymousUsersClaimOverridesTheFallbackOnTheProphet(t *testing.T) {
	getGrantFixture(t)
	ctx := context.Background()
	prophet := psdb.Instance()
	app := postPeerApp(t, grantUser)
	feature := uuid.NewString()

	if _, err := prophet.ExecContext(ctx, `
		INSERT INTO claimius.samna_user (user_id, status, type, first_name)
		VALUES (claimius.anonymous_user_id(), 'active', 'anonymous', 'Public')
		ON CONFLICT (user_id) WHERE sa_deleted_at IS NULL DO NOTHING`); err != nil {
		t.Fatalf("the one anonymous user: %v", err)
	}
	var limits uuid.UUID
	if err := prophet.NewRaw(`
		SELECT (claimius.insert_claim(p_name => 'Limits', p_description => NULL, p_sa_access => 8,
		        p_sa_owner_id => ?0, p_sa_root_id => ?0, p_sa_created_by => ?1) -> 'claim' ->> 'id')::UUID
	`, app.Org, grantUser).Scan(ctx, &limits); err != nil {
		t.Fatalf("limits claim: %v", err)
	}
	if _, err := prophet.ExecContext(ctx, `
		SELECT claimius.insert_claim_object(p_claim_id => ?, p_sa_owner_id => ?, p_sa_root_id => ?, p_sa_created_by => ?,
		       p_scope => jsonb_build_object('rate_limit', jsonb_build_object('rate', 5, 'burst', 5, 'period', 60,
		                'features', jsonb_build_object(?::text, jsonb_build_object('rate', 2, 'burst', 2)))))
	`, limits, app.Org, app.Org, grantUser, feature); err != nil {
		t.Fatalf("bind the rate limit scope: %v", err)
	}
	var grant uuid.UUID
	if err := prophet.NewRaw(`
		SELECT (claimius.insert_user_claim(p_claim_id => ?, p_user_id => ?, p_sa_owner_id => ?, p_sa_created_by => ?) -> 'user_claim' ->> 'id')::UUID
	`, limits, shared.AnonymousUserID, app.Org, grantUser).Scan(ctx, &grant); err != nil {
		t.Fatalf("public grant: %v", err)
	}
	t.Cleanup(func() {
		if _, err := prophet.ExecContext(ctx, `UPDATE claimius.user_claim SET sa_deleted_at = now() WHERE id = ?`, grant); err != nil {
			t.Errorf("end the public grant: %v", err)
		}
	})

	ok := func(ctx *echo.Context) error { return ctx.NoContent(http.StatusOK) }
	serve := func(mw echo.MiddlewareFunc) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodGet, "/", nil)
		req.RemoteAddr = "203.0.113.70:1234"
		rec := httptest.NewRecorder()
		c := echo.New().NewContext(req, rec)
		c.Set("app_id", app.ID)
		if err := mw(ok)(c); err != nil {
			t.Fatalf("serve: %v", err)
		}
		return rec
	}

	mw := smw.RateLimiter(feature, smw.RateBudget{Rate: 1, Burst: 1, Period: time.Minute})
	for i := range 2 {
		if rec := serve(mw); rec.Code != http.StatusOK {
			t.Fatalf("request %d is within the feature budget of the claim, got %d", i+1, rec.Code)
		}
	}
	if rec := serve(mw); rec.Code != http.StatusTooManyRequests {
		t.Fatalf("the feature rate of the claim, not the fallback of 1, caps the third request, got %d", rec.Code)
	}

	other := smw.RateLimiter(uuid.NewString(), smw.RateBudget{Rate: 1, Burst: 1, Period: time.Minute})
	for i := range 5 {
		if rec := serve(other); rec.Code != http.StatusOK {
			t.Fatalf("request %d of another feature is within the claim rate of 5, got %d", i+1, rec.Code)
		}
	}
	if rec := serve(other); rec.Code != http.StatusTooManyRequests {
		t.Fatalf("the claim rate of 5 caps the sixth request, got %d", rec.Code)
	}
}

func TestTheAnonymousNetworkCountsPerAppSlugOfThePathOnTheProphet(t *testing.T) {
	getGrantFixture(t)
	mw := smw.RateLimiter(uuid.NewString(), smw.RateBudget{Rate: 1, Burst: 1, Period: time.Minute})
	e := echo.New()
	e.GET("/api/app/:app_slug/thing", func(ctx *echo.Context) error { return ctx.NoContent(http.StatusOK) }, mw)
	serve := func(slug string) int {
		req := httptest.NewRequest(http.MethodGet, "/api/app/"+slug+"/thing", nil)
		req.RemoteAddr = "203.0.113.90:1234"
		rec := httptest.NewRecorder()
		e.ServeHTTP(rec, req)
		return rec.Code
	}
	first, second := "first-"+uuid.NewString(), "second-"+uuid.NewString()

	if code := serve(first); code != http.StatusOK {
		t.Fatalf("the first app of the path is served, got %d", code)
	}
	if code := serve(second); code != http.StatusOK {
		t.Fatalf("another app slug in the path holds its own anonymous partition, got %d", code)
	}
	if code := serve(first); code != http.StatusTooManyRequests {
		t.Fatalf("the anonymous partition of the first app slug is spent, got %d", code)
	}
}
