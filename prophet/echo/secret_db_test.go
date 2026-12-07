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

func TestPostSecretBindsTheSecretOfTheAppToItsCreatorsClaim(t *testing.T) {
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
