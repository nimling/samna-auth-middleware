//go:build dbtest

package echo_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/google/uuid"
	pecho "github.com/nimling/samna-auth-middleware/v2/prophet/echo"
	psdb "github.com/nimling/samna-auth-middleware/v2/prophet/sdb"
	"github.com/nimling/samna-auth-middleware/v2/shared"
)

type secretBody struct {
	Key       string    `json:"key"`
	Value     string    `json:"value"`
	OwnerID   uuid.UUID `json:"owner_id"`
	CreatedBy uuid.UUID `json:"created_by"`
}

type secretEnvelope struct {
	Data pecho.SamnaSecret `json:"data"`
}

func postSamSecret(t *testing.T, server *httptest.Server, app peerApp, body secretBody) (int, pecho.SamnaSecret) {
	t.Helper()
	raw, err := json.Marshal(body)
	if err != nil {
		t.Fatalf("marshal secret: %v", err)
	}
	req, _ := http.NewRequest(http.MethodPost, server.URL+"/sam/secret", bytes.NewReader(raw))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("SAuth-App-Slug", app.Slug)
	req.Header.Set("SAuth-App-Secret", app.Secret)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("post /sam/secret: %v", err)
	}
	defer resp.Body.Close()
	var answer secretEnvelope
	if resp.StatusCode == http.StatusCreated {
		if err := json.NewDecoder(resp.Body).Decode(&answer); err != nil {
			t.Fatalf("decode /sam/secret: %v", err)
		}
	}
	return resp.StatusCode, answer.Data
}

type secretActors struct {
	App      peerApp
	Server   *httptest.Server
	Owners   uuid.UUID
	Grant    uuid.UUID
	Creator  uuid.UUID
	Outsider uuid.UUID
}

func postSecretActors(t *testing.T) secretActors {
	t.Helper()
	getGrantFixture(t)
	ctx := context.Background()
	prophet := psdb.Instance()
	app := postPeerApp(t, grantUser)
	server := getSamAppServer(t)

	var owners uuid.UUID
	if err := prophet.NewRaw(`
		SELECT (claimius.insert_claim(p_name => 'Secret owners', p_description => NULL, p_sa_access => 15,
		        p_sa_owner_id => ?, p_sa_root_id => ?, p_sa_created_by => ?) -> 'claim' ->> 'id')::UUID
	`, app.Org, app.Org, grantUser).Scan(ctx, &owners); err != nil {
		t.Fatalf("claim: %v", err)
	}
	if _, err := prophet.ExecContext(ctx, `
		SELECT claimius.insert_claim_object(p_claim_id => ?, p_sa_owner_id => ?, p_sa_root_id => ?,
		       p_sa_created_by => ?, p_object_id => ?, p_object_type => 'claimius.organization', p_inherits => TRUE)
	`, owners, app.Org, app.Org, grantUser, app.Org); err != nil {
		t.Fatalf("bind on the organization: %v", err)
	}
	creator, outsider := uuid.New(), uuid.New()
	var grant uuid.UUID
	if err := prophet.NewRaw(`
		SELECT (claimius.insert_user_claim(p_claim_id => ?, p_user_id => ?, p_sa_owner_id => ?, p_sa_created_by => ?)
		        -> 'user_claim' ->> 'id')::UUID
		FROM claimius.upsert_app_user(p_user_id => ?, p_app_id => ?, p_first_name => 'Secret creator')
	`, owners, creator, app.Org, grantUser, creator, app.ID).Scan(ctx, &grant); err != nil {
		t.Fatalf("grant: %v", err)
	}
	if _, err := prophet.ExecContext(ctx, `SELECT claimius.upsert_app_user(p_user_id => ?, p_app_id => ?, p_first_name => 'Secret outsider')`, outsider, app.ID); err != nil {
		t.Fatalf("outsider: %v", err)
	}
	return secretActors{App: app, Server: server, Owners: owners, Grant: grant, Creator: creator, Outsider: outsider}
}

