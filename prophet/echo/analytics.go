package echo

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"

	"github.com/google/uuid"
	"github.com/labstack/echo/v5"

	"github.com/nimling/samna-auth-middleware/v2/analytics"
	"github.com/nimling/samna-auth-middleware/v2/pkg/errorsx"
	"github.com/nimling/samna-auth-middleware/v2/pkg/respond"
	sdb "github.com/nimling/samna-auth-middleware/v2/prophet/sdb"
	"github.com/nimling/samna-auth-middleware/v2/shared"
	"github.com/nimling/samna-auth-middleware/v2/utils"
)

const (
	headerForwardedFor   = "SAuth-Forwarded-For"
	headerForwardedUser  = "SAuth-Forwarded-User"
	headerForwardedAgent = "SAuth-Forwarded-Agent"
)

func forwardedIP(ctx *echo.Context) string {
	if v := ctx.Request().Header.Get(headerForwardedFor); v != "" {
		return v
	}
	return ctx.RealIP()
}

func forwardedAgent(ctx *echo.Context) string {
	if v := ctx.Request().Header.Get(headerForwardedAgent); v != "" {
		return v
	}
	return ctx.Request().UserAgent()
}

func forwardedUser(ctx *echo.Context) *uuid.UUID {
	if secret, _ := ctx.Get("app_secret").(string); secret != "" {
		if raw := ctx.Request().Header.Get(headerForwardedUser); raw != "" {
			id, err := uuid.Parse(raw)
			if err != nil || id == uuid.Nil {
				return nil
			}
			return &id
		}
	}
	if id, ok := ctx.Get("user_id").(uuid.UUID); ok && id != uuid.Nil {
		return &id
	}
	return nil
}

func getAccess(ctx *echo.Context, objectID uuid.UUID, objectType string, required shared.ClaimAccess) (*shared.AccessClaim, error) {
	actor := forwardedUser(ctx)
	if actor == nil {
		return nil, errorsx.ErrForbidden
	}
	ac, err := sdb.Instance().MutationAccess(ctx.Request().Context(), *actor, objectID, objectType, required)
	switch {
	case errors.Is(err, shared.ErrNoAccess):
		return nil, errorsx.ErrForbidden
	case errors.Is(err, shared.ErrNotFound):
		return nil, errorsx.ErrNotFound
	case err != nil:
		return nil, errorsx.ErrDbUnexpected
	}
	return ac, nil
}

func getClaimScope(ctx *echo.Context, claimID uuid.UUID) error {
	appID, _ := ctx.Get("app_id").(uuid.UUID)
	var linked bool
	err := sdb.Instance().NewRaw(
		"SELECT claimius.app_has_object(?, 'claimius.organization', sa_owner_id) FROM claimius.claim WHERE id = ? AND sa_deleted_at IS NULL",
		appID, claimID).Scan(ctx.Request().Context(), &linked)
	switch {
	case errors.Is(err, sql.ErrNoRows):
		return errorsx.ErrNotFound
	case err != nil:
		return errorsx.ErrDbUnexpected
	case !linked:
		return errorsx.ErrNotFound
	}
	return nil
}

func getOrganizationScope(ctx *echo.Context, organizationID uuid.UUID) error {
	appID, _ := ctx.Get("app_id").(uuid.UUID)
	var linked bool
	if err := sdb.Instance().NewRaw("SELECT claimius.app_has_object(?, 'claimius.organization', ?)", appID, organizationID).
		Scan(ctx.Request().Context(), &linked); err != nil {
		return errorsx.ErrDbUnexpected
	}
	if !linked {
		return errorsx.ErrNotFound
	}
	return nil
}

func getActorGrant(ctx *echo.Context, grantID *uuid.UUID) error {
	if grantID == nil {
		return nil
	}
	actor := forwardedUser(ctx)
	if actor == nil {
		return errorsx.ErrForbidden
	}
	var held bool
	if err := sdb.Instance().NewRaw(
		"SELECT EXISTS (SELECT 1 FROM claimius.user_claim WHERE id = ? AND user_id = ? AND sa_deleted_at IS NULL)",
		*grantID, *actor).Scan(ctx.Request().Context(), &held); err != nil {
		return errorsx.ErrDbUnexpected
	}
	if !held {
		return errorsx.ErrForbidden
	}
	return nil
}

func captureApp(ctx *echo.Context) (shared.SamnaApp, bool) {
	var app shared.SamnaApp
	q := sdb.Instance().NewSelect().
		Model(&app).
		Column("id", "sa_owner_id").
		Where("sa_deleted_at IS NULL").
		Limit(1)
	if id, ok := ctx.Get("app_id").(uuid.UUID); ok && id != uuid.Nil {
		q = q.Where("id = ?", id)
	} else {
		slug := utils.Cfg().AppSlug
		if slug == "" {
			return app, false
		}
		q = q.Where("slug = ?", slug)
	}
	if err := q.Scan(ctx.Request().Context()); err != nil || app.ID == uuid.Nil {
		ctx.Logger().Error(fmt.Sprintf("captureApp: %v", err))
		return app, false
	}
	return app, true
}

func analyticsEnabled(ctx *echo.Context, appID uuid.UUID) bool {
	var enabled bool
	err := sdb.Instance().
		NewRaw(`SELECT claimius.analytics_enabled(?)`, appID).
		Scan(ctx.Request().Context(), &enabled)
	if err != nil {
		ctx.Logger().Error(fmt.Sprintf("analyticsEnabled: %v", err))
		return false
	}
	return enabled
}

