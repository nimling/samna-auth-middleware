//go:build dbtest

package echo_test

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/golang-jwt/jwt/v5"
	"github.com/google/uuid"
	"github.com/labstack/echo/v5"
	pecho "github.com/nimling/samna-auth-middleware/v2/prophet/echo"
	psdb "github.com/nimling/samna-auth-middleware/v2/prophet/sdb"
)

type scopeCall struct {
	name    string
	handler echo.HandlerFunc
	method  string
	params  echo.PathValues
	body    string
	actor   uuid.UUID
	done    string
	args    []any
	status  int
}

func getScopeStatus(c scopeCall, appID uuid.UUID) (int, string) {
	req := httptest.NewRequest(c.method, "/", strings.NewReader(c.body))
	req.Header.Set(echo.HeaderContentType, echo.MIMEApplicationJSON)
	req.Header.Set("SAuth-Forwarded-User", c.actor.String())
	rec := httptest.NewRecorder()
	ctx := echo.New().NewContext(req, rec)
	if c.params != nil {
		ctx.SetPathValues(c.params)
	}
	ctx.Set("app_id", appID)
	ctx.Set("app_secret", "gotest")
	ctx.Set("request_id", uuid.New())
	_ = c.handler(ctx)
	return rec.Code, rec.Body.String()
}

func getScopeDone(t *testing.T, c scopeCall) bool {
	t.Helper()
	var done bool
	if err := psdb.Instance().NewRaw(c.done, c.args...).Scan(context.Background(), &done); err != nil {
		t.Fatalf("%s: read back: %v", c.name, err)
	}
	return done
}

func runScopeCalls(t *testing.T, appID uuid.UUID, calls []scopeCall) {
	t.Helper()
	for _, c := range calls {
		before := false
		if c.done != "" {
			before = getScopeDone(t, c)
		}
		if code, body := getScopeStatus(c, otherApp); code != http.StatusNotFound {
			t.Fatalf("%s from an app not linked to the organization: want 404, got %d %s", c.name, code, body)
		}
		if c.done != "" && getScopeDone(t, c) != before {
			t.Fatalf("%s from an app not linked to the organization must change nothing", c.name)
		}
		if code, body := getScopeStatus(c, appID); code != c.status {
			t.Fatalf("%s from the linked app: want %d, got %d %s", c.name, c.status, code, body)
		}
		if c.done != "" && !getScopeDone(t, c) {
			t.Fatalf("%s from the linked app must be stored", c.name)
		}
	}
}

type scopeFixture struct {
	app, claim, actorGrant, org, member, memberGrant uuid.UUID
}

func postScopeClaim(t *testing.T, org uuid.UUID, access int) uuid.UUID {
	t.Helper()
	ctx := context.Background()
	var id uuid.UUID
	if err := psdb.Instance().NewRaw(`
		SELECT (claimius.insert_claim(p_name => ?, p_description => NULL, p_sa_access => ?,
		        p_sa_owner_id => ?, p_sa_root_id => ?, p_sa_created_by => ?) -> 'claim' ->> 'id')::UUID
	`, "Scope "+uuid.NewString(), access, org, org, grantUser).Scan(ctx, &id); err != nil {
		t.Fatalf("claim: %v", err)
	}
	if _, err := psdb.Instance().ExecContext(ctx, `
		SELECT claimius.insert_claim_object(p_claim_id => ?, p_sa_owner_id => ?, p_sa_root_id => ?,
		       p_sa_created_by => ?, p_object_id => ?, p_object_type => 'claimius.organization', p_inherits => TRUE)
	`, id, org, org, grantUser, org); err != nil {
		t.Fatalf("binding: %v", err)
	}
	return id
}

func getScopeGrant(t *testing.T, claimID, userID uuid.UUID) uuid.UUID {
	t.Helper()
	var id uuid.UUID
	if err := psdb.Instance().NewRaw(`SELECT id FROM claimius.user_claim WHERE claim_id = ? AND user_id = ? AND sa_deleted_at IS NULL LIMIT 1`, claimID, userID).
		Scan(context.Background(), &id); err != nil {
		t.Fatalf("grant: %v", err)
	}
	return id
}

func postScopeUser(t *testing.T, appID uuid.UUID) uuid.UUID {
	t.Helper()
	user := uuid.New()
	if _, err := psdb.Instance().ExecContext(context.Background(),
		`SELECT claimius.upsert_app_user(p_user_id => ?, p_app_id => ?, p_first_name => 'Scoped')`, user, appID); err != nil {
		t.Fatalf("user: %v", err)
	}
	return user
}