func TestPostSecretBindsTheSecretOfTheAppToItsCreatorsClaim(t *testing.T) {
	actors := postSecretActors(t)
	ctx := context.Background()
	prophet := psdb.Instance()
	app, server, owners, grant, creator, outsider := actors.App, actors.Server, actors.Owners, actors.Grant, actors.Creator, actors.Outsider

	status, created := postSamSecret(t, server, app, secretBody{Key: "gotest_secret_" + uuid.NewString()[:8], Value: "s3cret", OwnerID: app.Org, CreatedBy: grant})
	if status != http.StatusCreated {
		t.Fatalf("a grant of an actor on an organization linked to the app must store a secret of the app, got %d", status)
	}
	if created.AppID != app.ID || created.OwnerID != app.Org || created.CreatedBy == nil || *created.CreatedBy != grant {
		t.Fatalf("the secret must carry the app, the organization and the grant it was sent with, got %+v", created)
	}
	var stored int
	if err := prophet.NewRaw(`SELECT count(*) FROM claimius.samna_secret WHERE id = ? AND app_id = ? AND sa_owner_id = ? AND sa_created_by = ? AND sa_deleted_at IS NULL`,
		created.ID, app.ID, app.Org, grant).Scan(ctx, &stored); err != nil || stored != 1 {
		t.Fatalf("the prophet must store the secret under the app that sent it, got %d %v", stored, err)
	}
	if err := prophet.NewRaw(`
		SELECT count(*) FROM claimius.claim_object
		WHERE claim_id = ? AND object_id = ? AND object_type = 'claimius.samna_secret' AND sa_access = 7
		  AND sa_created_by = ? AND sa_deleted_at IS NULL
	`, owners, created.ID, grant).Scan(ctx, &stored); err != nil || stored != 1 {
		t.Fatalf("the secret must be bound to the claim of its creator's grant with owner, write and read, got %d %v", stored, err)
	}

	secret := &shared.SamnaSecret{ID: created.ID}
	plain, err := secret.Resolve(ctx, prophet, creator)
	if err != nil || plain != "s3cret" {
		t.Fatalf("the creator must open the secret with the seed of the secret's app, got %q, %v", plain, err)
	}
	if _, err := secret.Resolve(ctx, prophet, outsider); !errors.Is(err, shared.ErrNoAccess) {
		t.Fatalf("a user of the app without a claim reaching the secret must be refused, got %v", err)
	}

	unlinked := uuid.New()
	if _, err := prophet.ExecContext(ctx, `
		INSERT INTO claimius.organization (id, name, type, sa_owner_id, sa_root_id, sa_level, sa_created_by)
		VALUES (?, 'Unlinked root', 'customer', ?, ?, 0, ?)
	`, unlinked, unlinked, unlinked, grantUser); err != nil {
		t.Fatalf("unlinked organization: %v", err)
	}
	if status, _ := postSamSecret(t, server, app, secretBody{Key: "gotest_stray_" + uuid.NewString()[:8], Value: "s3cret", OwnerID: unlinked, CreatedBy: grant}); status != http.StatusBadRequest {
		t.Fatalf("a secret owned by an organization not linked to the app must be refused with 400, got %d", status)
	}
	if _, err := prophet.ExecContext(ctx, `SELECT claimius.insert_secret(?, ?, 'cipher', NULL, ?, ?)`,
		app.ID, "gotest_stray_"+uuid.NewString()[:8], unlinked, grant); err == nil || !strings.Contains(err.Error(), "owner_id invalid") {
		t.Fatalf("a secret owned by an organization not linked to the app must be refused with owner_id invalid, got %v", err)
	}
}

