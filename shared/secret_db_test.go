//go:build dbtest

package shared_test

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/labstack/echo/v4"
	"github.com/nimling/samna-auth-middleware/v2/client"
	sdb "github.com/nimling/samna-auth-middleware/v2/shared"
)

type seedEnvelope struct {
	Data  client.AppSeed `json:"data"`
	Count int            `json:"count"`
}

func getSecretSeed(t *testing.T) []byte {
	t.Helper()
	seed := make([]byte, 32)
	if _, err := rand.Read(seed); err != nil {
		t.Fatalf("seed: %v", err)
	}
	return seed
}

func getSealedValue(t *testing.T, plain string, seed []byte) string {
	t.Helper()
	block, err := aes.NewCipher(seed)
	if err != nil {
		t.Fatalf("cipher: %v", err)
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		t.Fatalf("gcm: %v", err)
	}
	nonce := make([]byte, gcm.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		t.Fatalf("nonce: %v", err)
	}
	return hex.EncodeToString(gcm.Seal(nonce, nonce, []byte(plain), nil))
}

func postKeptSecret(t *testing.T, db *sdb.DB, value string) uuid.UUID {
	t.Helper()
	ctx := context.Background()
	var creator uuid.UUID
	if err := db.NewRaw(`
		SELECT uc.id FROM claimius.user_claim uc JOIN claimius.claim c ON c.id = uc.claim_id
		WHERE c.name = 'Kept owner' AND uc.user_id = ? AND uc.sa_deleted_at IS NULL
	`, userC).Scan(ctx, &creator); err != nil {
		t.Fatalf("creator grant: %v", err)
	}
	var id uuid.UUID
	if err := db.NewRaw(`SELECT (claimius.insert_secret(?, ?, NULL, ?, ?) -> 'samna_secret' ->> 'id')::uuid`,
		"gotest_secret_"+uuid.NewString()[:8], value, orgKept, creator).Scan(ctx, &id); err != nil {
		t.Fatalf("insert secret: %v", err)
	}
	return id
}

func postSecretReader(t *testing.T, db *sdb.DB, secretID, userID uuid.UUID) {
	t.Helper()
	ctx := context.Background()
	var claimID uuid.UUID
	if err := db.NewRaw(`
		SELECT (claimius.insert_claim(p_name => ?, p_description => NULL, p_sa_access => 4,
		        p_sa_owner_id => ?, p_sa_root_id => ?, p_sa_created_by => ?) -> 'claim' ->> 'id')::UUID
	`, "Secret reader "+secretID.String()[:8], orgKept, orgKept, userC).Scan(ctx, &claimID); err != nil {
		t.Fatalf("reader claim: %v", err)
	}
	if _, err := db.ExecContext(ctx, `
		SELECT claimius.insert_claim_object(p_claim_id => ?, p_sa_owner_id => ?, p_sa_root_id => ?, p_sa_created_by => ?,
		       p_object_id => ?, p_object_type => 'claimius.samna_secret', p_inherits => TRUE)
	`, claimID, orgKept, orgKept, userC, secretID); err != nil {
		t.Fatalf("bind reader claim: %v", err)
	}
	if _, err := db.ExecContext(ctx, `
		SELECT claimius.insert_user_claim(p_claim_id => ?, p_user_id => ?, p_sa_owner_id => ?, p_sa_created_by => ?)
	`, claimID, userID, orgKept, userC); err != nil {
		t.Fatalf("grant reader claim: %v", err)
	}
}

func getSecretValue(t *testing.T, db *sdb.DB, userID, secretID uuid.UUID) sql.NullString {
	t.Helper()
	var value sql.NullString
	if err := db.NewRaw(`SELECT claimius.get_secret_value(?, ?)`, userID, secretID).Scan(context.Background(), &value); err != nil {
		t.Fatalf("get_secret_value: %v", err)
	}
	return value
}

func TestGetSecretValueAnswersOnlyAReader(t *testing.T) {
	db := database(t)
	secretID := postKeptSecret(t, db, "cipher")
	postSecretReader(t, db, secretID, userB)

	if v := getSecretValue(t, db, userC, secretID); !v.Valid || v.String != "cipher" {
		t.Fatalf("the creator must read the stored ciphertext through its bound claim, got %+v", v)
	}
	if v := getSecretValue(t, db, userB, secretID); !v.Valid || v.String != "cipher" {
		t.Fatalf("a holder of a claim bound to the secret must read it, got %+v", v)
	}
	if v := getSecretValue(t, db, userA, secretID); v.Valid {
		t.Fatalf("a user without a claim reaching the secret must read nothing, got %q", v.String)
	}
}

