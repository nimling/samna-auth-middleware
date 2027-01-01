package smw

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"net/netip"
	"strconv"
	"time"

	"github.com/google/uuid"
	"github.com/labstack/echo/v5"
	"github.com/nimling/samna-auth-middleware/v2/shared"
	"github.com/nimling/samna-auth-middleware/v2/utils"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/trace"
)

const (
	rateLimitDefault  = 60
	ratePeriodDefault = time.Minute
	rateKeyPrefix     = "ratelimit:"
	rateScopePath     = "$.rate_limit"
	rateCheckTimeout  = 5 * time.Second
	rateIPv4Bits      = 32
	rateIPv6Bits      = 64
)

type RateBudget struct {
	Rate   int
	Burst  int
	Period time.Duration
}

type rateScope struct {
	Rate     *int                 `json:"rate"`
	Burst    *int                 `json:"burst"`
	Period   *int                 `json:"period"`
	Features map[string]rateScope `json:"features"`
}

type rateResult struct {
	Allowed    bool    `bun:"allowed"`
	Remaining  int     `bun:"remaining"`
	RetryAfter float64 `bun:"retry_after"`
	ResetAfter float64 `bun:"reset_after"`
	Limit      int     `bun:"-"`
}

func RateSettings() RateBudget {
	c := utils.Cfg()
	limit, period := rateLimitDefault, ratePeriodDefault
	if n, err := strconv.Atoi(c.RateLimit); err == nil && n > 0 {
		limit = n
	}
	if d, err := time.ParseDuration(c.RatePeriod); err == nil && d > 0 {
		period = d
	}
	return RateBudget{Rate: limit, Burst: limit, Period: period}
}

func networkPrefix(ctx *echo.Context) netip.Prefix {
	addr, _ := netip.ParseAddr(ctx.RealIP())
	addr = addr.Unmap()
	bits := rateIPv6Bits
	if addr.Is4() {
		bits = rateIPv4Bits
	}
	prefix, _ := addr.Prefix(bits)
	return prefix
}

func (s rateScope) apply(budget RateBudget) RateBudget {
	if s.Rate != nil && *s.Rate > 0 {
		budget.Rate = *s.Rate
	}
	if s.Burst != nil && *s.Burst > 0 {
		budget.Burst = *s.Burst
	}
	if s.Period != nil && *s.Period > 0 {
		budget.Period = time.Duration(*s.Period) * time.Second
	}
	return budget
}

func claimBudget(rctx context.Context, db *shared.DB, actor uuid.UUID, feature string, fallback RateBudget) RateBudget {
	claims, err := db.ScopeAccess(rctx, actor, rateScopePath, shared.ACCESS_EXECUTE)
	if err != nil {
		return fallback
	}
	var strongest *shared.ClaimObject
	level := math.MinInt
	for _, claim := range claims {
		for i := range claim.Objects {
			if claim.Objects[i].Scope != nil && claim.Level > level {
				strongest, level = &claim.Objects[i], claim.Level
			}
		}
	}
	if strongest == nil {
		return fallback
	}
	var scope struct {
		RateLimit rateScope `json:"rate_limit"`
	}
	if json.Unmarshal(*strongest.Scope, &scope) != nil {
		return fallback
	}
	return scope.RateLimit.Features[feature].apply(scope.RateLimit.apply(fallback))
}

func countRate(rctx context.Context, ctx *echo.Context, feature string, fallback RateBudget) (rateResult, error) {
	var res rateResult
	db := anonymousDB()
	if db == nil {
		return res, errors.New("no database to count against")
	}
	actor, _ := ctx.Get(UserIDKey).(uuid.UUID)
	if actor == uuid.Nil {
		actor = shared.AnonymousUserID
	}
	key := rateKeyPrefix + feature + ":"
	if actor != shared.AnonymousUserID {
		key += "actor:" + actor.String()
	} else {
		if db.Prophet {
			app := ctx.Param("app_slug")
			if app == "" {
				app, _ = ctx.Get("app_slug").(string)
			}
			if app == "" {
				appID, err := anonymousApp(ctx, db)
				if errors.Is(err, sql.ErrNoRows) {
					err = db.NewRaw("SELECT claimius.get_app_id()").Scan(rctx, &appID)
				}
				if err != nil {
					return res, err
				}
				app = appID.String()
			}
			key += app + ":"
		}
		key += "net:" + networkPrefix(ctx).String()
	}
	budget := claimBudget(rctx, db, actor, feature, fallback)
	err := db.NewRaw(
		"SELECT allowed, remaining, retry_after, reset_after FROM claimius.rate_limit_gcra(?, ?, ?, ?, ?)",
		key, float64(budget.Rate), float64(budget.Burst), budget.Period.Seconds(), float64(1),
	).Scan(rctx, &res)
	res.Limit = budget.Rate
	return res, err
}

func rateLimited(ctx *echo.Context, feature string, fallback RateBudget) (bool, error) {
	rctx, cancel := context.WithTimeout(ctx.Request().Context(), rateCheckTimeout)
	defer cancel()
	res, err := countRate(rctx, ctx, feature, fallback)
	if err != nil {
		ctx.Response().Header().Set("Retry-After", "1")
		return true, respondUnavailable(ctx, "check rate limit", err)
	}
	ctx.Response().Header().Set("X-RateLimit-Limit", strconv.Itoa(res.Limit))
	ctx.Response().Header().Set("X-RateLimit-Remaining", strconv.Itoa(res.Remaining))
	ctx.Response().Header().Set("X-RateLimit-Reset", strconv.Itoa(int(res.ResetAfter)))
	if res.Allowed {
		return false, nil
	}
	trace.SpanFromContext(rctx).AddEvent("rate_limited", trace.WithAttributes(attribute.String("feature", feature)))
	ctx.Response().Header().Set("Retry-After", strconv.Itoa(int(math.Ceil(res.RetryAfter))))
	return true, ctx.String(http.StatusTooManyRequests, "Too Many Requests")
}

func RateLimiter(feature string, budget RateBudget) echo.MiddlewareFunc {
	return func(next echo.HandlerFunc) echo.HandlerFunc {
		return func(ctx *echo.Context) error {
			if limited, err := rateLimited(ctx, feature, budget); limited {
				return err
			}
			return next(ctx)
		}
	}
}