func patchSamSecret(t *testing.T, server *httptest.Server, app peerApp, secretID uuid.UUID, body string) pecho.SamnaSecret {
	t.Helper()
	req, _ := http.NewRequest(http.MethodPatch, server.URL+"/sam/secret/"+secretID.String(), strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("SAuth-App-Slug", app.Slug)
	req.Header.Set("SAuth-App-Secret", app.Secret)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("patch /sam/secret %s: %v", body, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("patch /sam/secret %s must answer 200, got %d", body, resp.StatusCode)
	}
	var answer secretEnvelope
	if err := json.NewDecoder(resp.Body).Decode(&answer); err != nil {
		t.Fatalf("decode /sam/secret %s: %v", body, err)
	}
	var stored pecho.SamnaSecret
	if err := psdb.Instance().NewRaw(`SELECT key, expires_at FROM claimius.samna_secret WHERE id = ? AND sa_deleted_at IS NULL`, secretID).
		Scan(context.Background(), &stored.Key, &stored.ExpiresAt); err != nil {
		t.Fatalf("read secret after %s: %v", body, err)
	}
	if (stored.ExpiresAt == nil) != (answer.Data.ExpiresAt == nil) {
		t.Fatalf("the answer to %s must carry the stored expiry, answered %v, stored %v", body, answer.Data.ExpiresAt, stored.ExpiresAt)
	}
	return stored
}

func TestPutSecretClearsExpiresAtOnlyWhenSentNull(t *testing.T) {
	actors := postSecretActors(t)
	ctx := context.Background()
	status, created := postSamSecret(t, actors.Server, actors.App, secretBody{Key: "gotest_expiry_" + uuid.NewString()[:8], Value: "s3cret", OwnerID: actors.App.Org, CreatedBy: actors.Grant})
	if status != http.StatusCreated {
		t.Fatalf("post secret: %d", status)
	}

	if set := patchSamSecret(t, actors.Server, actors.App, created.ID, `{"expires_at":"2999-01-01T00:00:00Z"}`); set.ExpiresAt == nil || set.ExpiresAt.Year() != 2999 {
		t.Fatalf("an update that sets expires_at must store it, got %v", set.ExpiresAt)
	}
	key := "gotest_expiry_" + uuid.NewString()[:8]
	if kept := patchSamSecret(t, actors.Server, actors.App, created.ID, `{"key":"`+key+`"}`); kept.ExpiresAt == nil || kept.ExpiresAt.Year() != 2999 || kept.Key != key {
		t.Fatalf("an update that does not name expires_at must leave it, got %+v", kept)
	}
	cleared := patchSamSecret(t, actors.Server, actors.App, created.ID, `{"expires_at":null}`)
	if cleared.ExpiresAt != nil {
		t.Fatalf("an update that names expires_at as null must clear it, got %v", cleared.ExpiresAt)
	}
	if cleared.Key != key {
		t.Fatalf("clearing expires_at must leave the key, got %q", cleared.Key)
	}
	secret := &shared.SamnaSecret{ID: created.ID}
	if plain, err := secret.Resolve(ctx, psdb.Instance(), actors.Creator); err != nil || plain != "s3cret" {
		t.Fatalf("an update that sends no value must leave the stored value, got %q, %v", plain, err)
	}
}

func TestResolveRefusesAStoredExpiryOnTheProphet(t *testing.T) {
	actors := postSecretActors(t)
	ctx := context.Background()
	prophet := psdb.Instance()
	status, created := postSamSecret(t, actors.Server, actors.App, secretBody{Key: "gotest_expiry_" + uuid.NewString()[:8], Value: "s3cret", OwnerID: actors.App.Org, CreatedBy: actors.Grant})
	if status != http.StatusCreated {
		t.Fatalf("post secret: %d", status)
	}
	held := &shared.SamnaSecret{ID: created.ID}

	patchSamSecret(t, actors.Server, actors.App, created.ID, `{"expires_at":"2999-01-01T00:00:00Z"}`)
	if plain, err := held.Resolve(ctx, prophet, actors.Creator); err != nil || plain != "s3cret" {
		t.Fatalf("a secret whose stored expiry is ahead must open, got %q, %v", plain, err)
	}
	patchSamSecret(t, actors.Server, actors.App, created.ID, `{"expires_at":"2000-01-01T00:00:00Z"}`)
	if plain, err := held.Resolve(ctx, prophet, actors.Creator); !errors.Is(err, shared.ErrSecretExpired) {
		t.Fatalf("a secret whose stored expiry has passed must be refused whatever the copy in hand carries, got %q, %v", plain, err)
	}
}
