package shared

import (
	"context"
	"encoding/binary"
	"io"
	"net"
	"net/url"
	"os"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/Azure/azure-sdk-for-go/sdk/azcore"
	"github.com/Azure/azure-sdk-for-go/sdk/azcore/policy"
)

type fakeCredential struct {
	calls   int
	scopes  []string
	expires time.Duration
}

func (f *fakeCredential) GetToken(_ context.Context, options policy.TokenRequestOptions) (azcore.AccessToken, error) {
	f.calls++
	f.scopes = options.Scopes
	return azcore.AccessToken{Token: "entra-token-" + strconv.Itoa(f.calls), ExpiresOn: time.Now().Add(f.expires)}, nil
}

func putCredential(t *testing.T, expires time.Duration) *fakeCredential {
	t.Helper()
	credential := &fakeCredential{expires: expires}
	entra.mu.Lock()
	entra.credential, entra.token = credential, azcore.AccessToken{}
	entra.mu.Unlock()
	t.Cleanup(func() {
		entra.mu.Lock()
		entra.credential, entra.token = nil, azcore.AccessToken{}
		entra.mu.Unlock()
	})
	return credential
}

func unsetPassword(t *testing.T) {
	t.Helper()
	t.Setenv("PGPASSWORD", "")
	os.Unsetenv("PGPASSWORD")
}

func getPassword(t *testing.T, dsn func(addr string) string) string {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	defer ln.Close()
	got := make(chan string, 1)
	go func() {
		conn, err := ln.Accept()
		if err != nil {
			got <- "accept: " + err.Error()
			return
		}
		defer conn.Close()
		var size uint32
		if err := binary.Read(conn, binary.BigEndian, &size); err != nil {
			got <- "startup: " + err.Error()
			return
		}
		if _, err := io.CopyN(io.Discard, conn, int64(size-4)); err != nil {
			got <- "startup: " + err.Error()
			return
		}
		conn.Write([]byte{'R', 0, 0, 0, 8, 0, 0, 0, 3})
		head := make([]byte, 5)
		if _, err := io.ReadFull(conn, head); err != nil || head[0] != 'p' {
			got <- "password message missing"
			return
		}
		body := make([]byte, binary.BigEndian.Uint32(head[1:])-4)
		if _, err := io.ReadFull(conn, body); err != nil {
			got <- "password: " + err.Error()
			return
		}
		got <- strings.TrimRight(string(body), "\x00")
	}()
	conn, err := GetConnector(dsn(ln.Addr().String())).Connect(t.Context())
	if err == nil {
		conn.Close()
	}
	select {
	case password := <-got:
		return password
	case <-time.After(5 * time.Second):
		t.Fatal("no password reached the server")
		return ""
	}
}

func TestGetConnectorLogsInWithThePasswordWhenPGPASSWORDIsSet(t *testing.T) {
	t.Setenv("PGPASSWORD", "secret")
	credential := putCredential(t, time.Hour)
	password := getPassword(t, func(addr string) string { return "postgres://app:secret@" + addr + "/app?sslmode=disable" })
	if password != "secret" {
		t.Fatalf("password = %q, want secret", password)
	}
	if credential.calls != 0 {
		t.Fatalf("entra token fetched %d times, want 0", credential.calls)
	}
}

func TestGetConnectorKeepsTheDSNWhenPGPASSWORDIsSetAndTheDSNHasNone(t *testing.T) {
	t.Setenv("PGPASSWORD", "secret")
	credential := putCredential(t, time.Hour)
	password := getPassword(t, func(addr string) string { return "postgres://app@" + addr + "/app?sslmode=disable" })
	if password != "" {
		t.Fatalf("password = %q, want empty", password)
	}
	if credential.calls != 0 {
		t.Fatalf("entra token fetched %d times, want 0", credential.calls)
	}
}

func TestGetConnectorLogsInWithAnEntraTokenWhenPGPASSWORDIsNotSet(t *testing.T) {
	unsetPassword(t)
	credential := putCredential(t, time.Hour)
	dsn := func(addr string) string { return "postgres://app@" + addr + "/app?sslmode=disable" }
	if password := getPassword(t, dsn); password != "entra-token-1" {
		t.Fatalf("password = %q, want entra-token-1", password)
	}
	if len(credential.scopes) != 1 || credential.scopes[0] != entraScope {
		t.Fatalf("scopes = %v, want %s", credential.scopes, entraScope)
	}
	if password := getPassword(t, dsn); password != "entra-token-1" {
		t.Fatalf("second password = %q, want the cached entra-token-1", password)
	}
	if credential.calls != 1 {
		t.Fatalf("entra token fetched %d times, want 1", credential.calls)
	}
}

func TestGetConnectorFetchesANewEntraTokenShortlyBeforeExpiry(t *testing.T) {
	unsetPassword(t)
	credential := putCredential(t, time.Minute)
	dsn := func(addr string) string { return "postgres://app@" + addr + "/app?sslmode=disable" }
	getPassword(t, dsn)
	if password := getPassword(t, dsn); password != "entra-token-2" {
		t.Fatalf("password = %q, want entra-token-2", password)
	}
	if credential.calls != 2 {
		t.Fatalf("entra token fetched %d times, want 2", credential.calls)
	}
}

func TestGetListenDSN(t *testing.T) {
	putCredential(t, time.Hour)
	password := &DB{ConnStr: "postgres://app:secret@db:5432/app?sslmode=require"}
	if dsn, err := password.getListenDSN(t.Context()); err != nil || dsn != password.ConnStr {
		t.Fatalf("password dsn = %q, %v, want %q", dsn, err, password.ConnStr)
	}
	token := &DB{ConnStr: "postgres://app@db:5432/app?sslmode=require", entra: true}
	dsn, err := token.getListenDSN(t.Context())
	if err != nil {
		t.Fatalf("entra dsn: %v", err)
	}
	u, err := url.Parse(dsn)
	if err != nil {
		t.Fatalf("parse %q: %v", dsn, err)
	}
	if pass, _ := u.User.Password(); u.User.Username() != "app" || pass != "entra-token-1" || u.Host != "db:5432" || u.RawQuery != "sslmode=require" {
		t.Fatalf("entra dsn = %q, want app with entra-token-1 on db:5432", dsn)
	}
}
