package echo

import (
	"bytes"
	_ "embed"
	"errors"
	"fmt"
	"html/template"
	"io"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/labstack/echo/v5"
	"github.com/nimling/samna-auth-middleware/v2/client"
	"github.com/nimling/samna-auth-middleware/v2/utils"
)

const (
	CliTokenPath        = "/api/auth/cli/token"
	CliRevokePath       = "/api/auth/cli/revoke"
	cliTargetPaste      = "paste"
	cliCookieSeparator  = "."
	cliGrantAuthCode    = "authorization_code"
	cliGrantRefresh     = "refresh_token"
	cliDebugRefusal     = "this server runs in debug mode and authenticates every request as the debug user, so there is no cli to sign in"
	cliTargetRefusal    = "cli_challenge must be an S256 challenge, cli_redirect a loopback address with a port and cli_state set with it"
	cliLoopbackScheme   = "http"
	cliLoopbackIPv4     = "127.0.0.1"
	cliLoopbackIPv6     = "::1"
	cliLoopbackHostname = "localhost"
	cliPageAssetType    = "cli_page"
	storedPageMaxBytes  = 1 << 20
)

var cliChallengePattern = regexp.MustCompile(`^[A-Za-z0-9_-]{43}$`)

var cliStatePattern = regexp.MustCompile(`^[A-Za-z0-9_-]{16,128}$`)

//go:embed cli/code.html
var cliCodeSource string

var cliCodeTemplate = template.Must(template.New("code").Parse(cliCodeSource))

type ResponseCliToken struct {
	AccessToken      string `json:"access_token"`
	TokenType        string `json:"token_type"`
	ExpiresIn        int    `json:"expires_in"`
	RefreshToken     string `json:"refresh_token,omitempty"`
	RefreshExpiresIn int    `json:"refresh_expires_in,omitempty"`
}

type ResponseOAuthError struct {
	Error            string `json:"error"`
	ErrorDescription string `json:"error_description,omitempty"`
}

type TemplateCliCode struct {
	App  string
	Code string
}

type storedPageAsset struct {
	ID        uuid.UUID `json:"id"`
	Type      *string   `json:"type"`
	UpdatedAt time.Time `json:"updated_at"`
}

type storedPage struct {
	assetID   uuid.UUID
	updatedAt time.Time
	template  *template.Template
}

var storedPageCache sync.Map

func PostCliToken(ctx *echo.Context) error {
	if utils.GetDebugMode() != utils.DebugModeNone {
		return respondOAuthError(ctx, http.StatusBadRequest, "invalid_request", cliDebugRefusal)
	}
	if err := ctx.Request().ParseForm(); err != nil {
		return respondOAuthError(ctx, http.StatusBadRequest, "invalid_request", "malformed token request")
	}
	slug := utils.Cfg().AppSlug
	secret := utils.Cfg().AppSecret
	tokenURL, err := client.TokenURLFor(slug)
	if err != nil {
		ctx.Logger().Error(fmt.Sprintf("PostCliToken url: %v", err))
		return respondOAuthError(ctx, http.StatusInternalServerError, "server_error", "")
	}

	var tokens *client.ResponseToken
	switch ctx.FormValue("grant_type") {
	case cliGrantAuthCode:
		tokens, err = client.PostAuthCode(ctx.Request().Context(), tokenURL, slug, secret, ctx.FormValue("code"), utils.Cfg().RedirectURI, ctx.FormValue("code_verifier"))
	case cliGrantRefresh:
		tokens, err = client.PostRefreshToken(ctx.Request().Context(), tokenURL, slug, secret, ctx.FormValue("refresh_token"))
	default:
		return respondOAuthError(ctx, http.StatusBadRequest, "unsupported_grant_type", "")
	}
	if err != nil {
		var tokenErr *client.TokenError
		if errors.As(err, &tokenErr) && tokenErr.Status < http.StatusInternalServerError && tokenErr.Code != "invalid_client" {
			return respondOAuthError(ctx, http.StatusBadRequest, tokenErr.Code, tokenErr.Description)
		}
		ctx.Logger().Error(fmt.Sprintf("PostCliToken: %v", err))
		return respondOAuthError(ctx, http.StatusBadGateway, "server_error", "")
	}

	setNoStore(ctx)
	return ctx.JSON(http.StatusOK, ResponseCliToken{
		AccessToken:      tokens.AccessToken,
		TokenType:        "Bearer",
		ExpiresIn:        tokens.AccessExpiresIn,
		RefreshToken:     tokens.RefreshToken,
		RefreshExpiresIn: tokens.RefreshExpiresIn,
	})
}

