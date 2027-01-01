//go:build dbtest

package echo_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/labstack/echo/v5"
	pecho "github.com/nimling/samna-auth-middleware/v2/prophet/echo"
	psdb "github.com/nimling/samna-auth-middleware/v2/prophet/sdb"
)

func getClientGrantStatus(handler echo.HandlerFunc, method string, appID uuid.UUID, names []string, values []string, body string) (int, string) {
	e := echo.New()
	req := httptest.NewRequest(method, "/", strings.NewReader(body))
	req.Header.Set(echo.HeaderContentType, echo.MIMEApplicationJSON)
	req.Header.Set("SAuth-Forwarded-User", grantUser.String())
	rec := httptest.NewRecorder()
	ctx := e.NewContext(req, rec)
	params := echo.PathValues{}
	for i, name := range names {
		params = append(params, echo.PathValue{Name: name, Value: values[i]})
	}
	ctx.SetPathValues(params)
	ctx.Set("app_id", appID)
	ctx.Set("app_secret", "gotest")
	ctx.Set("request_id", uuid.New())
	_ = handler(ctx)
	return rec.Code, rec.Body.String()
}

func TestClientClaimGrantsTheClientNamedInThePath(t *testing.T) {
	appID, claimID := getGrantFixture(t)
	ctx := context.Background()
	var id, clientID uuid.UUID
	if err := psdb.Instance().NewRaw(`
		INSERT INTO claimius.samna_client (name, app_id, secret_hash, sa_owner_id)
		VALUES ('Grant client', ?, 'hash', ?)
		RETURNING id, client_id
	`, appID, grantRoot).Scan(ctx, &id, &clientID); err != nil {
		t.Fatalf("seed samna_client: %v", err)
	}
	if _, err := psdb.Instance().ExecContext(ctx, `SELECT claimius.upsert_app_user(p_user_id => ?, p_app_id => ?, p_first_name => 'Grant client')`, clientID, appID); err != nil {
		t.Fatalf("seed client user: %v", err)
	}

	var actor uuid.UUID
	if err := psdb.Instance().NewRaw(`SELECT id FROM claimius.user_claim WHERE claim_id = ? AND user_id = ? AND sa_deleted_at IS NULL`, claimID, grantUser).Scan(ctx, &actor); err != nil {
		t.Fatalf("read actor grant: %v", err)
	}
	body := `{"claim_id":"` + claimID.String() + `","owner_id":"` + grantRoot.String() + `","created_by":"` + actor.String() + `","reason":"client grant"}`
	if code, out := getClientGrantStatus(pecho.PostClientClaim, http.MethodPost, appID, []string{"id"}, []string{id.String()}, body); code != http.StatusCreated || !strings.Contains(out, clientID.String()) {
		t.Fatalf("client grant: want 201 holding client_id %s as the user, got %d %s", clientID, code, out)
	}
	if code, out := getClientGrantStatus(pecho.DeleteClientClaim, http.MethodDelete, appID, []string{"id", "claim_id"}, []string{id.String(), claimID.String()}, ""); code != http.StatusOK {
		t.Fatalf("client grant delete by claim id: want 200, got %d %s", code, out)
	}
}

type clientEnvelope struct {
	Data pecho.SamnaClient `json:"data"`
}

func postExpiryClient(t *testing.T) (*httptest.Server, peerApp, pecho.SamnaClient) {
	t.Helper()
	getGrantFixture(t)
	app := postPeerApp(t, grantUser)
	server := getSamAppServer(t)
	var client pecho.SamnaClient
	if err := psdb.Instance().NewRaw(`
		INSERT INTO claimius.samna_client (name, description, app_id, secret_hash, sa_owner_id)
		VALUES ('Expiry client', 'Kept', ?, 'hash', ?)
		RETURNING id, client_id
	`, app.ID, app.Org).Scan(context.Background(), &client.ID, &client.ClientID); err != nil {
		t.Fatalf("seed samna_client: %v", err)
	}
	return server, app, client
}