func getProphetSeed(t *testing.T, seeds ...[]byte) *atomic.Int32 {
	t.Helper()
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/sam/app" || r.Header.Get("SAuth-App-Slug") != "gotest_resolve" || r.Header.Get("SAuth-App-Secret") != "gotest-resolve-secret" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		n := int(calls.Add(1)) - 1
		seed := seeds[min(n, len(seeds)-1)]
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(seedEnvelope{Data: client.AppSeed{PrivateSeed: hex.EncodeToString(seed)}, Count: 1})
	}))
	t.Cleanup(server.Close)
	t.Setenv("SAUTH_ENDPOINT", server.URL)
	t.Setenv("SAUTH_APP_SLUG", "gotest_resolve")
	t.Setenv("SAUTH_APP_SECRET", "gotest-resolve-secret")
	t.Setenv("SAUTH_DEBUG_USER_ID", "")
	t.Setenv("SAUTH_DEBUG_CLIENTS", "")
	t.Setenv("SAUTH_DEBUG_PRIVATE_SEED", "")
	client.Bind(server.URL, "")
	client.DeleteAppSeed()
	t.Cleanup(client.DeleteAppSeed)
	return &calls
}

func getDeployedDisciple(t *testing.T) *sdb.DB {
	t.Helper()
	db := database(t)
	db.RouteToProphet = true
	return db
}

func TestResolveOpensASecretOnADeployedDisciple(t *testing.T) {
	seed := getSecretSeed(t)
	calls := getProphetSeed(t, seed)
	db := getDeployedDisciple(t)
	ctx := context.Background()
	secretID := postKeptSecret(t, db, getSealedValue(t, "s3cret", seed))
	stored, err := db.GetSecret(ctx, secretID)
	if err != nil {
		t.Fatalf("read secret: %v", err)
	}

	plain, err := stored.Resolve(ctx, db, userC)
	if err != nil || plain != "s3cret" {
		t.Fatalf("the creator must open the secret with the seed the prophet delivered, got %q, %v", plain, err)
	}
	if _, err := stored.Resolve(ctx, db, userA); !errors.Is(err, sdb.ErrNoAccess) {
		t.Fatalf("a user without read must be refused before any seed is used, got %v", err)
	}
	if _, err := stored.Resolve(ctx, db, userC); err != nil {
		t.Fatalf("a second resolve: %v", err)
	}
	if calls.Load() != 1 {
		t.Fatalf("the seed must be fetched once and held in process, fetched %d times", calls.Load())
	}
}

func TestResolveFetchesTheSeedAgainWhenItChanged(t *testing.T) {
	stale := getSecretSeed(t)
	seed := getSecretSeed(t)
	calls := getProphetSeed(t, stale, seed)
	db := getDeployedDisciple(t)
	ctx := context.Background()
	if _, err := client.GetAppSeed(ctx); err != nil {
		t.Fatalf("first seed: %v", err)
	}
	secretID := postKeptSecret(t, db, getSealedValue(t, "rotated", seed))
	stored, err := db.GetSecret(ctx, secretID)
	if err != nil {
		t.Fatalf("read secret: %v", err)
	}
	plain, err := stored.Resolve(ctx, db, userC)
	if err != nil || plain != "rotated" {
		t.Fatalf("a value the held seed cannot open must be opened with a fresh seed, got %q, %v", plain, err)
	}
	if calls.Load() != 2 {
		t.Fatalf("expected one refetch, got %d fetches", calls.Load())
	}
}

