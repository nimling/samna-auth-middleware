//go:build dbtest

package echo_test

import (
	"context"
	"sync"
	"testing"

	"github.com/google/uuid"
	"github.com/nimling/nimtel"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/log"
	"go.opentelemetry.io/otel/log/embedded"
	"go.opentelemetry.io/otel/log/global"

	"github.com/nimling/samna-auth-middleware/v2/analytics"
	psdb "github.com/nimling/samna-auth-middleware/v2/prophet/sdb"
)

type ownerRecorder struct {
	embedded.LoggerProvider
	mu      sync.Mutex
	records []log.Record
}

func (p *ownerRecorder) Logger(string, ...log.LoggerOption) log.Logger {
	return &ownerLogger{provider: p}
}

type ownerLogger struct {
	embedded.Logger
	provider *ownerRecorder
}

func (l *ownerLogger) Emit(_ context.Context, record log.Record) {
	l.provider.mu.Lock()
	defer l.provider.mu.Unlock()
	l.provider.records = append(l.provider.records, record.Clone())
}

func (l *ownerLogger) Enabled(context.Context, log.EnabledParameters) bool {
	return true
}

func TestAnalyticsRecordsCarryTheCustomerRootOfASignedInUserAndTheAppOwnerOtherwise(t *testing.T) {
	f := getLevelFixture(t)
	other := postPeerApp(t, grantUser)
	recorder := &ownerRecorder{}
	previous := global.GetLoggerProvider()
	global.SetLoggerProvider(recorder)
	t.Cleanup(func() { global.SetLoggerProvider(previous) })

	stamp := func(userID *uuid.UUID) (string, string) {
		recorder.mu.Lock()
		recorder.records = nil
		recorder.mu.Unlock()
		analytics.PostSession(t.Context(), psdb.Instance(), other.Org, "anon-"+uuid.NewString(), "session-"+uuid.NewString(), nil, userID, "gotest")
		recorder.mu.Lock()
		defer recorder.mu.Unlock()
		if len(recorder.records) != 1 {
			t.Fatalf("records = %d, want the one session.start", len(recorder.records))
		}
		var root, owner string
		recorder.records[0].WalkAttributes(func(kv attribute.KeyValue) bool {
			switch string(kv.Key) {
			case nimtel.RootKey:
				root = kv.Value.AsString()
			case nimtel.OwnerKey:
				owner = kv.Value.AsString()
			}
			return true
		})
		return root, owner
	}

	if root, owner := stamp(&f.writer); root != f.app.Org.String() || owner != f.app.Org.String() {
		t.Fatalf("signed in customer user: owner = %s under %s, want the customer root %s", owner, root, f.app.Org)
	}
	if root, owner := stamp(nil); root != other.Org.String() || owner != other.Org.String() {
		t.Fatalf("anonymous visitor: owner = %s under %s, want the app owner %s", owner, root, other.Org)
	}
}
