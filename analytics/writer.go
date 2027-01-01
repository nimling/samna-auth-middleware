package analytics

import (
	"context"
	"encoding/json"
	"fmt"
	"net/url"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/nimling/nimtel"
	"github.com/uptrace/bun"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/log"
	"go.opentelemetry.io/otel/log/global"
	semconv "go.opentelemetry.io/otel/semconv/v1.45.0"

	"github.com/nimling/samna-auth-middleware/v2/shared"
)

const (
	scopeName    = "@nimling/samna-auth-middleware/analytics"
	eventCapture = "capture"
	eventStart   = "session.start"
	eventCount   = "count"

	segmentRunesMax = 32
	segmentID       = ":id"
)

var countedQueryKeys = []string{"utm_source", "utm_medium", "utm_campaign"}

func PostSession(ctx context.Context, db *shared.DB, appOwnerID uuid.UUID, anonymousID, sessionKey string, context_ json.RawMessage, userID *uuid.UUID, userAgent string) {
	attrs := visitAttributes(ctx, db, appOwnerID, anonymousID, sessionKey, userID, userAgent)
	var fields map[string]any
	if len(context_) > 0 && json.Unmarshal(context_, &fields) == nil {
		held := make(map[attribute.Key]bool, len(attrs))
		for _, attr := range attrs {
			held[attr.Key] = true
		}
		for k, v := range fields {
			if !held[attribute.Key(k)] {
				attrs = append(attrs, attribute.KeyValue{Key: attribute.Key(k), Value: value(v)})
			}
		}
	}
	emit(ctx, eventStart, time.Now(), attrs, attribute.Value{})
}

func Count(ctx context.Context, db *shared.DB, appOwnerID uuid.UUID, path, referrer, userHash string) {
	page, err := url.Parse(path)
	if err != nil || page.Path == "" {
		return
	}
	attrs := []attribute.KeyValue{attribute.String("url.path", countedPath(page.Path))}
	if query := countedQuery(page.Query()); query != "" {
		attrs = append(attrs, attribute.String("url.query", query))
	}
	if source, err := url.Parse(referrer); err == nil && source.Hostname() != "" {
		attrs = append(attrs, attribute.String("referrer", source.Hostname()))
	}
	if userHash != "" {
		attrs = append(attrs, semconv.UserHashKey.String(userHash))
	}
	if root, owner := getOrganization(ctx, db, appOwnerID, nil); owner != uuid.Nil {
		attrs = append(attrs, attribute.String(nimtel.RootKey, root.String()), attribute.String(nimtel.OwnerKey, owner.String()))
	}
	emit(context.Background(), eventCount, time.Now(), attrs, attribute.Value{})
}

func countedPath(path string) string {
	segments := strings.Split(path, "/")
	for i, segment := range segments {
		if uuid.Validate(segment) == nil || utf8.RuneCountInString(segment) > segmentRunesMax {
			segments[i] = segmentID
		}
	}
	return strings.Join(segments, "/")
}

func countedQuery(query url.Values) string {
	kept := url.Values{}
	for _, key := range countedQueryKeys {
		if value := query.Get(key); value != "" {
			kept.Set(key, value)
		}
	}
	return kept.Encode()
}

func Post(ctx context.Context, db *shared.DB, appOwnerID uuid.UUID, anonymousID, sessionKey string, userID *uuid.UUID, userAgent string, events []shared.AnalyticsEventInput) {
	visit := visitAttributes(ctx, db, appOwnerID, anonymousID, sessionKey, userID, userAgent)
	for _, e := range events {
		if e.Type == "" {
			continue
		}
		attrs := append(append([]attribute.KeyValue{}, visit...), attribute.String("url.path", e.Path))
		at := time.Now()
		if e.OccurredAt > 0 {
			at = time.UnixMilli(e.OccurredAt)
		}
		var body attribute.Value
		if e.Type == eventCapture {
			attrs = append(attrs, attribute.String("content_type", "application/json"))
			body = attribute.ByteSliceValue(e.Payload)
		} else if len(e.Payload) > 0 {
			var payload any
			if json.Unmarshal(e.Payload, &payload) == nil {
				body = value(payload)
			}
		}
		emit(ctx, e.Type, at, attrs, body)
	}
}

