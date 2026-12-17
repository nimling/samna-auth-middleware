package echo_test

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"

	"github.com/labstack/echo/v5"
	"github.com/nimling/samna-auth-middleware/v2/client"
	saecho "github.com/nimling/samna-auth-middleware/v2/disciple/echo"
)

const cliChallenge = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"

type fakeProphet struct {
	paths  []string
	forms  []url.Values
	slugs  []string
	status int
	body   string
	bodies map[string]string
}

func (p *fakeProphet) serve(t *testing.T) {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if err := r.ParseForm(); err != nil {
			t.Errorf("parse form: %v", err)
		}
		p.paths = append(p.paths, r.Method+" "+r.URL.Path)
		p.forms = append(p.forms, r.Form)
		p.slugs = append(p.slugs, r.Header.Get("SAuth-App-Slug")+":"+r.Header.Get("SAuth-App-Secret"))
		w.Header().Set("Content-Type", "application/json")
		body, routed := p.bodies[r.URL.Path]
		if !routed {
			body = p.body
		}
		w.WriteHeader(p.status)
		w.Write([]byte(body))
	}))
	t.Cleanup(server.Close)
	t.Setenv("SAUTH_ENDPOINT", server.URL)
	t.Setenv("SAUTH_APP_SLUG", "testapp")
	t.Setenv("SAUTH_APP_SECRET", "app-secret")
	t.Setenv("SAUTH_REDIRECT_URI", "http://svc.example/api/auth/callback")
	t.Setenv("SAUTH_DEBUG_USER_ID", "")
	t.Setenv("SAUTH_DEBUG_CLIENTS", "")
}

func callCli(t *testing.T, method string, target string, form url.Values, cookies []*http.Cookie, handler echo.HandlerFunc) *httptest.ResponseRecorder {
	t.Helper()
	body := strings.NewReader("")
	if form != nil {
		body = strings.NewReader(form.Encode())
	}
	req := httptest.NewRequest(method, target, body)
	if form != nil {
		req.Header.Set(echo.HeaderContentType, echo.MIMEApplicationForm)
	}
	for _, c := range cookies {
		req.AddCookie(c)
	}
	rec := httptest.NewRecorder()
	if err := handler(echo.New().NewContext(req, rec)); err != nil {
		t.Fatalf("%s %s: %v", method, target, err)
	}
	return rec
}

func getResponseCookie(rec *httptest.ResponseRecorder, name string) *http.Cookie {
	for _, c := range rec.Result().Cookies() {
		if c.Name == name {
			return c
		}
	}
	return nil
}

func TestGetLoginSendsTheClisChallengeAndKeepsNoVerifier(t *testing.T) {
	(&fakeProphet{status: http.StatusOK}).serve(t)

	rec := callCli(t, http.MethodGet, "/api/auth/login?cli_challenge="+cliChallenge+"&cli_redirect="+url.QueryEscape("http://127.0.0.1:53682/callback")+"&cli_state=abcdefghijklmnop", nil, nil, saecho.GetLogin)

	location, err := url.Parse(rec.Header().Get("Location"))
	if err != nil || rec.Code != http.StatusTemporaryRedirect {
		t.Fatalf("status = %d location = %q", rec.Code, rec.Header().Get("Location"))
	}
	if location.Query().Get("code_challenge") != cliChallenge {
		t.Errorf("code_challenge = %q, want the cli's own", location.Query().Get("code_challenge"))
	}
	if location.Query().Get("redirect_uri") != "http://svc.example/api/auth/callback" {
		t.Errorf("redirect_uri = %q, want the service's registered callback", location.Query().Get("redirect_uri"))
	}
	if c := getResponseCookie(rec, client.PKCEVerifierCookie); c != nil && c.Value != "" {
		t.Errorf("verifier cookie = %q, want none: only the cli holds the verifier", c.Value)
	}
	if c := getResponseCookie(rec, client.CliTargetCookie); c == nil || c.Value != cliChallenge+".http://127.0.0.1:53682/callback?state=abcdefghijklmnop" {
		t.Errorf("cli target cookie = %v, want the loopback with the cli state", c)
	}
}

