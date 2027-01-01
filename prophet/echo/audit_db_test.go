//go:build dbtest

package echo_test

import (
	"context"
	"errors"
	"testing"

	"github.com/google/uuid"
	psdb "github.com/nimling/samna-auth-middleware/v2/prophet/sdb"
	"github.com/uptrace/bun"
)

func TestWriteAuditStampsTheAppInTheChangeTransaction(t *testing.T) {
	appID, _ := getGrantFixture(t)
	ctx := context.Background()
	rolled, kept := uuid.New(), uuid.New()
	undone := errors.New("the change fails")

	err := psdb.Instance().RunInTx(ctx, nil, func(ctx context.Context, tx bun.Tx) error {
		if err := psdb.Write(ctx, tx, appID, "update", "test", "claimius.organization", rolled, rolled, nil, "rolled back"); err != nil {
			return err
		}
		return undone
	})
	if !errors.Is(err, undone) {
		t.Fatalf("the write must reach the change and fail with it, got %v", err)
	}

	if err := psdb.Instance().RunInTx(ctx, nil, func(ctx context.Context, tx bun.Tx) error {
		return psdb.Write(ctx, tx, appID, "update", "test", "claimius.organization", kept, kept, nil, "committed")
	}); err != nil {
		t.Fatalf("write audit: %v", err)
	}

	var rows []uuid.UUID
	if err := psdb.Instance().NewRaw(`SELECT app_id FROM claimius.audit WHERE object_id IN (?, ?)`, rolled, kept).
		Scan(ctx, &rows); err != nil {
		t.Fatalf("read audit: %v", err)
	}
	if len(rows) != 1 || rows[0] != appID {
		t.Fatalf("only the committed change leaves its row, stamped with the app, got %v", rows)
	}
}

func TestNoFunctionIsExecutableThroughPublicAndTheReaderWritesNothing(t *testing.T) {
	getGrantFixture(t)
	ctx := context.Background()
	var open, writers int
	if err := psdb.Instance().NewRaw(`SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
		WHERE n.nspname = 'claimius' AND has_function_privilege('public', p.oid, 'EXECUTE')`).Scan(ctx, &open); err != nil {
		t.Fatalf("public probe: %v", err)
	}
	if open != 0 {
		t.Fatalf("%d claimius functions are executable through PUBLIC", open)
	}
	if err := psdb.Instance().NewRaw(`SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
		WHERE n.nspname = 'claimius'
		  AND p.proname IN ('insert_claim', 'insert_user_claim', 'insert_claim_object', 'apply_peer_event', 'upsert_search_source', 'prune')
		  AND has_function_privilege('claimius_reader', p.oid, 'EXECUTE')`).Scan(ctx, &writers); err != nil {
		t.Fatalf("reader probe: %v", err)
	}
	if writers != 0 {
		t.Fatalf("claimius_reader executes %d write functions", writers)
	}
}