func TestUpdateSecretWritesTheValueOnlyWhenSent(t *testing.T) {
	t.Setenv("SAUTH_DEBUG_PRIVATE_SEED", "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef")
	t.Setenv("SAUTH_APP_SLUG", "debug-disciple")
	t.Setenv("SAUTH_DEBUG_USER_ID", userA.String())
	db := database(t)
	ctx := context.Background()
	ac, err := db.MutationAccess(ctx, userA, orgRoot, sdb.OBJECT_TYPE_ORGANIZATION, sdb.ACCESS_WRITE)
	if err != nil {
		t.Fatalf("access: %v", err)
	}
	secret := sdb.SamnaSecret{Key: "gotest_sent_" + uuid.NewString(), Value: "plain", OwnerID: orgRoot}
	if err := db.NewInsert().Model(&secret).Access(ac).Scan(ctx, &secret); err != nil {
		t.Fatalf("insert secret: %v", err)
	}
	update := func(method, body string) *sdb.SamnaSecret {
		t.Helper()
		req := httptest.NewRequest(method, "/secret/"+secret.ID.String(), strings.NewReader(body))
		req.Header.Set(echo.HeaderContentType, echo.MIMEApplicationJSON)
		bound := &sdb.SamnaSecret{}
		if err := bound.Bind(echo.New().NewContext(req, httptest.NewRecorder())); err != nil {
			t.Fatalf("bind %s: %v", body, err)
		}
		bound.ID = secret.ID
		if err := db.NewUpdate().Model(bound).Access(ac).OmitZero().Returning("*").Scan(ctx, bound); err != nil {
			t.Fatalf("update %s: %v", body, err)
		}
		return bound
	}
	resolve := func(stored *sdb.SamnaSecret) string {
		t.Helper()
		plain, err := stored.Resolve(ctx, db, userA)
		if err != nil {
			t.Fatalf("resolve: %v", err)
		}
		return plain
	}

	key := "gotest_renamed_" + uuid.NewString()
	renamed := update(http.MethodPatch, `{"key":"`+key+`"}`)
	if renamed.Key != key {
		t.Fatalf("an update of the key must store it, got %q", renamed.Key)
	}
	if plain := resolve(renamed); plain != "plain" {
		t.Fatalf("an update of only the key must leave the value, got %q", plain)
	}

	expiring := update(http.MethodPatch, `{"expires_at":"2999-01-01T00:00:00Z"}`)
	if expiring.ExpiresAt == nil || expiring.ExpiresAt.Year() != 2999 || expiring.Key != key {
		t.Fatalf("an update of only expires_at must store it and keep the key, got %+v", expiring)
	}
	if plain := resolve(expiring); plain != "plain" {
		t.Fatalf("an update of only expires_at must leave the value, got %q", plain)
	}

	if plain := resolve(update(http.MethodPatch, `{"value":"patched"}`)); plain != "patched" {
		t.Fatalf("a patch that sends a value must store it, got %q", plain)
	}
	if plain := resolve(update(http.MethodPut, `{"key":"`+key+`","value":"replaced"}`)); plain != "replaced" {
		t.Fatalf("a put that sends a value must store it, got %q", plain)
	}

	unbound := sdb.SamnaSecret{ID: secret.ID, ExpiresAt: expiring.ExpiresAt}
	if err := db.NewUpdate().Model(&unbound).Access(ac).Scan(ctx, &unbound); err != nil {
		t.Fatalf("update without a value: %v", err)
	}
	if plain := resolve(&unbound); plain != "replaced" {
		t.Fatalf("a model that carries no value must leave the stored one, got %q", plain)
	}
	unbound = sdb.SamnaSecret{ID: secret.ID, Value: "set"}
	if err := db.NewUpdate().Model(&unbound).Access(ac).Scan(ctx, &unbound); err != nil {
		t.Fatalf("update with a value: %v", err)
	}
	if plain := resolve(&unbound); plain != "set" {
		t.Fatalf("a model that carries a value must store it, got %q", plain)
	}
}

func postDebugSecret(t *testing.T) (*sdb.DB, *sdb.AccessClaim, sdb.SamnaSecret) {
	t.Helper()
	t.Setenv("SAUTH_DEBUG_PRIVATE_SEED", "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef")
	t.Setenv("SAUTH_APP_SLUG", "debug-disciple")
	t.Setenv("SAUTH_DEBUG_USER_ID", userA.String())
	db := database(t)
	ctx := context.Background()
	ac, err := db.MutationAccess(ctx, userA, orgRoot, sdb.OBJECT_TYPE_ORGANIZATION, sdb.ACCESS_WRITE)
	if err != nil {
		t.Fatalf("access: %v", err)
	}
	secret := sdb.SamnaSecret{Key: "gotest_expiry_" + uuid.NewString(), Value: "plain", OwnerID: orgRoot}
	if err := db.NewInsert().Model(&secret).Access(ac).Scan(ctx, &secret); err != nil {
		t.Fatalf("insert secret: %v", err)
	}
	return db, ac, secret
}

