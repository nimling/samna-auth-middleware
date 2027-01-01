package echo_test

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/labstack/echo/v5"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/log"
	"go.opentelemetry.io/otel/log/embedded"
	"go.opentelemetry.io/otel/log/global"

	saecho "github.com/nimling/samna-auth-middleware/v2/disciple/echo"
)

type recordedLog struct {
	scope  string
	record log.Record
}

type logRecorder struct {
	embedded.LoggerProvider
	mu      sync.Mutex
	records []recordedLog
}

func (p *logRecorder) Logger(name string, _ ...log.LoggerOption) log.Logger {
	return &recordingLogger{provider: p, scope: name}
}

type recordingLogger struct {
	embedded.Logger
	provider *logRecorder
	scope    string
}

func (l *recordingLogger) Emit(_ context.Context, record log.Record) {
	l.provider.mu.Lock()
	defer l.provider.mu.Unlock()
	l.provider.records = append(l.provider.records, recordedLog{scope: l.scope, record: record.Clone()})
}

func (l *recordingLogger) Enabled(context.Context, log.EnabledParameters) bool {
	return true
}

func consentStub(t *testing.T, analytics bool) {
	t.Helper()
	granted := "false"
	if analytics {
		granted = "true"
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		if _, err := w.Write([]byte(`{"data":{"anonymous_id":"anon","decided":true,"categories":{"necessary":true,"analytics":` + granted + `}},"count":1}`)); err != nil {
			t.Errorf("write stub body: %v", err)
		}
	}))
	t.Cleanup(srv.Close)
	t.Setenv("SAUTH_ENDPOINT", srv.URL)
	t.Setenv("SAUTH_APP_SLUG", "testapp")
	t.Setenv("SAUTH_APP_SECRET", "secret")
}

func postBatch(t *testing.T) *logRecorder {
	t.Helper()
	recorder := &logRecorder{}
	previous := global.GetLoggerProvider()
	global.SetLoggerProvider(recorder)
	t.Cleanup(func() { global.SetLoggerProvider(previous) })

	body := `{"anonymous_id":"anon","session_key":"s-1","context":{"referrer":"https://example.com","anonymous_id":"spoof","session.id":"spoof"},"events":[{"type":"click","path":"/home","payload":{"page_x":10},"occurred_at":1764500000000}]}`
	req := httptest.NewRequest(http.MethodPost, "/api/auth/analytics", strings.NewReader(body))
	req.Header.Set(echo.HeaderContentType, echo.MIMEApplicationJSON)
	rec := httptest.NewRecorder()
	if err := saecho.PostAnalytics(echo.New().NewContext(req, rec)); err != nil {
		t.Fatalf("handler: %v", err)
	}
	if rec.Code != http.StatusNoContent {
		t.Fatalf("status = %d, want 204", rec.Code)
	}
	return recorder
}

const countBody = `{"context":{"referrer":"https://search.example/q?term=private"},"events":[{"type":"view","path":"/users/4b9c1f0e-6a43-4a0f-9a55-1f2b3c4d5e6f/abcdefghijklmnopqrstuvwxyz0123456789/edit?token=secret&utm_source=mail&utm_medium=email&utm_campaign=june&q=name#part","payload":{"title":"Private"},"occurred_at":1764500000000},{"type":"click","path":"/home"}]}`

func postCountBatch(t *testing.T, body string, header http.Header) (*logRecorder, *httptest.ResponseRecorder) {
	t.Helper()
	recorder := &logRecorder{}
	previous := global.GetLoggerProvider()
	global.SetLoggerProvider(recorder)
	t.Cleanup(func() { global.SetLoggerProvider(previous) })

	req := httptest.NewRequest(http.MethodPost, "/api/auth/analytics", strings.NewReader(body))
	req.Header = header.Clone()
	req.Header.Set(echo.HeaderContentType, echo.MIMEApplicationJSON)
	req.Header.Set("User-Agent", "count-agent")
	req.AddCookie(&http.Cookie{Name: "sauth_anonymous_id", Value: "from-cookie"})
	rec := httptest.NewRecorder()
	if err := saecho.PostAnalytics(echo.New().NewContext(req, rec)); err != nil {
		t.Fatalf("handler: %v", err)
	}
	if rec.Code != http.StatusNoContent {
		t.Fatalf("status = %d, want 204", rec.Code)
	}
	return recorder, rec
}

