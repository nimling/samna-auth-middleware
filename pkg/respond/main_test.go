package respond_test

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/labstack/echo/v5"
	"github.com/nimling/samna-auth-middleware/v2/pkg/respond"
)

func pageLimit(t *testing.T, target string) int {
	t.Helper()
	ctx := echo.New().NewContext(httptest.NewRequest(http.MethodGet, target, nil), httptest.NewRecorder())
	if err := respond.InitPagination(ctx, nil, nil); err != nil {
		t.Fatalf("init pagination: %v", err)
	}
	return respond.GetPagination(ctx).Limit
}

func TestThePageLimitCapsTheLimitARequestAsksFor(t *testing.T) {
	t.Setenv("SAUTH_PAGE_LIMIT", "200")

	if got := pageLimit(t, "/?limit=1000000000"); got != 200 {
		t.Fatalf("limit = %d, want the page limit 200", got)
	}
	if got := pageLimit(t, "/?limit=0"); got != 200 {
		t.Fatalf("limit = %d, want the page limit 200 for a limit of 0", got)
	}
	if got := pageLimit(t, "/?limit=50"); got != 50 {
		t.Fatalf("limit = %d, want the 50 asked for", got)
	}
}

func TestWithoutAPageLimitTheLimitAskedForStands(t *testing.T) {
	t.Setenv("SAUTH_PAGE_LIMIT", "")

	if got := pageLimit(t, "/?limit=5000"); got != 5000 {
		t.Fatalf("limit = %d, want the 5000 asked for", got)
	}
}
