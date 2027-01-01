package bff

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"strings"
	"time"

	"github.com/labstack/echo/v5"
	"github.com/labstack/echo/v5/middleware"
	"github.com/nimling/samna-auth-middleware/v2/client"
	h "github.com/nimling/samna-auth-middleware/v2/disciple/echo"
	sam "github.com/nimling/samna-auth-middleware/v2/disciple/sam"
	sdb "github.com/nimling/samna-auth-middleware/v2/disciple/sdb"
	"github.com/nimling/samna-auth-middleware/v2/notification"
	"github.com/nimling/samna-auth-middleware/v2/smw"
	"github.com/nimling/samna-auth-middleware/v2/uptime"
	"github.com/nimling/samna-auth-middleware/v2/utils"
)

const (
	SessionPath          = "/session"
	HeaderXForwardedHost = "X-Forwarded-Host"
	shutdownTimeout      = 10 * time.Second
	bodyLimit            = 1 << 20
)

var ErrorSiteNotConfigured = errors.New("SAUTH_BFF_STATIC_DIR or SAUTH_BFF_PROXY_TARGET must be set")

type Config struct {
	Port        string
	BasePath    string
	StaticDir   string
	ProxyTarget string
}

func SitePath(staticDir, requestPath string) string {
	filePath := filepath.Join(staticDir, filepath.FromSlash(path.Clean("/"+requestPath)))
	if _, err := os.Stat(filePath); err != nil {
		return filepath.Join(staticDir, "index.html")
	}
	return filePath
}

func ConfigFromEnv() Config {
	config := Config{
		Port:        os.Getenv("SAUTH_BFF_PORT"),
		BasePath:    os.Getenv("SAUTH_BFF_BASE_PATH"),
		StaticDir:   os.Getenv("SAUTH_BFF_STATIC_DIR"),
		ProxyTarget: os.Getenv("SAUTH_BFF_PROXY_TARGET"),
	}
	if config.Port == "" {
		config.Port = "4300"
	}
	if config.BasePath == "" {
		config.BasePath = "/api/auth"
	}
	return config
}

func Serve(ctx context.Context, config Config) error {
	if config.StaticDir == "" && config.ProxyTarget == "" {
		return ErrorSiteNotConfigured
	}
	e := echo.New()
	e.IPExtractor = echo.ExtractIPFromXFFHeader()
	e.Use(middleware.BodyLimit(bodyLimit))

	if _, err := sdb.Init(e.Logger); err != nil {
		return err
	}

	auth := e.Group(config.BasePath)
	auth.GET("/login", h.GetLogin)
	auth.GET("/callback", h.GetCallback)
	auth.GET(SessionPath, GetSession)
	auth.GET("/logout", h.GetLogout)

	sam.RegisterStatus(e.Group(path.Join(path.Dir(config.BasePath), path.Base(uptime.StatusBasePath))))

	gate := smw.UserAuthMiddleware(nil)
	siteGate := smw.UserAuthMiddleware(nil)

	me := auth.Group("/me", gate)
	me.GET("", h.GetMe)
	me.GET("/claim", h.GetMeClaims)

	subscription := auth.Group("/app/:app_slug/subscription", smw.RateLimiter("subscription", smw.RateBudget{Rate: 5, Burst: 5, Period: time.Hour}))
	subscription.POST("/subscribe", PostSubscription(config))
	subscription.DELETE("/subscribe", DeleteSubscription)

	if config.ProxyTarget != "" {
		target, err := url.Parse(config.ProxyTarget)
		if err != nil {
			return err
		}
		proxy := httputil.NewSingleHostReverseProxy(target)
		e.GET("/*", echo.WrapHandler(proxy), siteGate)
	} else {
		staticDir := config.StaticDir
		e.GET("/*", func(c *echo.Context) error {
			return c.File(SitePath(staticDir, c.Request().URL.Path))
		}, siteGate)
	}

	runCtx, cancelRun := context.WithCancel(context.WithoutCancel(ctx))
	defer cancelRun()
	if err := sam.Init(runCtx); err != nil {
		return err
	}
	server := echo.StartConfig{
		Address:         ":" + config.Port,
		GracefulTimeout: shutdownTimeout,
		OnShutdownError: func(err error) { e.Logger.Error(fmt.Sprintf("shutdown: %v", err)) },
		BeforeServeFunc: func(s *http.Server) error {
			s.RegisterOnShutdown(notification.EndStreams)
			return nil
		},
	}
	if err := server.Start(ctx, e); err != nil {
		return err
	}
	cancelRun()
	<-sam.Done()
	return sdb.Instance().Close()
}

func GetSession(ctx *echo.Context) error {
	target, err := url.Parse(utils.Cfg().Endpoint)
	if err != nil || target.Host == "" {
		ctx.Logger().Error(fmt.Sprintf("session handoff: SAUTH_ENDPOINT is not a url: %v", err))
		return ctx.String(http.StatusBadGateway, "session handoff failed")
	}
	scheme := ctx.Scheme()
	next := ""
	if nextCookie, nextErr := ctx.Cookie(client.LoginNextCookie); nextErr == nil && strings.HasPrefix(nextCookie.Value, "/") && !strings.HasPrefix(nextCookie.Value, "//") {
		next = nextCookie.Value
		utils.ClearCookie(ctx, client.LoginNextCookie)
	}
	proxy := &httputil.ReverseProxy{
		Rewrite: func(r *httputil.ProxyRequest) {
			r.SetURL(target)
			r.SetXForwarded()
			r.Out.Header.Set(echo.HeaderXForwardedProto, scheme)
		},
		ModifyResponse: func(res *http.Response) error {
			if next != "" && res.StatusCode >= http.StatusMultipleChoices && res.StatusCode < http.StatusBadRequest && res.Header.Get(echo.HeaderLocation) == "/" {
				res.Header.Set(echo.HeaderLocation, next)
			}
			return nil
		},
	}
	proxy.ServeHTTP(ctx.Response(), ctx.Request())
	return nil
}