func visitAttributes(ctx context.Context, db *shared.DB, appOwnerID uuid.UUID, anonymousID, sessionKey string, userID *uuid.UUID, userAgent string) []attribute.KeyValue {
	attrs := []attribute.KeyValue{attribute.String("anonymous_id", anonymousID)}
	if root, owner := getOrganization(ctx, db, appOwnerID, userID); owner != uuid.Nil {
		attrs = append(attrs, attribute.String(nimtel.RootKey, root.String()), attribute.String(nimtel.OwnerKey, owner.String()))
	}
	if sessionKey != "" {
		attrs = append(attrs, attribute.String("session.id", sessionKey))
	}
	if userID != nil && *userID != uuid.Nil {
		attrs = append(attrs, attribute.String("user.id", userID.String()))
	}
	if userAgent != "" {
		attrs = append(attrs, attribute.String("user_agent.original", userAgent))
	}
	return attrs
}

func getOrganization(ctx context.Context, db *shared.DB, appOwnerID uuid.UUID, userID *uuid.UUID) (uuid.UUID, uuid.UUID) {
	if db == nil {
		return uuid.Nil, uuid.Nil
	}
	ids := []uuid.UUID{}
	if appOwnerID != uuid.Nil {
		ids = append(ids, appOwnerID)
	}
	rootIDs := map[uuid.UUID]bool{}
	if userID != nil && *userID != uuid.Nil {
		orgs, err := db.GetOrganizations(ctx, *userID, shared.ACCESS_READ, nil, 0)
		if err != nil {
			db.Logger.Error(fmt.Sprintf("analytics owner: organizations of user %s: %v", *userID, err))
			return uuid.Nil, uuid.Nil
		}
		for _, o := range orgs {
			if !rootIDs[o.RootID] {
				rootIDs[o.RootID] = true
				ids = append(ids, o.RootID)
			}
		}
	}
	if len(ids) == 0 {
		return uuid.Nil, uuid.Nil
	}
	found := []shared.Organization{}
	if err := db.NewSelect().Model(&found).ExcludeColumn("sa_deleted_at").Where("organization.id IN (?)", bun.In(ids)).Where("organization.sa_deleted_at IS NULL").Scan(ctx); err != nil {
		db.Logger.Error(fmt.Sprintf("analytics owner: organizations by id: %v", err))
		return uuid.Nil, uuid.Nil
	}
	var roots []shared.Organization
	var appOwner *shared.Organization
	for i := range found {
		if rootIDs[found[i].ID] {
			roots = append(roots, found[i])
		}
		if found[i].ID == appOwnerID {
			appOwner = &found[i]
		}
	}
	return getOwner(roots, appOwner)
}

func getOwner(roots []shared.Organization, appOwner *shared.Organization) (uuid.UUID, uuid.UUID) {
	var customer *shared.Organization
	count := 0
	for i := range roots {
		if roots[i].Type == shared.ORGANIZATION_TYPE_CUSTOMER {
			customer = &roots[i]
			count++
		}
	}
	if count == 1 {
		return customer.ID, customer.ID
	}
	if appOwner != nil {
		return appOwner.RootID, appOwner.ID
	}
	return uuid.Nil, uuid.Nil
}

func emit(ctx context.Context, name string, at time.Time, attrs []attribute.KeyValue, body attribute.Value) {
	var rec log.Record
	rec.SetTimestamp(at)
	rec.SetObservedTimestamp(time.Now())
	rec.SetSeverity(log.SeverityInfo)
	rec.SetEventName(name)
	rec.SetBody(body)
	rec.AddAttributes(append(attrs, attribute.String("event.name", name))...)
	global.GetLoggerProvider().Logger(scopeName).Emit(ctx, rec)
}

func value(v any) attribute.Value {
	switch x := v.(type) {
	case nil:
		return attribute.Value{}
	case string:
		return attribute.StringValue(x)
	case bool:
		return attribute.BoolValue(x)
	case float64:
		if x == float64(int64(x)) {
			return attribute.Int64Value(int64(x))
		}
		return attribute.Float64Value(x)
	case []any:
		items := make([]attribute.Value, 0, len(x))
		for _, item := range x {
			items = append(items, value(item))
		}
		return attribute.SliceValue(items...)
	case map[string]any:
		kvs := make([]attribute.KeyValue, 0, len(x))
		for k, item := range x {
			kvs = append(kvs, attribute.KeyValue{Key: attribute.Key(k), Value: value(item)})
		}
		return attribute.MapValue(kvs...)
	}
	return attribute.Value{}
}

func nullString(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}