func getScopeFixture(t *testing.T) scopeFixture {
	t.Helper()
	appID, claimID := getGrantFixture(t)
	ctx := context.Background()
	f := scopeFixture{app: appID, claim: claimID, actorGrant: getScopeGrant(t, claimID, grantUser), org: uuid.New()}
	if _, err := psdb.Instance().ExecContext(ctx, `
		INSERT INTO claimius.organization (id, name, type, sa_owner_id, sa_root_id, sa_level, sa_created_by)
		VALUES (?, 'Scope home', 'customer', ?, ?, 0, ?)
	`, f.org, f.org, f.org, grantUser); err != nil {
		t.Fatalf("organization: %v", err)
	}
	if _, err := psdb.Instance().ExecContext(ctx, `SELECT claimius.upsert_app_object(?, 'claimius.organization', ?, ?)`, appID, f.org, grantUser); err != nil {
		t.Fatalf("link organization: %v", err)
	}
	f.member = postScopeUser(t, appID)
	if err := psdb.Instance().NewRaw(`SELECT id FROM claimius.user_claim WHERE user_id = ? AND sa_deleted_at IS NULL LIMIT 1`, f.member).Scan(ctx, &f.memberGrant); err != nil {
		t.Fatalf("member grant: %v", err)
	}
	return f
}

func TestAnUnlinkedAppNeverReachesAUser(t *testing.T) {
	f := getScopeFixture(t)
	id := echo.PathValues{{Name: "id", Value: f.member.String()}}
	name := "scope-" + strings.ReplaceAll(f.member.String()[:8], "-", "")
	assets := scopeCall{handler: pecho.GetUserAssets, method: http.MethodGet, params: id, actor: f.member}
	if code, body := getScopeStatus(assets, otherApp); code != http.StatusNotFound {
		t.Fatalf("user assets from an app not linked to the organization: want 404, got %d %s", code, body)
	}
	runScopeCalls(t, f.app, []scopeCall{
		{name: "user read", handler: pecho.GetUser, method: http.MethodGet, params: id, actor: f.member, status: http.StatusOK},
		{name: "user claims", handler: pecho.GetUserClaims, method: http.MethodGet, params: id, actor: f.member, status: http.StatusOK},
		{name: "user update", handler: pecho.PutUser, method: http.MethodPatch, params: id, body: `{"first_name":"Renamed"}`, actor: f.member, status: http.StatusOK,
			done: `SELECT first_name = 'Renamed' FROM claimius.samna_user WHERE user_id = ?`, args: []any{f.member}},
		{name: "user name", handler: pecho.PutUserName, method: http.MethodPut, body: `{"user_id":"` + f.member.String() + `","user_name":"` + name + `"}`, actor: f.member, status: http.StatusOK,
			done: `SELECT user_name IS NOT DISTINCT FROM ? FROM claimius.samna_user WHERE user_id = ?`, args: []any{name, f.member}},
		{name: "profile item", handler: pecho.PutProfileItem, method: http.MethodPut,
			body: `{"user_id":"` + f.member.String() + `","field":"certificate","schema":{"type":"string"},"value":"held"}`, actor: f.member, status: http.StatusOK,
			done: `SELECT profile <> '{}'::JSONB FROM claimius.samna_user WHERE user_id = ?`, args: []any{f.member}},
		{name: "user delete", handler: pecho.DeleteUser, method: http.MethodDelete, params: id, actor: f.member, status: http.StatusOK,
			done: `SELECT sa_deleted_at IS NOT NULL FROM claimius.samna_user WHERE user_id = ?`, args: []any{f.member}},
	})
}