func PostCliRevoke(ctx *echo.Context) error {
	if err := ctx.Request().ParseForm(); err != nil {
		return respondOAuthError(ctx, http.StatusBadRequest, "invalid_request", "malformed revocation request")
	}
	token := ctx.FormValue("token")
	if token == "" || ctx.FormValue("token_type_hint") == "access_token" {
		return ctx.NoContent(http.StatusOK)
	}
	slug := utils.Cfg().AppSlug
	revokeURL, err := client.RevokeURLFor(slug)
	if err != nil {
		ctx.Logger().Error(fmt.Sprintf("PostCliRevoke url: %v", err))
		return respondOAuthError(ctx, http.StatusInternalServerError, "server_error", "")
	}
	if err := client.PostRevoke(ctx.Request().Context(), revokeURL, slug, utils.Cfg().AppSecret, token); err != nil {
		ctx.Logger().Error(fmt.Sprintf("PostCliRevoke: %v", err))
		return respondOAuthError(ctx, http.StatusServiceUnavailable, "temporarily_unavailable", "")
	}
	return ctx.NoContent(http.StatusOK)
}

func getCliTarget(challenge string, redirect string, state string) (string, bool) {
	if !cliChallengePattern.MatchString(challenge) {
		return "", false
	}
	if redirect == "" {
		return cliTargetPaste, true
	}
	if !cliStatePattern.MatchString(state) {
		return "", false
	}
	target, ok := getCliLoopback(redirect)
	if !ok {
		return "", false
	}
	q := target.Query()
	q.Set("state", state)
	target.RawQuery = q.Encode()
	return target.String(), true
}

func getCliLoopback(redirect string) (*url.URL, bool) {
	target, err := url.Parse(redirect)
	if err != nil || target.Scheme != cliLoopbackScheme || target.User != nil || target.Fragment != "" || target.Port() == "" {
		return nil, false
	}
	host := target.Hostname()
	if host == cliLoopbackHostname {
		return target, true
	}
	ip := net.ParseIP(host)
	if ip == nil || !(ip.Equal(net.ParseIP(cliLoopbackIPv4)) || ip.Equal(net.ParseIP(cliLoopbackIPv6))) {
		return nil, false
	}
	return target, true
}

func respondCliCode(ctx *echo.Context, target string, code string) error {
	setNoStore(ctx)
	if target != cliTargetPaste {
		loopback, ok := getCliLoopback(target)
		if !ok {
			return respondError(ctx, http.StatusBadRequest, cliTargetRefusal)
		}
		q := loopback.Query()
		q.Set("code", code)
		loopback.RawQuery = q.Encode()
		return Redirect(ctx, http.StatusFound, loopback.String())
	}

	page, err := getPageHTML(ctx, cliPageAssetType, cliCodeTemplate, TemplateCliCode{App: utils.Cfg().AppSlug, Code: code})
	if err != nil {
		ctx.Logger().Error(fmt.Sprintf("respondCliCode: %v", err))
		return respondError(ctx, http.StatusInternalServerError, "Internal Server Error")
	}

	header := ctx.Response().Header()
	header.Set(echo.HeaderContentType, echo.MIMETextHTMLCharsetUTF8)
	header.Set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'")
	header.Set("X-Frame-Options", "DENY")
	header.Set("Referrer-Policy", "no-referrer")
	ctx.Response().WriteHeader(http.StatusOK)
	_, err = ctx.Response().Write(page)
	return err
}