func TestGetLoginRefusesANonLoopbackRedirect(t *testing.T) {
	(&fakeProphet{status: http.StatusOK}).serve(t)

	for _, redirect := range []string{"https://evil.example/callback", "http://127.0.0.1/callback", "http://user@127.0.0.1:8080/", "http://10.0.0.1:8080/"} {
		rec := callCli(t, http.MethodGet, "/api/auth/login?cli_challenge="+cliChallenge+"&cli_redirect="+url.QueryEscape(redirect)+"&cli_state=abcdefghijklmnop", nil, nil, saecho.GetLogin)
		if rec.Code != http.StatusBadRequest {
			t.Errorf("cli_redirect %q: status = %d, want 400", redirect, rec.Code)
		}
	}
}

func TestGetLoginWithoutCliClearsAStaleCliTarget(t *testing.T) {
	(&fakeProphet{status: http.StatusOK}).serve(t)

	rec := callCli(t, http.MethodGet, "/api/auth/login", nil, []*http.Cookie{{Name: client.CliTargetCookie, Value: cliChallenge + ".paste"}}, saecho.GetLogin)

	if c := getResponseCookie(rec, client.CliTargetCookie); c == nil || c.MaxAge >= 0 {
		t.Errorf("cli target cookie = %v, want it cleared so a browser login is never handed to a cli", c)
	}
	if c := getResponseCookie(rec, client.PKCEVerifierCookie); c == nil || c.Value == "" {
		t.Errorf("verifier cookie missing on a browser login")
	}
}

func TestGetCallbackHandsTheCodeToTheLoopbackWithoutExchanging(t *testing.T) {
	prophet := &fakeProphet{status: http.StatusOK, body: `{}`}
	prophet.serve(t)

	cookies := []*http.Cookie{{Name: client.OAuthStateCookie, Value: "st1"}, {Name: client.CliTargetCookie, Value: cliChallenge + ".http://127.0.0.1:53682/callback?state=abcdefghijklmnop"}}
	rec := callCli(t, http.MethodGet, "/api/auth/callback?code=thecode&state=st1", nil, cookies, saecho.GetCallback)

	if rec.Code != http.StatusFound || rec.Header().Get("Location") != "http://127.0.0.1:53682/callback?code=thecode&state=abcdefghijklmnop" {
		t.Fatalf("status = %d location = %q", rec.Code, rec.Header().Get("Location"))
	}
	if len(prophet.paths) != 0 {
		t.Errorf("prophet calls = %v, want none: the cli exchanges the code with its verifier", prophet.paths)
	}
	if c := getResponseCookie(rec, "sauth_access_token"); c != nil && c.Value != "" {
		t.Errorf("access cookie written on a cli login")
	}
}

func TestGetCallbackShowsTheCodeToPasteWhenTheCliHasNoLoopback(t *testing.T) {
	(&fakeProphet{status: http.StatusOK, body: `{}`}).serve(t)

	cookies := []*http.Cookie{{Name: client.OAuthStateCookie, Value: "st1"}, {Name: client.CliTargetCookie, Value: cliChallenge + ".paste"}}
	rec := callCli(t, http.MethodGet, "/api/auth/callback?code=thecode&state=st1", nil, cookies, saecho.GetCallback)

	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "thecode") {
		t.Fatalf("status = %d, want the paste page with the code", rec.Code)
	}
	if rec.Header().Get("Cache-Control") != "no-store" || rec.Header().Get("X-Frame-Options") != "DENY" {
		t.Errorf("headers = %v", rec.Header())
	}
}

func getCliPageProphet(assetID string, updatedAt string, page string) *fakeProphet {
	return &fakeProphet{status: http.StatusOK, body: `{}`, bodies: map[string]string{
		"/sam/asset":                      `{"data":[{"id":"00000000-0000-4000-8000-000000000001","type":"logo","updated_at":"` + updatedAt + `"},{"id":"` + assetID + `","type":"cli_page","updated_at":"` + updatedAt + `"}]}`,
		"/sam/asset/" + assetID + "/data": page,
	}}
}

func callCliPaste(t *testing.T) *httptest.ResponseRecorder {
	t.Helper()
	cookies := []*http.Cookie{{Name: client.OAuthStateCookie, Value: "st1"}, {Name: client.CliTargetCookie, Value: cliChallenge + ".paste"}}
	return callCli(t, http.MethodGet, "/api/auth/callback?code=thecode&state=st1", nil, cookies, saecho.GetCallback)
}