func TestAnUnlinkedAppNeverAddsToAnOrganization(t *testing.T) {
	f := getScopeFixture(t)
	org, claim, actor := f.org.String(), f.claim.String(), f.actorGrant.String()
	grant := `"claim_id":"` + claim + `","owner_id":"` + org + `","created_by":"` + actor + `"`
	external := "scope-" + uuid.NewString()
	subject := "scope-" + uuid.NewString()
	token, err := jwt.NewWithClaims(jwt.SigningMethodHS256, jwt.MapClaims{"sub": subject}).SignedString([]byte("host-system"))
	if err != nil {
		t.Fatalf("sign: %v", err)
	}
	direct, member := uuid.NewString()+"@test.local", uuid.NewString()+"@test.local"
	clientName, locationName := "Scope "+uuid.NewString(), "Scope "+uuid.NewString()
	userByMail := `SELECT EXISTS (SELECT 1 FROM claimius.samna_user WHERE email = ? AND sa_deleted_at IS NULL)`
	identity := `SELECT EXISTS (SELECT 1 FROM claimius.user_identity WHERE external_id = ? AND sa_deleted_at IS NULL)`
	calls := []scopeCall{
		{name: "user with a claim", handler: pecho.PostUser, method: http.MethodPost, body: `{"email":"` + direct + `","first_name":"Direct","claim_id":"` + claim + `","created_by":"` + actor + `"}`,
			actor: grantUser, status: http.StatusCreated, done: userByMail, args: []any{direct}},
		{name: "organization user", handler: pecho.PostUser, method: http.MethodPost, body: `{"email":"` + member + `","first_name":"Member",` + grant + `}`,
			actor: grantUser, status: http.StatusCreated, done: userByMail, args: []any{member}},
		{name: "external user", handler: pecho.PostUserExternal, method: http.MethodPost, body: `{"user":{"external_id":"` + external + `","first_name":"External"},` + grant + `}`,
			actor: grantUser, status: http.StatusCreated, done: identity, args: []any{external}},
		{name: "token user", handler: pecho.PostUserToken, method: http.MethodPost, body: `{"token":"` + token + `",` + grant + `}`,
			actor: grantUser, status: http.StatusCreated, done: identity, args: []any{subject}},
		{name: "client", handler: pecho.PostClient, method: http.MethodPost, body: `{"name":"` + clientName + `","owner_id":"` + org + `"}`,
			actor: grantUser, status: http.StatusCreated, done: `SELECT EXISTS (SELECT 1 FROM claimius.samna_client WHERE name = ?)`, args: []any{clientName}},
		{name: "location", handler: pecho.PostLocation, method: http.MethodPost, body: `{"name":"` + locationName + `","owner_id":"` + org + `","created_by":"` + actor + `"}`,
			actor: grantUser, status: http.StatusCreated, done: `SELECT EXISTS (SELECT 1 FROM claimius.location WHERE name = ?)`, args: []any{locationName}},
	}
	runScopeCalls(t, f.app, calls)

	var location uuid.UUID
	if err := psdb.Instance().NewRaw(`SELECT id FROM claimius.location WHERE name = ?`, locationName).Scan(context.Background(), &location); err != nil {
		t.Fatalf("location: %v", err)
	}
	runScopeCalls(t, f.app, []scopeCall{
		{name: "location claims", handler: pecho.GetLocationClaims, method: http.MethodGet, params: echo.PathValues{{Name: "id", Value: location.String()}}, actor: grantUser, status: http.StatusOK},
	})

	stranger := uuid.NewString()
	for _, c := range calls[1:4] {
		c.body = strings.NewReplacer(actor, f.memberGrant.String(), member, stranger+"@test.local", external, stranger, token, token).Replace(c.body)
		if code, body := getScopeStatus(c, f.app); code != http.StatusForbidden {
			t.Fatalf("%s with a grant the forwarded user does not hold: want 403, got %d %s", c.name, code, body)
		}
	}
}

