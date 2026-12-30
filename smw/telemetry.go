package smw

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"time"

	"github.com/google/uuid"
	echootel "github.com/labstack/echo-otel/v5"
	"github.com/labstack/echo/v5"
	"github.com/nimling/nimtel"
	"github.com/nimling/samna-auth-middleware/v2/shared"
	"github.com/nimling/samna-auth-middleware/v2/utils"
	semconv "go.opentelemetry.io/otel/semconv/v1.45.0"
	"go.opentelemetry.io/otel/trace"
)

func TelemetryMiddleware() echo.MiddlewareFunc {
	return echootel.NewMiddleware(utils.Cfg().AppSlug)
}

func StampOrganization(ctx *echo.Context, rootID, ownerID uuid.UUID) {
	req := ctx.Request()
	ctx.SetRequest(req.WithContext(nimtel.Organization(req.Context(), rootID, ownerID)))
}

func StampActor(ctx *echo.Context, actorID uuid.UUID) {
	req := ctx.Request()
	ctx.SetRequest(req.WithContext(nimtel.Actor(req.Context(), actorID)))
}

func stampAnonymous(ctx *echo.Context, db *shared.DB, anonymousID string) {
	if db.Prophet {
		return
	}
	if hash, ok := DailyHash(ctx, db, anonymousID); ok {
		trace.SpanFromContext(ctx.Request().Context()).SetAttributes(semconv.UserHashKey.String(hash))
	}
}

func DailyHash(ctx *echo.Context, db *shared.DB, value string) (string, bool) {
	app, err := db.GetApp(ctx.Request().Context())
	if err != nil {
		return "", false
	}
	seed, err := hex.DecodeString(app.PrivateSeed)
	if err != nil || len(seed) == 0 {
		return "", false
	}
	mac := hmac.New(sha256.New, seed)
	mac.Write([]byte(time.Now().UTC().Format(time.DateOnly) + "|" + networkPrefix(ctx).String() + "|" + value))
	return hex.EncodeToString(mac.Sum(nil)), true
}