func TestGetCallbackShowsTheStoredCliPageAndFetchesItOncePerVersion(t *testing.T) {
	prophet := getCliPageProphet("00000000-0000-4000-8000-0000000000a1", "2026-01-02T03:04:05Z", `<p id="stored">{{.App}} {{.Code}}</p>`)
	prophet.serve(t)

	for range 2 {
		rec := callCliPaste(t)
		if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `<p id="stored">testapp thecode</p>`) {
			t.Fatalf("status = %d body = %q, want the stored page with the app and the code", rec.Code, rec.Body.String())
		}
		if rec.Header().Get("Content-Security-Policy") == "" || rec.Header().Get("X-Frame-Options") != "DENY" {
			t.Errorf("headers = %v, want the page headers kept on a stored page", rec.Header())
		}
	}
	data := 0
	for _, path := range prophet.paths {
		if strings.HasSuffix(path, "/data") {
			data++
		}
	}
	if data != 1 {
		t.Errorf("data fetches = %d in %v, want 1 while the asset is unchanged", data, prophet.paths)
	}
}

func TestGetCallbackShowsTheEmbeddedCliPageWhenNoneIsStored(t *testing.T) {
	prophet := &fakeProphet{status: http.StatusOK, body: `{}`, bodies: map[string]string{"/sam/asset": `{"data":[{"id":"00000000-0000-4000-8000-000000000001","type":"logo","updated_at":"2026-01-02T03:04:05Z"}]}`}}
	prophet.serve(t)

	rec := callCliPaste(t)

	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "Paste this code in your terminal") || !strings.Contains(rec.Body.String(), "thecode") {
		t.Fatalf("status = %d, want the embedded page with the code", rec.Code)
	}
}

func TestGetCallbackShowsTheEmbeddedCliPageWhenTheStoredOneIsBad(t *testing.T) {
	cases := []struct {
		name    string
		assetID string
		page    string
	}{
		{"unparsable", "00000000-0000-4000-8000-0000000000b1", `<p>{{.Code</p>`},
		{"unexecutable", "00000000-0000-4000-8000-0000000000b2", `<p>{{.Missing}}</p>`},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			getCliPageProphet(c.assetID, "2026-02-02T03:04:05Z", c.page).serve(t)

			rec := callCliPaste(t)

			if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "Paste this code in your terminal") || !strings.Contains(rec.Body.String(), "thecode") {
				t.Fatalf("status = %d, want the embedded page with the code", rec.Code)
			}
		})
	}
}

func TestGetCallbackRefusesACliLoginWithAForeignState(t *testing.T) {
	(&fakeProphet{status: http.StatusOK, body: `{}`}).serve(t)

	cookies := []*http.Cookie{{Name: client.OAuthStateCookie, Value: "st1"}, {Name: client.CliTargetCookie, Value: cliChallenge + ".paste"}}
	rec := callCli(t, http.MethodGet, "/api/auth/callback?code=thecode&state=other", nil, cookies, saecho.GetCallback)

	if rec.Code != http.StatusTemporaryRedirect || strings.Contains(rec.Body.String(), "thecode") {
		t.Errorf("status = %d, want the login asked for afresh without showing the code", rec.Code)
	}
	if location := rec.Header().Get("Location"); !strings.HasPrefix(location, "/api/auth/login?") || !strings.Contains(location, "prompt=login") {
		t.Errorf("location = %q, want the disciple's login with prompt=login", location)
	}
}

