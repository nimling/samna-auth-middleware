package echo

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"

	"github.com/google/uuid"
	"github.com/labstack/echo/v5"

	"github.com/nimling/samna-auth-middleware/v2/analytics"
	"github.com/nimling/samna-auth-middleware/v2/client"
	sdb "github.com/nimling/samna-auth-middleware/v2/disciple/sdb"
	"github.com/nimling/samna-auth-middleware/v2/shared"
	"github.com/nimling/samna-auth-middleware/v2/smw"
)

const eventView = "view"

type countContext struct {
	Referrer string `json:"referrer"`
}

func forwardContext(ctx *echo.Context) client.Forward {
	f := client.Forward{
		IP:        ctx.RealIP(),
		UserAgent: ctx.Request().UserAgent(),
	}
	if id, ok := ctx.Get("user_id").(uuid.UUID); ok && id != uuid.Nil {
		f.UserID = id.String()
	}
	return f
}

func GetConsent(ctx *echo.Context) error {
	id := analytics.AnonymousID(ctx)

	var state shared.ConsentState
	forwarded := client.WithForward(ctx.Request().Context(), forwardContext(ctx))
	if err := client.Get(forwarded, "consent?anonymous_id="+url.QueryEscape(id), &state); err != nil {
		ctx.Logger().Error(fmt.Sprintf("GetConsent: %v", err))
		return respondError(ctx, http.StatusServiceUnavailable, "Consent service unavailable")
	}
	if state.AnonymousID == "" {
		state.AnonymousID = id
	}
	return respondJSON(ctx, http.StatusOK, state, 1)
}

func PostConsent(ctx *echo.Context) error {
	ctx.Request().Body = http.MaxBytesReader(ctx.Response(), ctx.Request().Body, analytics.CaptureBytesMax)
	var body shared.ConsentRequest
	if err := ctx.Bind(&body); err != nil {
		return respondError(ctx, http.StatusBadRequest, "Bad request")
	}
	if body.AnonymousID == "" {
		body.AnonymousID = analytics.AnonymousID(ctx)
	}
	analytics.WriteAnonymousID(ctx, body.AnonymousID)

	var state shared.ConsentState
	forwarded := client.WithForward(ctx.Request().Context(), forwardContext(ctx))
	if err := client.Post(forwarded, "consent", body, &state); err != nil {
		ctx.Logger().Error(fmt.Sprintf("PostConsent: %v", err))
		return respondError(ctx, http.StatusBadGateway, "Consent service unavailable")
	}
	return respondJSON(ctx, http.StatusOK, state, 1)
}

func analyticsGranted(ctx *echo.Context, anonymousID string) (bool, error) {
	var state shared.ConsentState
	forwarded := client.WithForward(ctx.Request().Context(), forwardContext(ctx))
	if err := client.Get(forwarded, "consent?anonymous_id="+url.QueryEscape(anonymousID), &state); err != nil {
		ctx.Logger().Error(fmt.Sprintf("consent: %v", err))
		return false, err
	}
	return state.Categories.Analytics, nil
}

func optedOut(header http.Header) bool {
	return header.Get("DNT") == "1" || header.Get("Sec-GPC") == "1"
}

func postCounts(ctx *echo.Context, body shared.AnalyticsBatch) {
	if optedOut(ctx.Request().Header) {
		return
	}
	var page countContext
	if len(body.Context) > 0 {
		if err := json.Unmarshal(body.Context, &page); err != nil {
			page = countContext{}
		}
	}
	db, owner := captureDB(ctx)
	hash := ""
	if db != nil {
		hash, _ = smw.DailyHash(ctx, db, ctx.Request().UserAgent())
	}
	for _, e := range body.Events {
		if e.Type == eventView {
			analytics.Count(ctx.Request().Context(), db, owner, e.Path, page.Referrer, hash)
		}
	}
}

func forwardedUser(ctx *echo.Context) *uuid.UUID {
	if id, ok := ctx.Get("user_id").(uuid.UUID); ok && id != uuid.Nil {
		return &id
	}
	return nil
}

func captureDB(ctx *echo.Context) (*shared.DB, uuid.UUID) {
	db := sdb.Instance()
	if db == nil {
		return nil, uuid.Nil
	}
	app, err := db.DB.GetApp(ctx.Request().Context())
	if err != nil {
		ctx.Logger().Error(fmt.Sprintf("capture app: %v", err))
		return db.DB, uuid.Nil
	}
	return db.DB, app.OwnerID
}

func PostAnalytics(ctx *echo.Context) error {
	ctx.Request().Body = http.MaxBytesReader(ctx.Response(), ctx.Request().Body, analytics.CaptureBytesMax)
	var body shared.AnalyticsBatch
	if err := ctx.Bind(&body); err != nil {
		return ctx.NoContent(http.StatusNoContent)
	}
	if body.AnonymousID == "" && body.SessionKey != "" {
		body.AnonymousID = analytics.AnonymousID(ctx)
	}
	granted, err := analyticsGranted(ctx, body.AnonymousID)
	if err != nil {
		return ctx.NoContent(http.StatusNoContent)
	}
	if !granted {
		postCounts(ctx, body)
		return ctx.NoContent(http.StatusNoContent)
	}
	if body.AnonymousID == "" || body.SessionKey == "" {
		return ctx.NoContent(http.StatusNoContent)
	}
	user, agent := forwardedUser(ctx), ctx.Request().UserAgent()
	db, owner := captureDB(ctx)
	analytics.PostSession(ctx.Request().Context(), db, owner, body.AnonymousID, body.SessionKey, body.Context, user, agent)
	analytics.Post(ctx.Request().Context(), db, owner, body.AnonymousID, body.SessionKey, user, agent, body.Events)
	return ctx.NoContent(http.StatusNoContent)
}

func PostAnalyticsCapture(ctx *echo.Context) error {
	path := ctx.QueryParam("path")
	if path == "" {
		return ctx.NoContent(http.StatusNoContent)
	}
	body, err := io.ReadAll(io.LimitReader(ctx.Request().Body, analytics.CaptureBytesMax+1))
	if err != nil || len(body) == 0 {
		return ctx.NoContent(http.StatusNoContent)
	}
	if len(body) > analytics.CaptureBytesMax {
		return respondError(ctx, http.StatusRequestEntityTooLarge, "snapshot is too large")
	}
	if !json.Valid(body) {
		return respondError(ctx, http.StatusBadRequest, "snapshot must be json")
	}
	anonymousID := analytics.AnonymousID(ctx)
	if granted, err := analyticsGranted(ctx, anonymousID); err != nil || !granted {
		return ctx.NoContent(http.StatusNoContent)
	}
	db, owner := captureDB(ctx)
	analytics.Post(ctx.Request().Context(), db, owner, anonymousID, "", forwardedUser(ctx), ctx.Request().UserAgent(), []shared.AnalyticsEventInput{{Type: "capture", Path: path, Payload: body}})
	return ctx.NoContent(http.StatusNoContent)
}
