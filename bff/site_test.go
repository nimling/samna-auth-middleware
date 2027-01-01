package bff_test

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"testing"

	"github.com/labstack/echo/v5"
	"github.com/nimling/samna-auth-middleware/v2/bff"
)

func siteFixture(t *testing.T) (string, string) {
	t.Helper()
	root := t.TempDir()
	site := filepath.Join(root, "site")
	if err := os.MkdirAll(filepath.Join(site, "assets"), 0o755); err != nil {
		t.Fatal(err)
	}
	files := map[string]string{
		filepath.Join(root, ".env"):             "SAUTH_APP_SECRET=secret",
		filepath.Join(site, "index.html"):       "index",
		filepath.Join(site, "assets", "app.js"): "app",
		filepath.Join(root, "site-other.txt"):   "sibling",
	}
	for name, body := range files {
		if err := os.WriteFile(name, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return root, site
}

func TestSitePathServesAFileInsideTheStaticDir(t *testing.T) {
	_, site := siteFixture(t)

	got := bff.SitePath(site, "/assets/app.js")

	if want := filepath.Join(site, "assets", "app.js"); got != want {
		t.Fatalf("site path = %q, want %q", got, want)
	}
}

func TestSitePathAnswersTheIndexForAnUnknownPath(t *testing.T) {
	_, site := siteFixture(t)

	got := bff.SitePath(site, "/guide/start")

	if want := filepath.Join(site, "index.html"); got != want {
		t.Fatalf("site path = %q, want %q", got, want)
	}
}

func TestSitePathNeverLeavesTheStaticDir(t *testing.T) {
	_, site := siteFixture(t)
	index := filepath.Join(site, "index.html")

	for _, requestPath := range []string{
		"/../.env",
		"/../site-other.txt",
		"/assets/../../.env",
		"/../../../../../../../../../../etc/passwd",
		"../.env",
		"/..",
		"/assets/../../site/../.env",
	} {
		got := bff.SitePath(site, requestPath)
		rel, err := filepath.Rel(site, got)
		if err != nil || rel == ".." || len(rel) > 2 && rel[:3] == ".."+string(os.PathSeparator) {
			t.Fatalf("site path for %q = %q, outside %q", requestPath, got, site)
		}
		if got != index && got != site {
			t.Fatalf("site path for %q = %q, want the index or the site root", requestPath, got)
		}
	}
}

func TestSitePathKeepsARelativeStaticDirContained(t *testing.T) {
	root, _ := siteFixture(t)
	t.Chdir(root)

	got := bff.SitePath("./site", "/../.env")

	if want := filepath.Join("site", "index.html"); got != want {
		t.Fatalf("site path = %q, want %q", got, want)
	}
}

func TestSiteRouteAnswersTheIndexForATraversal(t *testing.T) {
	root, _ := siteFixture(t)
	t.Chdir(root)
	e := echo.New()
	e.GET("/*", func(c *echo.Context) error {
		return c.File(bff.SitePath("./site", c.Request().URL.Path))
	})

	for target, want := range map[string]string{
		"/../.env":               "index",
		"/%2e%2e/.env":           "index",
		"/assets/..%2f..%2f.env": "index",
		"/assets/../../.env":     "index",
		"/assets/app.js":         "app",
	} {
		req := httptest.NewRequest(http.MethodGet, "/", nil)
		parsed, err := url.ParseRequestURI(target)
		if err != nil {
			t.Fatal(err)
		}
		req.URL = parsed
		req.RequestURI = target
		rec := httptest.NewRecorder()
		e.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK || rec.Body.String() != want {
			t.Fatalf("GET %s = %d %q, want 200 %q", target, rec.Code, rec.Body.String(), want)
		}
	}
}

func TestServeRefusesToStartWithoutASite(t *testing.T) {
	err := bff.Serve(t.Context(), bff.Config{Port: "0", BasePath: "/api/auth"})

	if !errors.Is(err, bff.ErrorSiteNotConfigured) {
		t.Fatalf("serve = %v, want ErrorSiteNotConfigured", err)
	}
}