func TestPostCliTokenExchangesTheCodeWithTheClisVerifier(t *testing.T) {
	prophet := &fakeProphet{status: http.StatusOK, body: `{"access_token":"acc","refresh_token":"ref","expires_in":900,"refresh_expires_in":2592000,"token_type":"Bearer"}`}
	prophet.serve(t)

	rec := callCli(t, http.MethodPost, "/api/auth/cli/token", url.Values{"grant_type": {"authorization_code"}, "code": {"thecode"}, "code_verifier": {"theverifier"}}, nil, saecho.PostCliToken)

	var got saecho.ResponseCliToken
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil || rec.Code != http.StatusOK {
		t.Fatalf("status = %d body = %s", rec.Code, rec.Body.String())
	}
	if got.AccessToken != "acc" || got.RefreshToken != "ref" || got.ExpiresIn != 900 || got.TokenType != "Bearer" {
		t.Errorf("token = %+v", got)
	}
	form := prophet.forms[0]
	if prophet.paths[0] != "POST /api/app/testapp/oauth/token" || form.Get("code") != "thecode" || form.Get("code_verifier") != "theverifier" || form.Get("redirect_uri") != "http://svc.example/api/auth/callback" {
		t.Errorf("prophet call = %v %v", prophet.paths, form)
	}
	if prophet.slugs[0] != "testapp:app-secret" {
		t.Errorf("prophet credentials = %q, want the app's own", prophet.slugs[0])
	}
	if rec.Header().Get("Cache-Control") != "no-store" {
		t.Errorf("Cache-Control = %q", rec.Header().Get("Cache-Control"))
	}
}

func TestPostCliTokenRelaysTheProphetsRefusal(t *testing.T) {
	(&fakeProphet{status: http.StatusBadRequest, body: `{"error":"invalid_grant","error_description":"code_verifier does not match code_challenge"}`}).serve(t)

	rec := callCli(t, http.MethodPost, "/api/auth/cli/token", url.Values{"grant_type": {"authorization_code"}, "code": {"thecode"}, "code_verifier": {"wrong"}}, nil, saecho.PostCliToken)

	if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), `"error":"invalid_grant"`) {
		t.Errorf("status = %d body = %s, want 400 invalid_grant", rec.Code, rec.Body.String())
	}
}

func TestPostCliTokenRefusesAnUnknownGrant(t *testing.T) {
	prophet := &fakeProphet{status: http.StatusOK, body: `{}`}
	prophet.serve(t)

	rec := callCli(t, http.MethodPost, "/api/auth/cli/token", url.Values{"grant_type": {"password"}}, nil, saecho.PostCliToken)

	if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "unsupported_grant_type") || len(prophet.paths) != 0 {
		t.Errorf("status = %d body = %s calls = %v", rec.Code, rec.Body.String(), prophet.paths)
	}
}

func TestPostCliRevokeRevokesTheClisRefreshFamily(t *testing.T) {
	prophet := &fakeProphet{status: http.StatusOK}
	prophet.serve(t)

	rec := callCli(t, http.MethodPost, "/api/auth/cli/revoke", url.Values{"token": {"ref"}, "token_type_hint": {"refresh_token"}}, nil, saecho.PostCliRevoke)

	if rec.Code != http.StatusOK || prophet.paths[0] != "POST /api/app/testapp/oauth/revoke" || prophet.forms[0].Get("token") != "ref" {
		t.Errorf("status = %d calls = %v forms = %v", rec.Code, prophet.paths, prophet.forms)
	}
}

func TestPostCliTokenRelaysADeadRefreshTokenAsInvalidGrant(t *testing.T) {
	(&fakeProphet{status: http.StatusUnauthorized, body: `{"error":"invalid_grant","error_description":"refresh token expired"}`}).serve(t)

	rec := callCli(t, http.MethodPost, "/api/auth/cli/token", url.Values{"grant_type": {"refresh_token"}, "refresh_token": {"dead"}}, nil, saecho.PostCliToken)

	if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), `"error":"invalid_grant"`) {
		t.Errorf("status = %d body = %s, want 400 invalid_grant so the cli asks to log in again", rec.Code, rec.Body.String())
	}
}

func TestPostCliTokenHidesTheServicesOwnClientFailure(t *testing.T) {
	(&fakeProphet{status: http.StatusUnauthorized, body: `{"error":"invalid_client","error_description":"invalid app secret"}`}).serve(t)

	rec := callCli(t, http.MethodPost, "/api/auth/cli/token", url.Values{"grant_type": {"refresh_token"}, "refresh_token": {"any"}}, nil, saecho.PostCliToken)

	if rec.Code != http.StatusBadGateway || !strings.Contains(rec.Body.String(), `"error":"server_error"`) {
		t.Errorf("status = %d body = %s, want 502 server_error: the service's own secret is not the cli's fault", rec.Code, rec.Body.String())
	}
}

