package echo

import (
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"

	"github.com/google/uuid"
	"github.com/labstack/echo/v5"
	"github.com/nimling/samna-auth-middleware/v2/pkg/encryption"
	"github.com/nimling/samna-auth-middleware/v2/pkg/errorsx"
	"github.com/nimling/samna-auth-middleware/v2/pkg/respond"
	sdb "github.com/nimling/samna-auth-middleware/v2/prophet/sdb"
	"github.com/nimling/samna-auth-middleware/v2/utils"
	"github.com/uptrace/bun/driver/pgdriver"
)

func GetSecrets(ctx *echo.Context) error {
	appID, _ := ctx.Get("app_id").(uuid.UUID)
	if _, err := utils.ValidateQueryParams(ctx, true, []string{}); err != nil {
		return respond.Error(ctx, http.StatusBadRequest, err.Error())
	}
	secrets, err := secretSelectAll(ctx, appID)
	if err != nil {
		return respond.Error(ctx, http.StatusInternalServerError, "secret list query failed")
	}
	return respond.JSON(ctx, http.StatusOK, secrets, len(secrets))
}

func GetSecret(ctx *echo.Context) error {
	appID, _ := ctx.Get("app_id").(uuid.UUID)
	secretID, err := uuid.Parse(ctx.Param("id"))
	if err != nil {
		return respond.Error(ctx, http.StatusBadRequest, "id must be a uuid")
	}
	secret, err := secretSelect(ctx, secretID, appID)
	if err != nil {
		return respond.Error(ctx, errorsx.ErrToHttpCode(err), "")
	}
	return respond.JSON(ctx, http.StatusOK, secret, 1)
}

func PostSecret(ctx *echo.Context) error {
	appID, _ := ctx.Get("app_id").(uuid.UUID)
	masterKey := ctx.Get("app_key").(encryption.MasterKeyPair)

	secret := &SamnaSecret{}
	if err := secret.Bind(ctx); err != nil {
		return respond.Error(ctx, http.StatusBadRequest, "invalid json body")
	}
	if err := secret.ValidatePost(); err != nil {
		return respond.Error(ctx, http.StatusBadRequest, err.Error())
	}
	if secret.CreatedBy == nil || *secret.CreatedBy == uuid.Nil {
		return respond.Error(ctx, http.StatusBadRequest, "created_by is required")
	}

	encrypted, err := utils.AesEncrypt(secret.Value, masterKey.Seed)
	if err != nil {
		ctx.Logger().Error(fmt.Sprintf("PostSecret encrypt: %v", err))
		return respond.Error(ctx, http.StatusInternalServerError, "secret encryption failed")
	}

	secret.AppID = appID
	secret.Value = hex.EncodeToString(encrypted)

	created, err := secretInsert(ctx, secret)
	if err != nil {
		return respond.Error(ctx, errorsx.ErrToHttpCode(err), err.Error())
	}
	return respond.JSON(ctx, http.StatusCreated, created, 1)
}

func PutSecret(ctx *echo.Context) error {
	appID, _ := ctx.Get("app_id").(uuid.UUID)
	masterKey := ctx.Get("app_key").(encryption.MasterKeyPair)

	secretID, err := uuid.Parse(ctx.Param("id"))
	if err != nil {
		return respond.Error(ctx, http.StatusBadRequest, "id must be a uuid")
	}

	existing, err := secretSelect(ctx, secretID, appID)
	if err != nil {
		return respond.Error(ctx, errorsx.ErrToHttpCode(err), "")
	}

	patch := &SamnaSecret{}
	if err := patch.Bind(ctx); err != nil {
		return respond.Error(ctx, http.StatusBadRequest, "invalid json body")
	}
	if err := patch.ValidatePatch(); err != nil {
		return respond.Error(ctx, http.StatusBadRequest, err.Error())
	}

	columns := make([]string, 0, 3)
	if patch.HasKey("key") {
		existing.Key = patch.Key
		columns = append(columns, "key")
	}
	if patch.HasKey("value") {
		encrypted, encErr := utils.AesEncrypt(patch.Value, masterKey.Seed)
		if encErr != nil {
			ctx.Logger().Error(fmt.Sprintf("PutSecret encrypt: %v", encErr))
			return respond.Error(ctx, http.StatusInternalServerError, "secret encryption failed")
		}
		existing.Value = hex.EncodeToString(encrypted)
		columns = append(columns, "value")
	}
	if patch.HasKey("expires_at") {
		existing.ExpiresAt = patch.ExpiresAt
		columns = append(columns, "expires_at")
	}
	if len(columns) == 0 {
		return respond.JSON(ctx, http.StatusOK, existing, 1)
	}

	if err := secretUpdate(ctx, existing, columns, secretID, appID); err != nil {
		return respond.Error(ctx, errorsx.ErrToHttpCode(err), err.Error())
	}
	return respond.JSON(ctx, http.StatusOK, existing, 1)
}