func patchSamClient(t *testing.T, server *httptest.Server, app peerApp, id uuid.UUID, body string) pecho.SamnaClient {
	t.Helper()
	req, _ := http.NewRequest(http.MethodPatch, server.URL+"/sam/samna_client/"+id.String(), strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("SAuth-App-Slug", app.Slug)
	req.Header.Set("SAuth-App-Secret", app.Secret)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("patch /sam/samna_client %s: %v", body, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("patch /sam/samna_client %s must answer 200, got %d", body, resp.StatusCode)
	}
	var answer clientEnvelope
	if err := json.NewDecoder(resp.Body).Decode(&answer); err != nil {
		t.Fatalf("decode /sam/samna_client %s: %v", body, err)
	}
	var stored pecho.SamnaClient
	if err := psdb.Instance().NewRaw(`SELECT name, description, status, secret_hash, expires_at FROM claimius.samna_client WHERE id = ? AND sa_deleted_at IS NULL`, id).
		Scan(context.Background(), &stored.Name, &stored.Description, &stored.Status, &stored.SecretHash, &stored.ExpiresAt); err != nil {
		t.Fatalf("read client after %s: %v", body, err)
	}
	if (stored.ExpiresAt == nil) != (answer.Data.ExpiresAt == nil) || (stored.Description == nil) != (answer.Data.Description == nil) || stored.Name != answer.Data.Name {
		t.Fatalf("the answer to %s must carry the stored row, answered %+v, stored %+v", body, answer.Data, stored)
	}
	return stored
}

func TestPutClientClearsExpiresAtOnlyWhenSentNull(t *testing.T) {
	server, app, client := postExpiryClient(t)

	if set := patchSamClient(t, server, app, client.ID, `{"expires_at":"2999-01-01T00:00:00Z"}`); set.ExpiresAt == nil || set.ExpiresAt.Year() != 2999 {
		t.Fatalf("an update that sets expires_at must store it, got %v", set.ExpiresAt)
	}
	kept := patchSamClient(t, server, app, client.ID, `{"name":"Renamed"}`)
	if kept.ExpiresAt == nil || kept.ExpiresAt.Year() != 2999 || kept.Name != "Renamed" {
		t.Fatalf("an update that does not name expires_at must leave it, got %+v", kept)
	}
	cleared := patchSamClient(t, server, app, client.ID, `{"expires_at":null}`)
	if cleared.ExpiresAt != nil {
		t.Fatalf("an update that names expires_at as null must clear it, got %v", cleared.ExpiresAt)
	}
	if cleared.Name != "Renamed" || cleared.Description == nil || *cleared.Description != "Kept" || cleared.Status != "active" || cleared.SecretHash != "hash" {
		t.Fatalf("clearing expires_at must leave every other column, got %+v", cleared)
	}
}

func TestPutClientClearsDescriptionOnlyWhenSentNull(t *testing.T) {
	server, app, client := postExpiryClient(t)

	if kept := patchSamClient(t, server, app, client.ID, `{"expires_at":"2999-01-01T00:00:00Z"}`); kept.Description == nil || *kept.Description != "Kept" {
		t.Fatalf("an update that does not name description must leave it, got %v", kept.Description)
	}
	cleared := patchSamClient(t, server, app, client.ID, `{"description":null}`)
	if cleared.Description != nil {
		t.Fatalf("an update that names description as null must clear it, got %q", *cleared.Description)
	}
	if cleared.ExpiresAt == nil || cleared.ExpiresAt.Year() != 2999 {
		t.Fatalf("clearing description must leave expires_at, got %v", cleared.ExpiresAt)
	}
	if set := patchSamClient(t, server, app, client.ID, `{"description":"Set again"}`); set.Description == nil || *set.Description != "Set again" {
		t.Fatalf("an update that sets description must store it, got %v", set.Description)
	}
}

func TestGetClientAcceptsAClientWhoseExpiryWasCleared(t *testing.T) {
	server, app, client := postExpiryClient(t)
	ctx := context.Background()

	if _, err := psdb.Instance().GetClient(ctx, client.ClientID); err != nil {
		t.Fatalf("a client created with no expiry must be read as valid, got %v", err)
	}
	patchSamClient(t, server, app, client.ID, `{"expires_at":"2000-01-01T00:00:00Z"}`)
	if _, err := psdb.Instance().GetClient(ctx, client.ClientID); err == nil {
		t.Fatal("a client whose expiry has passed must be refused")
	}
	patchSamClient(t, server, app, client.ID, `{"expires_at":null}`)
	if valid, err := psdb.Instance().GetClient(ctx, client.ClientID); err != nil || valid.ExpiresAt != nil {
		t.Fatalf("a client whose expiry was cleared must be read as valid with no expiry, got %+v, %v", valid, err)
	}
}