func TestAnUnlinkedAppNeverReachesAClaim(t *testing.T) {
	f := getScopeFixture(t)
	ctx := context.Background()
	member := postScopeUser(t, f.app)
	object := uuid.New()
	if _, err := psdb.Instance().ExecContext(ctx, `
		INSERT INTO claimius.organization (id, name, type, sa_owner_id, sa_root_id, sa_level, sa_created_by)
		VALUES (?, 'Scope object', 'customer', ?, ?, 1, ?)
	`, object, grantRoot, grantRoot, grantUser); err != nil {
		t.Fatalf("organization: %v", err)
	}
	claim := echo.PathValue{Name: "claim_id", Value: f.claim.String()}
	userBody := `{"user_id":"` + member.String() + `","owner_id":"` + grantRoot.String() + `","created_by":"` + f.actorGrant.String() + `"}`
	objectBody := `{"object_id":"` + object.String() + `","object_type":"claimius.organization","access":4,"owner_id":"` + grantRoot.String() + `","root_id":"` + grantRoot.String() + `","created_by":"` + f.actorGrant.String() + `"}`

	var held uuid.UUID
	if err := psdb.Instance().NewRaw(`SELECT id FROM claimius.user_claim WHERE user_id = ? AND sa_deleted_at IS NULL LIMIT 1`, member).Scan(ctx, &held); err != nil {
		t.Fatalf("member grant: %v", err)
	}
	for _, c := range []scopeCall{
		{name: "user grant", handler: pecho.PostClaimUser, method: http.MethodPost, params: echo.PathValues{claim},
			body: strings.Replace(userBody, f.actorGrant.String(), held.String(), 1), actor: grantUser},
		{name: "object binding", handler: pecho.PostClaimObject, method: http.MethodPost, params: echo.PathValues{claim},
			body: strings.Replace(objectBody, f.actorGrant.String(), held.String(), 1), actor: grantUser},
	} {
		if code, body := getScopeStatus(c, f.app); code != http.StatusForbidden {
			t.Fatalf("%s with a grant the forwarded user does not hold: want 403, got %d %s", c.name, code, body)
		}
	}

	granted := `SELECT EXISTS (SELECT 1 FROM claimius.user_claim WHERE claim_id = ? AND user_id = ? AND sa_deleted_at IS NULL)`
	bound := `SELECT EXISTS (SELECT 1 FROM claimius.claim_object WHERE claim_id = ? AND object_id = ? AND sa_deleted_at IS NULL)`
	runScopeCalls(t, f.app, []scopeCall{
		{name: "claim read", handler: pecho.GetClaim, method: http.MethodGet, params: echo.PathValues{{Name: "id", Value: f.claim.String()}}, actor: grantUser, status: http.StatusOK},
		{name: "user grant", handler: pecho.PostClaimUser, method: http.MethodPost, params: echo.PathValues{claim}, body: userBody, actor: grantUser, status: http.StatusCreated,
			done: granted, args: []any{f.claim, member}},
		{name: "object binding", handler: pecho.PostClaimObject, method: http.MethodPost, params: echo.PathValues{claim}, body: objectBody, actor: grantUser, status: http.StatusCreated,
			done: bound, args: []any{f.claim, object}},
	})

	var grantID, bindingID uuid.UUID
	grantID = getScopeGrant(t, f.claim, member)
	if err := psdb.Instance().NewRaw(`SELECT id FROM claimius.claim_object WHERE claim_id = ? AND object_id = ? AND sa_deleted_at IS NULL`, f.claim, object).Scan(ctx, &bindingID); err != nil {
		t.Fatalf("binding: %v", err)
	}
	grantParams := echo.PathValues{claim, {Name: "id", Value: grantID.String()}}
	bindingParams := echo.PathValues{claim, {Name: "id", Value: bindingID.String()}}
	runScopeCalls(t, f.app, []scopeCall{
		{name: "user grant patch", handler: pecho.PatchClaimUser, method: http.MethodPatch, params: grantParams, body: `{"reason":"scoped"}`, actor: grantUser, status: http.StatusOK,
			done: `SELECT reason IS NOT DISTINCT FROM 'scoped' FROM claimius.user_claim WHERE id = ?`, args: []any{grantID}},
		{name: "object binding patch", handler: pecho.PatchClaimObject, method: http.MethodPatch, params: bindingParams, body: `{"reason":"scoped"}`, actor: grantUser, status: http.StatusOK,
			done: `SELECT reason IS NOT DISTINCT FROM 'scoped' FROM claimius.claim_object WHERE id = ?`, args: []any{bindingID}},
		{name: "user grant delete", handler: pecho.DeleteClaimUser, method: http.MethodDelete, params: grantParams, actor: grantUser, status: http.StatusOK,
			done: `SELECT sa_deleted_at IS NOT NULL FROM claimius.user_claim WHERE id = ?`, args: []any{grantID}},
		{name: "object binding delete", handler: pecho.DeleteClaimObject, method: http.MethodDelete, params: bindingParams, actor: grantUser, status: http.StatusOK,
			done: `SELECT sa_deleted_at IS NOT NULL FROM claimius.claim_object WHERE id = ?`, args: []any{bindingID}},
	})

	spare := postScopeClaim(t, f.org, 4)
	claimParams := echo.PathValues{{Name: "id", Value: spare.String()}}
	runScopeCalls(t, f.app, []scopeCall{
		{name: "claim update", handler: pecho.PutClaim, method: http.MethodPatch, params: claimParams, body: `{"description":"scoped"}`, actor: grantUser, status: http.StatusOK,
			done: `SELECT description IS NOT DISTINCT FROM 'scoped' FROM claimius.claim WHERE id = ?`, args: []any{spare}},
		{name: "claim delete", handler: pecho.DeleteClaim, method: http.MethodDelete, params: claimParams, actor: grantUser, status: http.StatusOK,
			done: `SELECT sa_deleted_at IS NOT NULL FROM claimius.claim WHERE id = ?`, args: []any{spare}},
	})
}

