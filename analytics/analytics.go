package analytics

import (
	"context"
	"errors"
	"sync"

	"github.com/labstack/echo/v4"
	"github.com/labstack/gommon/log"
	"github.com/nimling/samna-auth-middleware/v2/shared"
)

const (
	CaptureBytesMax = 8 << 20
)

var (
	ErrNotStarted = errors.New("analytics not started: call sam.Init")
	ErrStarted    = errors.New("analytics already started")
)

type runner struct {
	db     *shared.DB
	logger echo.Logger
	done   chan struct{}
}

var (
	runMu sync.Mutex
	run   *runner
)

func Init(ctx context.Context, db *shared.DB) error {
	if db == nil {
		return shared.ErrNotConnected
	}
	runMu.Lock()
	defer runMu.Unlock()
	if run != nil && !run.ended() {
		return ErrStarted
	}
	r := &runner{
		db:     db,
		logger: db.Logger,
		done:   make(chan struct{}),
	}
	go func() {
		<-ctx.Done()
		r.logger.Info("analytics runner stopped")
		close(r.done)
	}()
	run = r
	db.Logger.Info("analytics runner started")
	return nil
}

func Done() <-chan struct{} {
	r := current()
	if r == nil {
		log.Error(ErrNotStarted)
		done := make(chan struct{})
		close(done)
		return done
	}
	return r.done
}

func current() *runner {
	runMu.Lock()
	defer runMu.Unlock()
	return run
}

func (r *runner) ended() bool {
	select {
	case <-r.done:
		return true
	default:
		return false
	}
}
