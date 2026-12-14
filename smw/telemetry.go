package smw

import (
	"github.com/google/uuid"
	echootel "github.com/labstack/echo-otel/v5"
	"github.com/labstack/echo/v5"
	"github.com/nimling/nimtel"
	"github.com/nimling/samna-auth-middleware/v2/utils"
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