func TestUpdateSecretClearsExpiresAtOnlyWhenSentNull(t *testing.T) {
	db, ac, secret := postDebugSecret(t)
	ctx := context.Background()
	update := func(body string) *sdb.SamnaSecret {
		t.Helper()
		req := httptest.NewRequest(http.MethodPatch, "/secret/"+secret.ID.String(), strings.NewReader(body))
		req.Header.Set(echo.HeaderContentType, echo.MIMEApplicationJSON)
		bound := &sdb.SamnaSecret{}
		if err := bound.Bind(echo.New().NewContext(req, httptest.NewRecorder())); err != nil {
			t.Fatalf("bind %s: %v", body, err)
		}
		bound.ID = secret.ID
		if err := db.NewUpdate().Model(bound).Access(ac).OmitZero().Returning("*").Scan(ctx, bound); err != nil {
			t.Fatalf("update %s: %v", body, err)
		}
		stored, err := db.GetSecret(ctx, secret.ID)
		if err != nil {
			t.Fatalf("read secret after %s: %v", body, err)
		}
		if (stored.ExpiresAt == nil) != (bound.ExpiresAt == nil) {
			t.Fatalf("the update of %s must answer the stored expiry, answered %v, stored %v", body, bound.ExpiresAt, stored.ExpiresAt)
		}
		return stored
	}

	if set := update(`{"expires_at":"2999-01-01T00:00:00Z"}`); set.ExpiresAt == nil || set.ExpiresAt.Year() != 2999 {
		t.Fatalf("an update that sets expires_at must store it, got %v", set.ExpiresAt)
	}
	key := "gotest_expiry_" + uuid.NewString()
	if kept := update(`{"key":"` + key + `"}`); kept.ExpiresAt == nil || kept.ExpiresAt.Year() != 2999 || kept.Key != key {
		t.Fatalf("an update that does not name expires_at must leave it, got %+v", kept)
	}
	cleared := update(`{"expires_at":null}`)
	if cleared.ExpiresAt != nil {
		t.Fatalf("an update that names expires_at as null must clear it, got %v", cleared.ExpiresAt)
	}
	if cleared.Key != key || cleared.CreatedBy == nil || cleared.OwnerID != orgRoot {
		t.Fatalf("clearing expires_at must leave every other column, got %+v", cleared)
	}
	if plain, err := cleared.Resolve(ctx, db, userA); err != nil || plain != "plain" {
		t.Fatalf("clearing expires_at must leave the value, got %q, %v", plain, err)
	}
}

func TestResolveRefusesAStoredExpiry(t *testing.T) {
	db, ac, secret := postDebugSecret(t)
	ctx := context.Background()
	expire := func(at time.Time) {
		t.Helper()
		unbound := sdb.SamnaSecret{ID: secret.ID, ExpiresAt: &at}
		if err := db.NewUpdate().Model(&unbound).Access(ac).Scan(ctx, &unbound); err != nil {
			t.Fatalf("set expires_at %v: %v", at, err)
		}
	}
	held := &sdb.SamnaSecret{ID: secret.ID}

	expire(time.Now().Add(time.Hour))
	if plain, err := held.Resolve(ctx, db, userA); err != nil || plain != "plain" {
		t.Fatalf("a secret whose stored expiry is ahead must open, got %q, %v", plain, err)
	}
	expire(time.Now().Add(-time.Hour))
	if plain, err := held.Resolve(ctx, db, userA); !errors.Is(err, sdb.ErrSecretExpired) {
		t.Fatalf("a secret whose stored expiry has passed must be refused whatever the copy in hand carries, got %q, %v", plain, err)
	}
	stored, err := db.GetSecret(ctx, secret.ID)
	if err != nil {
		t.Fatalf("read secret: %v", err)
	}
	if _, err := stored.Resolve(ctx, db, userA); !errors.Is(err, sdb.ErrSecretExpired) {
		t.Fatalf("an expired secret read from the store must be refused, got %v", err)
	}
}