func DeleteSecret(ctx *echo.Context) error {
	appID, _ := ctx.Get("app_id").(uuid.UUID)
	secretID, err := uuid.Parse(ctx.Param("id"))
	if err != nil {
		return respond.Error(ctx, http.StatusBadRequest, "id must be a uuid")
	}
	secret, err := secretDelete(ctx, secretID, appID)
	if err != nil {
		return respond.Error(ctx, errorsx.ErrToHttpCode(err), "")
	}
	return respond.JSON(ctx, http.StatusOK, secret, 1)
}

func secretSelectAll(ctx *echo.Context, appID uuid.UUID) ([]SamnaSecret, error) {
	secrets := make([]SamnaSecret, 0)
	err := sdb.Instance().NewSelect().
		Model(&secrets).
		ExcludeColumn("sa_deleted_at").
		Where("app_id = ?", appID).
		Where("sa_deleted_at IS NULL").
		Scan(ctx.Request().Context())
	if err != nil {
		ctx.Logger().Error(fmt.Sprintf("secretSelectAll: %v", err))
		return nil, errorsx.ErrDbUnexpected
	}
	return secrets, nil
}

func secretSelect(ctx *echo.Context, secretID, appID uuid.UUID) (*SamnaSecret, error) {
	var secret SamnaSecret
	err := sdb.Instance().NewSelect().
		Model(&secret).
		ExcludeColumn("sa_deleted_at").
		Where("id = ?", secretID).
		Where("app_id = ?", appID).
		Where("sa_deleted_at IS NULL").
		Limit(1).
		Scan(ctx.Request().Context())
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, errorsx.ErrNotFound
		}
		ctx.Logger().Error(fmt.Sprintf("secretSelect: %v", err))
		return nil, errorsx.ErrDbUnexpected
	}
	return &secret, nil
}

func secretInsert(ctx *echo.Context, secret *SamnaSecret) (*SamnaSecret, error) {
	var secretID uuid.UUID
	if err := sdb.Instance().NewRaw(
		"SELECT (claimius.insert_secret(?, ?, ?, ?, ?, ?) -> 'samna_secret' ->> 'id')::uuid",
		secret.AppID, secret.Key, secret.Value, secret.ExpiresAt, secret.OwnerID, *secret.CreatedBy,
	).Scan(ctx.Request().Context(), &secretID); err != nil {
		var pgErr pgdriver.Error
		if errors.As(err, &pgErr) && pgErr.Field('C') == "P0001" {
			return nil, errorsx.ErrBadRequest
		}
		ctx.Logger().Error(fmt.Sprintf("secretInsert: %v", err))
		return nil, errorsx.ErrDbUnexpected
	}
	return secretSelect(ctx, secretID, secret.AppID)
}

func secretUpdate(ctx *echo.Context, secret *SamnaSecret, columns []string, secretID, appID uuid.UUID) error {
	res, err := sdb.Instance().NewUpdate().
		Model(secret).
		Column(columns...).
		Where("sa_deleted_at IS NULL").
		Where("id = ?", secretID).
		Where("app_id = ?", appID).
		Returning("*").
		Exec(ctx.Request().Context())
	if err != nil {
		ctx.Logger().Error(fmt.Sprintf("secretUpdate: %v", err))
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

func secretDelete(ctx *echo.Context, secretID, appID uuid.UUID) (*SamnaSecret, error) {
	var secret SamnaSecret
	res, err := sdb.Instance().
		NewUpdate().
		Model(&secret).
		Where("id = ?", secretID).
		Where("app_id = ?", appID).
		Where("sa_deleted_at IS NULL").
		Set("sa_deleted_at = NOW()").
		Returning("*").
		Exec(ctx.Request().Context())
	if err != nil {
		ctx.Logger().Error(fmt.Sprintf("secretDelete: %v", err))
		return nil, errorsx.ErrDbUnexpected
	}
	affected, err := res.RowsAffected()
	if err != nil {
		return nil, errorsx.ErrDbUnexpected
	}
	if affected == 0 {
		return nil, errorsx.ErrNotFound
	}
	return &secret, nil
}