func GetConsent(ctx *echo.Context) error {
	app, ok := captureApp(ctx)
	if !ok {
		return respond.Error(ctx, http.StatusUnauthorized, "Unauthorized")
	}
	if !analyticsEnabled(ctx, app.ID) {
		return respond.Error(ctx, http.StatusForbidden, "Forbidden")
	}
	anonymousID := analytics.AnonymousID(ctx)
	state, err := analytics.GetConsent(ctx.Request().Context(), app.ID, forwardedUser(ctx), anonymousID)
	if err != nil {
		ctx.Logger().Error(fmt.Sprintf("GetConsent: %v", err))
		return respond.Error(ctx, http.StatusInternalServerError, "Internal server error")
	}
	state.Captured = make([]string, 0)
	return respond.JSON(ctx, http.StatusOK, state, 1)
}

func PostConsent(ctx *echo.Context) error {
	ctx.Request().Body = http.MaxBytesReader(ctx.Response(), ctx.Request().Body, analytics.CaptureBytesMax)
	app, ok := captureApp(ctx)
	if !ok {
		return respond.Error(ctx, http.StatusUnauthorized, "Unauthorized")
	}
	if !analyticsEnabled(ctx, app.ID) {
		return respond.Error(ctx, http.StatusForbidden, "Forbidden")
	}
	var body shared.ConsentRequest
	if err := ctx.Bind(&body); err != nil {
		return respond.Error(ctx, http.StatusBadRequest, "Bad request")
	}
	if body.AnonymousID == "" {
		body.AnonymousID = analytics.AnonymousID(ctx)
	}
	if body.AnonymousID == "" {
		return respond.Error(ctx, http.StatusBadRequest, "anonymous_id is required")
	}
	analytics.WriteAnonymousID(ctx, body.AnonymousID)
	if body.PolicyVersion == "" {
		body.PolicyVersion = analytics.PolicyVersion()
	}
	state, err := analytics.PostConsent(ctx.Request().Context(), app.ID, body, forwardedUser(ctx), forwardedIP(ctx), forwardedAgent(ctx))
	if err != nil {
		ctx.Logger().Error(fmt.Sprintf("PostConsent: %v", err))
		return respond.Error(ctx, http.StatusInternalServerError, "Internal server error")
	}
	state.Captured = make([]string, 0)
	return respond.JSON(ctx, http.StatusOK, state, 1)
}

func PostAnalytics(ctx *echo.Context) error {
	ctx.Request().Body = http.MaxBytesReader(ctx.Response(), ctx.Request().Body, analytics.CaptureBytesMax)
	app, ok := captureApp(ctx)
	if !ok {
		return respond.Error(ctx, http.StatusUnauthorized, "Unauthorized")
	}
	if !analyticsEnabled(ctx, app.ID) {
		return respond.Error(ctx, http.StatusForbidden, "Forbidden")
	}
	var body shared.AnalyticsBatch
	if err := ctx.Bind(&body); err != nil {
		return ctx.NoContent(http.StatusNoContent)
	}
	if body.AnonymousID == "" {
		body.AnonymousID = analytics.AnonymousID(ctx)
	}
	if body.AnonymousID == "" || body.SessionKey == "" {
		return ctx.NoContent(http.StatusNoContent)
	}
	user, agent := forwardedUser(ctx), forwardedAgent(ctx)
	consent, err := analytics.GetConsent(ctx.Request().Context(), app.ID, user, body.AnonymousID)
	if err != nil {
		ctx.Logger().Error(fmt.Sprintf("PostAnalytics consent: %v", err))
		return ctx.NoContent(http.StatusNoContent)
	}
	if !consent.Categories.Analytics {
		return ctx.NoContent(http.StatusNoContent)
	}
	analytics.PostSession(ctx.Request().Context(), sdb.Instance(), app.OwnerID, body.AnonymousID, body.SessionKey, body.Context, user, agent)
	analytics.Post(ctx.Request().Context(), sdb.Instance(), app.OwnerID, body.AnonymousID, body.SessionKey, user, agent, body.Events)
	return ctx.NoContent(http.StatusNoContent)
}

func PostAnalyticsCapture(ctx *echo.Context) error {
	app, ok := captureApp(ctx)
	if !ok {
		return respond.Error(ctx, http.StatusUnauthorized, "Unauthorized")
	}
	if !analyticsEnabled(ctx, app.ID) {
		return respond.Error(ctx, http.StatusForbidden, "Forbidden")
	}
	path := ctx.QueryParam("path")
	if path == "" {
		return ctx.NoContent(http.StatusNoContent)
	}
	body, err := io.ReadAll(io.LimitReader(ctx.Request().Body, analytics.CaptureBytesMax+1))
	if err != nil || len(body) == 0 {
		return ctx.NoContent(http.StatusNoContent)
	}
	if len(body) > analytics.CaptureBytesMax {
		return respond.Error(ctx, http.StatusRequestEntityTooLarge, "snapshot is too large")
	}
	if !json.Valid(body) {
		return respond.Error(ctx, http.StatusBadRequest, "snapshot must be json")
	}
	anonymousID := analytics.AnonymousID(ctx)
	user := forwardedUser(ctx)
	consent, err := analytics.GetConsent(ctx.Request().Context(), app.ID, user, anonymousID)
	if err != nil {
		ctx.Logger().Error(fmt.Sprintf("PostAnalyticsCapture consent: %v", err))
		return ctx.NoContent(http.StatusNoContent)
	}
	if !consent.Categories.Analytics {
		return ctx.NoContent(http.StatusNoContent)
	}
	analytics.Post(ctx.Request().Context(), sdb.Instance(), app.OwnerID, anonymousID, "", user, forwardedAgent(ctx), []shared.AnalyticsEventInput{{Type: "capture", Path: path, Payload: body}})
	return ctx.NoContent(http.StatusNoContent)
}
