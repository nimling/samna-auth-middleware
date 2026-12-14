package echo

import (
	"database/sql"
	"errors"
	"fmt"
	"net/http"

	"github.com/google/uuid"
	"github.com/labstack/echo/v5"
	"github.com/nimling/samna-auth-middleware/v2/pkg/errorsx"
	"github.com/nimling/samna-auth-middleware/v2/pkg/respond"
	sdb "github.com/nimling/samna-auth-middleware/v2/prophet/sdb"
	"github.com/nimling/samna-auth-middleware/v2/utils"
)

func GetRelations(ctx *echo.Context) error {
	appID, _ := ctx.Get("app_id").(uuid.UUID)
	if _, err := utils.ValidateQueryParams(ctx, true, []string{}); err != nil {
		return respond.Error(ctx, http.StatusBadRequest, err.Error())
	}
	relations := make([]UserRelation, 0)
	if err := sdb.Instance().NewSelect().
		Model(&relations).
		ExcludeColumn("sa_deleted_at").
		Where("?TableAlias.app_id = ?", appID).
		Where("?TableAlias.sa_deleted_at IS NULL").
		OrderExpr("?TableAlias.priority DESC, ?TableAlias.used_at DESC NULLS LAST").
		Scan(ctx.Request().Context()); err != nil {
		ctx.Logger().Error(fmt.Sprintf("GetRelations: %v", err))
		return respond.Error(ctx, http.StatusInternalServerError, "Internal server error")
	}
	return respond.JSON(ctx, http.StatusOK, relations, len(relations))
}

func GetRelation(ctx *echo.Context) error {
	appID, _ := ctx.Get("app_id").(uuid.UUID)
	relationID, err := uuid.Parse(ctx.Param("id"))
	if err != nil {
		return respond.Error(ctx, http.StatusBadRequest, "id must be a uuid")
	}
	relation, err := getRelation(ctx, relationID, appID)
	if err != nil {
		return respond.Error(ctx, errorsx.ErrToHttpCode(err), "")
	}
	return respond.JSON(ctx, http.StatusOK, relation, 1)
}

func PostRelation(ctx *echo.Context) error {
	appID, _ := ctx.Get("app_id").(uuid.UUID)
	relation := &UserRelation{}
	if err := relation.Bind(ctx); err != nil {
		return respond.Error(ctx, http.StatusBadRequest, "invalid json body")
	}
	if err := relation.ValidatePost(); err != nil {
		return respond.Error(ctx, http.StatusBadRequest, err.Error())
	}
	relation.AppID = &appID
	created, err := postRelation(ctx, relation)
	if err != nil {
		return respond.Error(ctx, errorsx.ErrToHttpCode(err), err.Error())
	}
	return respond.JSON(ctx, http.StatusCreated, created, 1)
}

func PutRelation(ctx *echo.Context) error {
	appID, _ := ctx.Get("app_id").(uuid.UUID)
	relationID, err := uuid.Parse(ctx.Param("id"))
	if err != nil {
		return respond.Error(ctx, http.StatusBadRequest, "id must be a uuid")
	}
	updated := &UserRelation{}
	if err := updated.Bind(ctx); err != nil {
		return respond.Error(ctx, http.StatusBadRequest, "invalid json body")
	}
	if err := updated.ValidatePatch(); err != nil {
		return respond.Error(ctx, http.StatusBadRequest, err.Error())
	}
	updated.ID = relationID
	updated.AppID = &appID
	if err := putRelation(ctx, updated, appID); err != nil {
		return respond.Error(ctx, errorsx.ErrToHttpCode(err), err.Error())
	}
	final, err := getRelation(ctx, relationID, appID)
	if err != nil {
		return respond.Error(ctx, errorsx.ErrToHttpCode(err), err.Error())
	}
	return respond.JSON(ctx, http.StatusOK, final, 1)
}

func DeleteRelation(ctx *echo.Context) error {
	appID, _ := ctx.Get("app_id").(uuid.UUID)
	relationID, err := uuid.Parse(ctx.Param("id"))
	if err != nil {
		return respond.Error(ctx, http.StatusBadRequest, "id must be a uuid")
	}
	relation, err := deleteRelation(ctx, relationID, appID)
	if err != nil {
		return respond.Error(ctx, errorsx.ErrToHttpCode(err), "")
	}
	return respond.JSON(ctx, http.StatusOK, relation, 1)
}

func getRelation(ctx *echo.Context, relationID, appID uuid.UUID) (*UserRelation, error) {
	var relation UserRelation
	err := sdb.Instance().NewSelect().
		Model(&relation).
		ExcludeColumn("sa_deleted_at").
		Where("?TableAlias.id = ?", relationID).
		Where("?TableAlias.app_id = ?", appID).
		Where("?TableAlias.sa_deleted_at IS NULL").
		Limit(1).
		Scan(ctx.Request().Context())
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, errorsx.ErrNotFound
		}
		ctx.Logger().Error(fmt.Sprintf("getRelation: %v", err))
		return nil, errorsx.ErrDbUnexpected
	}
	return &relation, nil
}

func postRelation(ctx *echo.Context, relation *UserRelation) (*UserRelation, error) {
	var created UserRelation
	if _, err := sdb.Instance().NewInsert().
		Model(relation).
		Returning("*").
		Exec(ctx.Request().Context(), &created); err != nil {
		ctx.Logger().Error(fmt.Sprintf("postRelation: %v", err))
		return nil, errorsx.ErrDbUnexpected
	}
	return &created, nil
}

func putRelation(ctx *echo.Context, relation *UserRelation, appID uuid.UUID) error {
	columns := make([]string, 0, 7)
	for key, column := range map[string]string{
		"description": "description", "object_type": "object_type", "object_id": "object_id",
		"pinned": "pinned", "priority": "priority", "parent_id": "parent_id", "sibling_id": "sibling_id",
	} {
		if relation.HasKey(key) {
			columns = append(columns, column)
		}
	}
	if len(columns) == 0 {
		return errorsx.ErrBadRequest
	}
	res, err := sdb.Instance().NewUpdate().
		Model(relation).
		Column(columns...).
		Where("sa_deleted_at IS NULL").
		Where("id = ?", relation.ID).
		Where("app_id = ?", appID).
		Returning("*").
		Exec(ctx.Request().Context())
	if err != nil {
		ctx.Logger().Error(fmt.Sprintf("putRelation: %v", err))
		return errorsx.ErrDbUnexpected
	}
	affected, err := res.RowsAffected()
	if err != nil {
		return errorsx.ErrDbUnexpected
	}
	if affected == 0 {
		return errorsx.ErrNotFound
	}
	return nil
}

func deleteRelation(ctx *echo.Context, relationID, appID uuid.UUID) (*UserRelation, error) {
	var relation UserRelation
	res, err := sdb.Instance().NewUpdate().
		Model(&relation).
		Set("sa_deleted_at = NOW()").
		Where("id = ?", relationID).
		Where("app_id = ?", appID).
		Where("sa_deleted_at IS NULL").
		Returning("*").
		Exec(ctx.Request().Context())
	if err != nil {
		ctx.Logger().Error(fmt.Sprintf("deleteRelation: %v", err))
		return nil, errorsx.ErrDbUnexpected
	}
	affected, err := res.RowsAffected()
	if err != nil {
		return nil, errorsx.ErrDbUnexpected
	}
	if affected == 0 {
		return nil, errorsx.ErrNotFound
	}
	return &relation, nil
}