func getFailedCliCallback(t *testing.T, target string) *httptest.ResponseRecorder {
	t.Helper()
	(&fakeProphet{status: http.StatusOK, body: `{}`}).serve(t)
	cookies := []*http.Cookie{{Name: client.OAuthStateCookie, Value: "st1"}, {Name: client.CliTargetCookie, Value: cliChallenge + "." + target}}
	return callCli(t, http.MethodGet, "/api/auth/callback?code=thecode&state=other", nil, cookies, saecho.GetCallback)
}

func TestGetCallbackRetriesALoopbackCliLoginWithTheCliParameters(t *testing.T) {
	rec := getFailedCliCallback(t, "http://127.0.0.1:53682/callback?state=abcdefghijklmnop")

	location, err := url.Parse(rec.Header().Get("Location"))
	if err != nil || rec.Code != http.StatusTemporaryRedirect {
		t.Fatalf("status = %d location = %q", rec.Code, rec.Header().Get("Location"))
	}
	q := location.Query()
	if q.Get("cli_challenge") != cliChallenge || q.Get("cli_redirect") != "http://127.0.0.1:53682/callback" || q.Get("cli_state") != "abcdefghijklmnop" {
		t.Errorf("retry query = %v, want the cli's challenge, redirect and state", q)
	}
	if c := getResponseCookie(rec, client.CliTargetCookie); c == nil || c.MaxAge >= 0 {
		t.Errorf("cli target cookie = %v, want it cleared for the retry to set afresh", c)
	}
}

func TestGetCallbackRetriesAPasteCliLoginWithTheChallengeOnly(t *testing.T) {
	rec := getFailedCliCallback(t, "paste")

	location, err := url.Parse(rec.Header().Get("Location"))
	if err != nil || rec.Code != http.StatusTemporaryRedirect {
		t.Fatalf("status = %d location = %q", rec.Code, rec.Header().Get("Location"))
	}
	q := location.Query()
	if q.Get("cli_challenge") != cliChallenge || q.Has("cli_redirect") || q.Has("cli_state") {
		t.Errorf("retry query = %v, want the challenge alone", q)
	}
}

func TestGetCallbackRetriesABrowserLoginWithoutCliParameters(t *testing.T) {
	(&fakeProphet{status: http.StatusOK, body: `{}`}).serve(t)
	cookies := []*http.Cookie{{Name: client.OAuthStateCookie, Value: "st1"}, {Name: client.PKCEVerifierCookie, Value: "ver1"}}
	rec := callCli(t, http.MethodGet, "/api/auth/callback?code=thecode&state=other", nil, cookies, saecho.GetCallback)

	location, err := url.Parse(rec.Header().Get("Location"))
	if err != nil || rec.Code != http.StatusTemporaryRedirect {
		t.Fatalf("status = %d location = %q", rec.Code, rec.Header().Get("Location"))
	}
	for _, key := range []string{"cli_challenge", "cli_redirect", "cli_state"} {
		if location.Query().Has(key) {
			t.Errorf("retry query = %v, want no %s on a browser login", location.Query(), key)
		}
	}
}

func TestGetLoginAfterAFailedCliCallbackEndsAtTheLoopbackLikeTheFirst(t *testing.T) {
	rec := getFailedCliCallback(t, "http://127.0.0.1:53682/callback?state=abcdefghijklmnop")
	retry := rec.Header().Get("Location")
	login := callCli(t, http.MethodGet, retry, nil, nil, saecho.GetLogin)

	location, err := url.Parse(login.Header().Get("Location"))
	if err != nil || login.Code != http.StatusTemporaryRedirect {
		t.Fatalf("status = %d location = %q", login.Code, login.Header().Get("Location"))
	}
	if location.Query().Get("code_challenge") != cliChallenge {
		t.Errorf("code_challenge = %q, want the cli's own", location.Query().Get("code_challenge"))
	}
	if c := getResponseCookie(login, client.CliTargetCookie); c == nil || c.Value != cliChallenge+".http://127.0.0.1:53682/callback?state=abcdefghijklmnop" {
		t.Errorf("cli target cookie = %v, want the loopback with the cli state", c)
	}
}
