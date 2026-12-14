package sam

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/google/uuid"
	"github.com/labstack/echo/v5"
	"github.com/nimling/samna-auth-middleware/v2/shared"
)

func getRoutedModels() []any {
	claimID := uuid.New()
	return []any{
		&shared.Claim{},
		&shared.ClaimObject{ClaimID: claimID},
		&shared.UserClaim{ClaimID: claimID},
		&shared.SamnaUser{},
		&shared.Organization{},
		&shared.Location{},
		&shared.SamnaSecret{},
		&shared.UserRelation{},
		&shared.ObjectAsset{},
	}
}

func TestEveryRoutedWriteReachesTheProphet(t *testing.T) {
	e := echo.New()
	RegisterEndpoints(e.Group("/sam"))
	registered := make(map[string]bool)
	for _, r := range e.Router().Routes() {
		registered[r.Method+" "+r.Path] = true
	}
	for _, model := range getRoutedModels() {
		insert, err := shared.EndpointFor(model, uuid.Nil)
		if err != nil {
			t.Fatalf("%T: %v", model, err)
		}
		record, err := shared.EndpointFor(model, uuid.New())
		if err != nil {
			t.Fatalf("%T: %v", model, err)
		}
		cases := []struct {
			method string
			path   string
		}{
			{http.MethodPost, insert},
			{http.MethodPatch, record},
			{http.MethodDelete, record},
		}
		for _, c := range cases {
			rec := getRoutePath(e, c.method, "/sam/"+c.path)
			if !registered[c.method+" "+rec] {
				t.Errorf("%T: disciple sends %s /sam/%s, the prophet registers no such route", model, c.method, c.path)
			}
		}
	}
}

func getRoutePath(e *echo.Echo, method, path string) string {
	ctx := e.NewContext(httptest.NewRequest(method, path, nil), nil)
	e.Router().Route(ctx)
	return ctx.Path()
}

func TestNoGuestRouteIsRegistered(t *testing.T) {
	e := echo.New()
	RegisterEndpoints(e.Group("/sam"))
	for _, r := range e.Router().Routes() {
		if r.Path == "/sam/user/temporary" {
			t.Fatalf("%s %s is registered, and no guest mechanism is", r.Method, r.Path)
		}
	}
	if path := getRoutePath(e, http.MethodPost, "/sam/user/temporary"); path == "/sam/user/temporary" {
		t.Fatalf("POST /sam/user/temporary resolves, and no guest mechanism is")
	}
}