func TestAnUnlinkedAppNeverGrantsAClientOrWritesACode(t *testing.T) {
	f := getScopeFixture(t)
	ctx := context.Background()
	owners, invited := postScopeClaim(t, f.org, 15), postScopeClaim(t, f.org, 4)
	if _, err := psdb.Instance().ExecContext(ctx, `SELECT claimius.insert_user_claim(p_claim_id => ?, p_user_id => ?, p_sa_owner_id => ?, p_sa_created_by => ?)`,
		owners, f.member, f.org, grantUser); err != nil {
		t.Fatalf("grant owner: %v", err)
	}
	clients := map[uuid.UUID]uuid.UUID{}
	users := map[uuid.UUID]uuid.UUID{}
	for _, app := range []uuid.UUID{f.app, otherApp} {
		var id, user uuid.UUID
		if err := psdb.Instance().NewRaw(`INSERT INTO claimius.samna_client (name, app_id, secret_hash, sa_owner_id) VALUES ('Scope client', ?, 'hash', ?) RETURNING id, client_id`, app, f.org).
			Scan(ctx, &id, &user); err != nil {
			t.Fatalf("client: %v", err)
		}
		if _, err := psdb.Instance().ExecContext(ctx, `SELECT claimius.upsert_app_user(p_user_id => ?, p_app_id => ?, p_first_name => 'Scope client')`, user, app); err != nil {
			t.Fatalf("client user: %v", err)
		}
		clients[app], users[app] = id, user
	}
	grant := `{"claim_id":"` + invited.String() + `","owner_id":"` + f.org.String() + `","created_by":"` + f.actorGrant.String() + `"}`
	granted := `SELECT EXISTS (SELECT 1 FROM claimius.user_claim WHERE claim_id = ? AND user_id = ? AND sa_deleted_at IS NULL)`
	post := scopeCall{name: "client grant", handler: pecho.PostClientClaim, method: http.MethodPost, body: grant, actor: grantUser, done: granted}
	drop := scopeCall{name: "client grant delete", handler: pecho.DeleteClientClaim, method: http.MethodDelete, actor: grantUser, done: granted}
	params := func(app uuid.UUID) echo.PathValues {
		return echo.PathValues{{Name: "id", Value: clients[app].String()}, {Name: "claim_id", Value: invited.String()}}
	}

	post.params, post.args = params(otherApp), []any{invited, users[otherApp]}
	if code, body := getScopeStatus(post, otherApp); code != http.StatusNotFound || getScopeDone(t, post) {
		t.Fatalf("client grant of a claim of an unlinked organization: want 404 and no grant, got %d %s", code, body)
	}
	post.params, post.args = params(f.app), []any{invited, users[f.app]}
	if code, body := getScopeStatus(post, f.app); code != http.StatusCreated || !getScopeDone(t, post) {
		t.Fatalf("client grant from the linked app: want 201, got %d %s", code, body)
	}
	if _, err := psdb.Instance().ExecContext(ctx, `SELECT claimius.insert_user_claim(p_claim_id => ?, p_user_id => ?, p_sa_owner_id => ?, p_sa_created_by => ?)`,
		invited, users[otherApp], f.org, grantUser); err != nil {
		t.Fatalf("grant other client: %v", err)
	}
	drop.params, drop.args = params(otherApp), []any{invited, users[otherApp]}
	if code, body := getScopeStatus(drop, otherApp); code != http.StatusNotFound || !getScopeDone(t, drop) {
		t.Fatalf("client grant delete of a claim of an unlinked organization: want 404 and the grant kept, got %d %s", code, body)
	}
	drop.params, drop.args = params(f.app), []any{invited, users[f.app]}
	if code, body := getScopeStatus(drop, f.app); code != http.StatusOK || getScopeDone(t, drop) {
		t.Fatalf("client grant delete from the linked app: want 200, got %d %s", code, body)
	}

	hash := strings.ReplaceAll(uuid.NewString()+uuid.NewString(), "-", "")
	runScopeCalls(t, f.app, []scopeCall{
		{name: "code", handler: pecho.PostCode, method: http.MethodPost, body: `{"claim_id":"` + invited.String() + `","user_id":"` + f.member.String() + `","kind":"invite","hash":"` + hash + `"}`,
			actor: f.member, status: http.StatusCreated, done: `SELECT EXISTS (SELECT 1 FROM claimius.code WHERE hash = ?)`, args: []any{hash}},
	})
}