func TestPostAnalyticsCountsAPageViewWithoutConsent(t *testing.T) {
	consentStub(t, false)
	recorder, response := postCountBatch(t, countBody, http.Header{})
	if len(recorder.records) != 1 {
		t.Fatalf("records = %d, want one count", len(recorder.records))
	}
	count := recorder.records[0]
	if count.scope != "@nimling/samna-auth-middleware/analytics" {
		t.Fatalf("scope = %q", count.scope)
	}
	want := map[string]string{
		"event.name": "count",
		"url.path":   "/users/:id/:id/edit",
		"url.query":  "utm_campaign=june&utm_medium=email&utm_source=mail",
		"referrer":   "search.example",
	}
	for key, value := range want {
		if got := attributeOf(count.record, key); got != value {
			t.Fatalf("%s = %q, want %q", key, got, value)
		}
	}
	allowed := map[string]bool{"user.hash": true, "samna.root_id": true, "samna.owner_id": true}
	count.record.WalkAttributes(func(kv attribute.KeyValue) bool {
		if _, ok := want[string(kv.Key)]; !ok && !allowed[string(kv.Key)] {
			t.Errorf("attribute %s is not allowed on a count", kv.Key)
		}
		return true
	})
	if count.record.Body().Emit() != "" {
		t.Fatalf("body = %v, want none", count.record.Body())
	}
	if cookies := response.Header().Values("Set-Cookie"); len(cookies) != 0 {
		t.Fatalf("Set-Cookie = %v, want none", cookies)
	}
}

func TestPostAnalyticsCountsNothingForAnOptedOutVisitor(t *testing.T) {
	consentStub(t, false)
	for _, name := range []string{"DNT", "Sec-GPC"} {
		header := http.Header{}
		header.Set(name, "1")
		recorder, _ := postCountBatch(t, countBody, header)
		if len(recorder.records) != 0 {
			t.Fatalf("%s: records = %d, want none", name, len(recorder.records))
		}
	}
}

func TestPostAnalyticsCountsNothingWithConsent(t *testing.T) {
	consentStub(t, true)
	body := `{"anonymous_id":"anon","session_key":"s-1","events":[{"type":"view","path":"/home"}]}`
	recorder, _ := postCountBatch(t, body, http.Header{})
	names := []string{}
	for _, r := range recorder.records {
		names = append(names, attributeOf(r.record, "event.name"))
	}
	if strings.Join(names, ",") != "session.start,view" {
		t.Fatalf("events = %v, want session.start and view", names)
	}
}

func attributeOf(record log.Record, key string) string {
	var out string
	record.WalkAttributes(func(kv attribute.KeyValue) bool {
		if string(kv.Key) == key {
			out = kv.Value.Emit()
			return false
		}
		return true
	})
	return out
}

func TestPostAnalyticsDropsTheBatchWithoutConsent(t *testing.T) {
	consentStub(t, false)
	recorder := postBatch(t)
	if len(recorder.records) != 0 {
		t.Fatalf("records = %d, want none without consent", len(recorder.records))
	}
}

func TestPostAnalyticsDropsTheBatchOfAnAppWithoutAnalytics(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusForbidden)
		if _, err := w.Write([]byte(`{"data":[],"error":{"message":"Forbidden"},"count":0}`)); err != nil {
			t.Errorf("write stub body: %v", err)
		}
	}))
	t.Cleanup(srv.Close)
	t.Setenv("SAUTH_ENDPOINT", srv.URL)
	t.Setenv("SAUTH_APP_SLUG", "testapp")
	t.Setenv("SAUTH_APP_SECRET", "secret")
	recorder := postBatch(t)
	if len(recorder.records) != 0 {
		t.Fatalf("records = %d, want none while the app has no analytics", len(recorder.records))
	}
}

func TestPostAnalyticsEmitsTheBatchAsLogRecords(t *testing.T) {
	consentStub(t, true)
	recorder := postBatch(t)
	if len(recorder.records) != 2 {
		t.Fatalf("records = %d, want the session start and one event", len(recorder.records))
	}
	start, click := recorder.records[0], recorder.records[1]
	for _, r := range recorder.records {
		if r.scope != "@nimling/samna-auth-middleware/analytics" {
			t.Fatalf("scope = %q", r.scope)
		}
		if got := attributeOf(r.record, "session.id"); got != "s-1" {
			t.Fatalf("session.id = %q", got)
		}
		if got := attributeOf(r.record, "anonymous_id"); got != "anon" {
			t.Fatalf("anonymous_id = %q", got)
		}
	}
	if got := attributeOf(start.record, "event.name"); got != "session.start" {
		t.Fatalf("first event.name = %q", got)
	}
	if got := attributeOf(start.record, "referrer"); got != "https://example.com" {
		t.Fatalf("session.start referrer = %q", got)
	}
	if got := attributeOf(click.record, "event.name"); got != "click" {
		t.Fatalf("second event.name = %q", got)
	}
	if got := attributeOf(click.record, "url.path"); got != "/home" {
		t.Fatalf("url.path = %q", got)
	}
	if got := click.record.Timestamp().UnixMilli(); got != 1764500000000 {
		t.Fatalf("timestamp = %d", got)
	}
}