func respondOAuthError(ctx *echo.Context, status int, code string, description string) error {
	setNoStore(ctx)
	return ctx.JSON(status, ResponseOAuthError{Error: code, ErrorDescription: description})
}

func setNoStore(ctx *echo.Context) {
	ctx.Response().Header().Set("Cache-Control", "no-store")
	ctx.Response().Header().Set("Pragma", "no-cache")
}

func getStoredPageTemplate(ctx *echo.Context, assetType string) *template.Template {
	if utils.GetDebugMode() != utils.DebugModeNone {
		return nil
	}
	reqCtx := ctx.Request().Context()
	var assets []storedPageAsset
	if err := client.Get(reqCtx, "asset", &assets); err != nil {
		ctx.Logger().Warn(fmt.Sprintf("%s list: %v", assetType, err))
		return nil
	}
	var stored *storedPageAsset
	for i := range assets {
		if assets[i].Type != nil && *assets[i].Type == assetType && (stored == nil || assets[i].UpdatedAt.After(stored.UpdatedAt)) {
			stored = &assets[i]
		}
	}
	if stored == nil {
		storedPageCache.Delete(assetType)
		return nil
	}
	if value, ok := storedPageCache.Load(assetType); ok {
		if cached := value.(*storedPage); cached.assetID == stored.ID && cached.updatedAt.Equal(stored.UpdatedAt) {
			return cached.template
		}
	}
	resp, err := client.GetStream(reqCtx, "asset/"+stored.ID.String()+"/data", nil)
	if err != nil {
		ctx.Logger().Warn(fmt.Sprintf("%s data %s: %v", assetType, stored.ID, err))
		return nil
	}
	defer resp.Body.Close()
	source, err := io.ReadAll(io.LimitReader(resp.Body, storedPageMaxBytes))
	if err != nil {
		ctx.Logger().Warn(fmt.Sprintf("%s read %s: %v", assetType, stored.ID, err))
		return nil
	}
	parsed, err := template.New(assetType).Parse(string(source))
	if err != nil {
		ctx.Logger().Warn(fmt.Sprintf("%s parse %s: %v", assetType, stored.ID, err))
		return nil
	}
	storedPageCache.Store(assetType, &storedPage{assetID: stored.ID, updatedAt: stored.UpdatedAt, template: parsed})
	return parsed
}

func getPageHTML(ctx *echo.Context, assetType string, builtin *template.Template, data any) ([]byte, error) {
	var page bytes.Buffer
	if stored := getStoredPageTemplate(ctx, assetType); stored != nil {
		err := stored.Execute(&page, data)
		if err == nil {
			return page.Bytes(), nil
		}
		ctx.Logger().Warn(fmt.Sprintf("%s execute: %v", assetType, err))
		page.Reset()
	}
	err := builtin.Execute(&page, data)
	return page.Bytes(), err
}

func getCliCookieTarget(value string) string {
	_, target, _ := strings.Cut(value, cliCookieSeparator)
	return target
}

func getCliRetryParams(value string) url.Values {
	params := url.Values{}
	challenge, target, ok := strings.Cut(value, cliCookieSeparator)
	if !ok || !cliChallengePattern.MatchString(challenge) {
		return params
	}
	params.Set("cli_challenge", challenge)
	if target == cliTargetPaste {
		return params
	}
	loopback, ok := getCliLoopback(target)
	if !ok {
		return url.Values{}
	}
	q := loopback.Query()
	params.Set("cli_state", q.Get("state"))
	q.Del("state")
	loopback.RawQuery = q.Encode()
	params.Set("cli_redirect", loopback.String())
	return params
}
