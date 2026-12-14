package echo

import (
	"errors"
	"fmt"
	"net/http"

	"github.com/labstack/echo/v5"

	sdb "github.com/nimling/samna-auth-middleware/v2/disciple/sdb"
	"github.com/nimling/samna-auth-middleware/v2/shared"
)

func GetMe(ctx *echo.Context) error {
	user, err := sdb.Instance().GetMe(ctx)
	if err != nil {
		ctx.Logger().Error(fmt.Sprintf("GetMe: %v", err))
		return respondError(ctx, http.StatusNotFound, "Not found")
	}
	return respondJSON(ctx, http.StatusOK, user, 1)
}

func PutMe(ctx *echo.Context) error {
	user := &shared.SamnaUser{}
	if err := user.Bind(ctx); err != nil {
		return respondError(ctx, http.StatusBadRequest, "Bad request")
	}
	if err := user.ValidatePut(); err != nil {
		return respondError(ctx, http.StatusBadRequest, err.Error())
	}
	updated, err := sdb.Instance().UpdateMe(ctx, user)
	if err != nil {
		if errors.Is(err, shared.ErrNoAccess) {
			return respondError(ctx, http.StatusForbidden, "Forbidden")
		}
		ctx.Logger().Error(fmt.Sprintf("PutMe: %v", err))
		return respondError(ctx, http.StatusInternalServerError, "Internal server error")
	}
	return respondJSON(ctx, http.StatusOK, updated, 1)
}

func PatchMe(ctx *echo.Context) error {
	user := &shared.SamnaUser{}
	if err := user.Bind(ctx); err != nil {
		return respondError(ctx, http.StatusBadRequest, "Bad request")
	}
	if err := user.ValidatePatch(); err != nil {
		return respondError(ctx, http.StatusBadRequest, err.Error())
	}
	updated, err := sdb.Instance().UpdateMe(ctx, user)
	if err != nil {
		if errors.Is(err, shared.ErrNoAccess) {
			return respondError(ctx, http.StatusForbidden, "Forbidden")
		}
		ctx.Logger().Error(fmt.Sprintf("PatchMe: %v", err))
		return respondError(ctx, http.StatusInternalServerError, "Internal server error")
	}
	return respondJSON(ctx, http.StatusOK, updated, 1)
}

func GetMeClaims(ctx *echo.Context) error {
	claims, err := sdb.Instance().GetMeClaims(ctx)
	if err != nil {
		ctx.Logger().Error(fmt.Sprintf("GetMeClaims: %v", err))
		return respondError(ctx, http.StatusInternalServerError, "Internal server error")
	}
	for i := range claims {
		claims[i].FormatAccess(shared.AccessFormat{Slice: true, String: true})
	}
	return respondJSON(ctx, http.StatusOK, claims, len(claims))
}

func GetMeRelations(ctx *echo.Context) error {
	relations, err := sdb.Instance().GetMeRelations(ctx)
	if err != nil {
		ctx.Logger().Error(fmt.Sprintf("GetMeRelations: %v", err))
		return respondError(ctx, http.StatusInternalServerError, "Internal server error")
	}
	return respondJSON(ctx, http.StatusOK, relations, len(relations))
}

func GetMeOrganizations(ctx *echo.Context) error {
	orgs, err := sdb.Instance().GetMeOrganizations(ctx)
	if err != nil {
		ctx.Logger().Error(fmt.Sprintf("GetMeOrganizations: %v", err))
		return respondError(ctx, http.StatusInternalServerError, "Internal server error")
	}
	return respondJSON(ctx, http.StatusOK, orgs, len(orgs))
}

func GetMeLocations(ctx *echo.Context) error {
	locs, err := sdb.Instance().GetMeLocations(ctx)
	if err != nil {
		ctx.Logger().Error(fmt.Sprintf("GetMeLocations: %v", err))
		return respondError(ctx, http.StatusInternalServerError, "Internal server error")
	}
	return respondJSON(ctx, http.StatusOK, locs, len(locs))
}

func GetMeAssets(ctx *echo.Context) error {
	assets, err := sdb.Instance().GetMeAssets(ctx)
	if err != nil {
		ctx.Logger().Error(fmt.Sprintf("GetMeAssets: %v", err))
		return respondError(ctx, http.StatusInternalServerError, "Internal server error")
	}
	return respondJSON(ctx, http.StatusOK, assets, len(assets))
}

func GetMeAudit(ctx *echo.Context) error {
	audits, err := sdb.Instance().GetMeAudit(ctx)
	if err != nil {
		ctx.Logger().Error(fmt.Sprintf("GetMeAudit: %v", err))
		return respondError(ctx, http.StatusInternalServerError, "Internal server error")
	}
	return respondJSON(ctx, http.StatusOK, audits, len(audits))
}
