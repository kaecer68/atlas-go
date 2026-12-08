package marketdata

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/kaecer68/atlas-go/internal/logging"
)

// DailyQuotaTracker tracks API calls per day with persistent storage.
// Resets automatically at midnight.
//
// # Scope of the ceiling: every process that shares this state file
//
// Until issue #2014 the tracker read the state file ONCE, in the constructor,
// and every AllowCall() overwrote the whole file with this process's private
// counter (last-writer-wins). With production running one long-lived atlas-go
// process plus seven atlas-cron-* containers that all bind-mount the same
// data/state directory, that made the ceiling a PER-PROCESS ceiling while
// looking like a global one: N processes each happily spend up to
// dailyLimit, and the file on disk ends up holding whichever process wrote
// last (so it under-reports the account total, sometimes by the full factor
// of N).
//
// The tracker now treats the state file as the single authority: every read
// happens under an exclusive cross-process lock (flock) and every increment is
// a bounded locked read-modify-write, so the ceiling bounds the SUM over all
// processes that share the file. Measured on the production host (2026-09-26,
// three containers on one host directory, ceiling 200 each, all three
// constructing their tracker at the same moment):
//
//	before: 600 calls spent (the per-process model can overspend up to
//	        N × ceiling — how much depends on when each process starts),
//	        and the file kept only one process's 200
//	after:  200 calls spent, file said 200
//
// The file lock is advisory and local to one filesystem: it covers exactly the
// processes that share the state directory (production: every atlas container
// on the host). A second host with its own copy of data/state is NOT covered —
// this is a same-shared-state guarantee, not an account-wide one. It also
// requires a filesystem that implements flock; if the platform cannot lock, the
// tracker fails closed instead of pretending to enforce a ceiling.
//
// # Two independent exhaustion signals are tracked
//
//  1. the LOCAL ceiling (dailyLimit) — the shared counter reached its budget;
//  2. the UPSTREAM latch (upstreamExhausted) — the provider itself refused a
//     call because the account's quota is gone (FinMind: HTTP 402
//     "Requests reach the upper limit").
//
// (2) exists because (1) is only as accurate as the ceiling constant. On
// 2026-09-26 FinMind started refusing at ~12,500 calls while the local
// ceiling still said 14,400: the platform kept knocking on a closed door,
// and — worse — a service restart reloaded a counter below the ceiling and
// restarted the flood (auto_quote_backfill). The latch is persisted, so a
// restart cannot forget that today's budget is gone.
//
// # Fail closed
//
// A quota guard that silently assumes "0 calls used" whenever it cannot read
// its own state is not a guard (issue #2014 requirement 3; same family as the
// #2009 "empty value passes" incident). When the on-disk truth cannot be
// established the tracker refuses calls, reports 0 remaining, and exposes the
// reason through StateErr() so callers can surface a distinct message:
//
//   - unreadable / uncreatable state directory or file  -> ErrQuotaStateUnavailable
//   - unparsable / empty / negative / undated state file -> ErrQuotaStateCorrupt
//
// Corruption is additionally made DURABLE: the bad file is renamed aside for
// forensics and an explicit marker (`quota_unknown: true`) is written for the
// current quota day, so a restart cannot turn "usage unknown" into "nothing
// used today". The marker clears on the next quota-day rollover.
type DailyQuotaTracker struct {
	mu         sync.Mutex
	provider   string
	stateFile  string
	lockFile   string
	dailyLimit int
	// hourlyLimit is the per-HOUR ceiling shared through the same state file
	// (0 = hourly budget not enforced). It exists because the upstream limit
	// that actually bites is hourly and account-level, not daily.
	hourlyLimit int

	// callsToday / lastReset / upstream* mirror the last observed durable
	// state. They are a cache: every read path refreshes them from the file
	// under the cross-process lock, so they never go stale across processes.
	callsToday        int
	hourUsed          int
	lastReset         time.Time
	upstreamExhausted bool
	upstreamReason    string
	upstreamAt        time.Time

	// stateErr is the last durable-state failure. Non-nil means the tracker is
	// failing closed.
	stateErr error
	// loggedErr deduplicates the operator-facing log line: the same failure is
	// logged once per distinct message instead of once per refused call.
	loggedErr string
	// pendingLogs carries log lines out of the locked section. Logging while
	// holding the cross-process lock would let a blocked stderr (or a slow
	// handler) stall every other process waiting on the same lock, so messages
	// are only emitted after both locks are released. It is a slice, not a
	// single slot: one operation can legitimately produce two lines (the
	// corruption report AND the fail-closed reason), and dropping either would
	// hide the only operator-facing repair hint.
	pendingLogs []*quotaLogEntry
	// loggedStateDir guards the one-off "we had to create the state directory"
	// warning.
	loggedStateDir bool
	// writeBroken is the last failure to PERSIST the counter. It stays set
	// until a write succeeds: while it is set the shareable count cannot be
	// advanced, so Remaining() reports 0 (fail closed) even though the file is
	// still readable — a readable but unwritable counter must not look like
	// available budget.
	writeBroken error
}

// quotaLogEntry is a deferred log line (see DailyQuotaTracker.pendingLog).
type quotaLogEntry struct {
	event string
	kv    []any
	warn  bool
}

// quotaLockRetryInterval / quotaLockTimeout bound how long a caller waits for
// the cross-process lock. The wait MUST be bounded: flock has no timeout, so a
// holder that is alive but wedged (paused container, stalled write, blocked
// stderr) would otherwise block every caller — including the 5-second index
// endpoint — forever. On timeout the tracker fails closed (refuse the call),
// which costs a cache fallback, never an over-spend.
const (
	quotaLockRetryInterval = 50 * time.Millisecond
	quotaLockTimeout       = 2 * time.Second
)

// ErrQuotaStateUnavailable reports that the persisted quota counter could not
// be established (unreadable, uncreatable, locked by a wedged process, or a
// platform without advisory file locking). Callers must treat it as
// "budget unknown" and fail closed.
var ErrQuotaStateUnavailable = errors.New("daily quota state unavailable")

// ErrQuotaStateCorrupt reports that the persisted quota counter exists but
// cannot be trusted (unparsable JSON, empty file, negative count, or missing
// quota day). Callers must treat it as "budget unknown" and fail closed.
var ErrQuotaStateCorrupt = errors.New("daily quota state corrupt")

// ErrHourlyQuotaExhausted reports that the shared per-HOUR ceiling is spent.
// It is a different condition from ErrQuotaExhausted (the daily ceiling): the
// remedy is to wait for the next hour, not for the next quota day. It wraps
// ErrQuotaExhausted so every existing consumer (cache fallback, warn mapping,
// the quota-kind metric) keeps treating it as "no fresh data", while
// errors.Is(err, ErrHourlyQuotaExhausted) identifies it precisely.
var ErrHourlyQuotaExhausted = fmt.Errorf("finmind: hourly quota exhausted: %w", ErrQuotaExhausted)

// QuotaState is the persisted state format.
type QuotaState struct {
	CallsToday int       `json:"calls_today"`
	LastReset  time.Time `json:"last_reset"`
	// UpstreamExhausted is the durable latch written when the PROVIDER said
	// today's quota is gone. Persisting it is the whole point: without it a
	// restart silently resets the local view and the backfill runs into the
	// same wall again (2026-09-26 production incident).
	UpstreamExhausted bool   `json:"upstream_exhausted,omitempty"`
	UpstreamReason    string `json:"upstream_reason,omitempty"`
	UpstreamAt        string `json:"upstream_at,omitempty"` // RFC3339 UTC
	// QuotaUnknown marks a quota day whose usage could NOT be established
	// because the previous state file was corrupt (#2014 requirement 3). It is
	// written instead of a silent `calls_today: 0`, and it keeps the day closed
	// across restarts until the quota day rolls over.
	QuotaUnknown       bool   `json:"quota_unknown,omitempty"`
	QuotaUnknownReason string `json:"quota_unknown_reason,omitempty"`
	// Hours counts the calls spent in each UTC hour, keyed by "2006-01-02T15".
	//
	// Why an hourly map next to the daily counter: FinMind's free tier
	// allows 600 requests per HOUR for the whole ACCOUNT (official llms.txt:
	// "300 requests/hour (without token), 600/hour (free registered token)"),
	// and the upstream answers 400 "Your level is register. Please update
	// your user level." when that window is exhausted. The daily counter
	// alone cannot express that limit, and the in-process token bucket
	// (rate.Limiter) is per PROCESS — with N containers each allowed
	// 600/hr the aggregate can blow the account-level window while every
	// individual bucket still believes it is within budget. This map makes
	// the hourly ceiling shared across every process that reads the same
	// state file, exactly like the daily counter.
	Hours map[string]int `json:"hours,omitempty"`
}

// SetHourlyLimit enables (or, with n <= 0, disables) the shared per-hour
// ceiling. The limit is enforced across every process that shares the state
// file, which is what makes it an ACCOUNT-level budget instead of a
// per-process one.
func (t *DailyQuotaTracker) SetHourlyLimit(n int) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if n < 0 {
		n = 0
	}
	t.hourlyLimit = n
}

// quotaHourKey is the UTC hour bucket key ("2006-01-02T15"). The upstream
// counts its hourly window from the first request of the hour, so bucketing by
// clock hour is the closest local approximation — and erring on the strict
// side (a call near the boundary belongs to the bucket it lands in) keeps the
// local ceiling below the upstream's.
func quotaHourKey(t time.Time) string {
	return t.UTC().Format("2006-01-02T15")
}

// pruneQuotaHours drops hour buckets older than the previous one: only the
// current and the immediately previous hour can still be written to, and the
// file has to stay small.
func pruneQuotaHours(hours map[string]int, now time.Time) {
	if len(hours) == 0 {
		return
	}
	keep := map[string]bool{
		quotaHourKey(now):                 true,
		quotaHourKey(now.Add(-time.Hour)): true,
	}
	for k := range hours {
		if !keep[k] {
			delete(hours, k)
		}
	}
}

// NewDailyQuotaTracker creates a new daily quota tracker.
// provider: e.g., "tej", "fugle"
// stateDir: directory to store state files
// dailyLimit: maximum calls per day, summed over every process sharing stateDir
func NewDailyQuotaTracker(provider, stateDir string, dailyLimit int) *DailyQuotaTracker {
	stateFile := filepath.Join(stateDir, fmt.Sprintf("%s_daily_quota.json", provider))
	return &DailyQuotaTracker{
		provider:   provider,
		stateFile:  stateFile,
		lockFile:   stateFile + ".lock",
		dailyLimit: dailyLimit,
	}
}

// AllowCall spends one call from the shared daily budget.
//
// It is a locked read-modify-write against the state file, so concurrent
// processes cannot both observe "budget left" and both increment past the
// ceiling (#2014). Returns false when the call must not be made: ceiling
// reached, upstream latch set, or the state is unusable (fail closed).
func (t *DailyQuotaTracker) AllowCall() bool {
	allowed, _ := t.update(func(st *QuotaState) bool {
		// Upstream latch first: the provider already told us today's budget is
		// gone, so there is nothing left to spend and nothing to learn from
		// trying again before the day rolls over.
		if st.UpstreamExhausted {
			return false
		}
		if st.CallsToday >= t.dailyLimit {
			return false
		}
		if t.hourlyLimit > 0 {
			now := time.Now()
			key := quotaHourKey(now)
			if st.Hours == nil {
				st.Hours = map[string]int{}
			}
			if st.Hours[key] >= t.hourlyLimit {
				return false
			}
			st.Hours[key]++
			pruneQuotaHours(st.Hours, now)
		}
		st.CallsToday++
		return true
	})
	return allowed
}

// HourlyLimit returns the configured shared per-hour ceiling (0 = disabled).
func (t *DailyQuotaTracker) HourlyLimit() int {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.hourlyLimit
}

// HourlyRemaining returns the calls left in the CURRENT hour across every
// process sharing this state file (0 when the hourly ceiling is spent, when
// the hourly budget is not enforced, or when the state is unreadable).
func (t *DailyQuotaTracker) HourlyRemaining() int {
	remaining := 0
	t.readThrough(func(err error) {
		if err != nil {
			remaining = 0 // fail closed: budget unknown is not budget available
			return
		}
		// readThrough already holds t.mu — do NOT lock it again here
		// (sync.Mutex is not reentrant: locking inside the callback
		// deadlocks the whole package).
		limit := t.hourlyLimit
		used := t.hourUsed
		if limit <= 0 {
			remaining = 0
			return
		}
		if r := limit - used; r > 0 {
			remaining = r
		}
	})
	return remaining
}

// Remaining returns the number of calls remaining today across every process
// sharing this state file.
//
// It reports 0 while the upstream latch is set (the account has no usable
// budget left, whatever the local counter says) and 0 when the state is
// unusable (fail closed). This is what makes every reserve/floor check built on
// Remaining() (auto_quote_backfill's 1,500-call floor, the sbl/tdcc 500-call
// reserve) stop immediately after an upstream refusal — including right after a
// restart.
func (t *DailyQuotaTracker) Remaining() int {
	remaining := 0
	t.readThrough(func(err error) {
		if err != nil {
			remaining = 0 // fail closed: budget unknown is not budget available
			return
		}
		if t.upstreamExhausted {
			remaining = 0
			return
		}
		if r := t.dailyLimit - t.callsToday; r > 0 {
			remaining = r
		}
	})
	return remaining
}

// CallsToday returns the number of calls made today across every process
// sharing this state file, as of the last successful read.
//
// When the state is unusable it returns the last value it successfully read —
// which is 0 for a process that never managed to read the file at all. That
// value is therefore NOT evidence of "nothing used today": callers that render
// it must also show StateErr() (QuotaEntry.StateError carries it into the
// registry snapshot), otherwise a broken counter reads as an idle one.
func (t *DailyQuotaTracker) CallsToday() int {
	used := 0
	t.readThrough(func(error) {
		used = t.callsToday
	})
	return used
}

// StateErr returns the reason the tracker is failing closed, or nil when the
// shared state is healthy. Callers must surface it: a refused call caused by an
// unreadable counter must not look like an ordinary "quota exhausted".
func (t *DailyQuotaTracker) StateErr() error {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.stateErr
}

// StateFile returns the path of the counter file this tracker treats as the
// single authority (diagnostics, channel health, ops scripts).
func (t *DailyQuotaTracker) StateFile() string { return t.stateFile }

// usageSnapshot reads the shared state ONCE and returns the registry view, so
// a dashboard snapshot does not pay the cross-process lock twice per provider
// (with a wedged holder each acquisition can cost up to quotaLockTimeout).
func (t *DailyQuotaTracker) usageSnapshot() (used, limit, remaining int, stateErr error) {
	t.readThrough(func(err error) {
		stateErr = err
		used = t.callsToday
		limit = t.dailyLimit
		if err != nil {
			remaining = 0
			return
		}
		if t.upstreamExhausted {
			remaining = 0
			return
		}
		if r := t.dailyLimit - t.callsToday; r > 0 {
			remaining = r
		}
	})
	return used, limit, remaining, stateErr
}

// MarkUpstreamExhausted latches "the provider itself said today's quota is
// gone" until the quota day rolls over, and persists it.
//
// reason is stored for operators (channel health, error text). Callers MUST
// pass an already-sanitized string: it is written to the state file on disk
// and echoed in errors, so upstream token fragments must never reach it.
func (t *DailyQuotaTracker) MarkUpstreamExhausted(reason string) {
	first := false
	// Persist regardless of the return value: latching is not a budget spend.
	_, err := t.update(func(st *QuotaState) bool {
		first = !st.UpstreamExhausted
		st.UpstreamExhausted = true
		if reason != "" {
			st.UpstreamReason = reason
		}
		st.UpstreamAt = time.Now().UTC().Format(time.RFC3339)
		return true
	})
	if err != nil {
		// The latch is best-effort once the state is already unusable: the
		// tracker is failing closed anyway, and `update` has logged why.
		return
	}
	if first {
		logging.Warn("marketdata", "daily_quota_upstream_exhausted",
			"provider", t.provider,
			"calls_today", t.CallsToday(),
			"reason", reason,
		)
	}
}

// UpstreamExhausted reports whether the provider has told us that today's
// quota is gone. The latch clears when the quota day rolls over.
func (t *DailyQuotaTracker) UpstreamExhausted() bool {
	latched := false
	t.readThrough(func(error) {
		latched = t.upstreamExhausted
	})
	return latched
}

// UpstreamExhaustion returns the latch together with the sanitized upstream
// reason and the time it was observed, so callers can explain WHY every call
// is being refused (instead of a bare "quota exhausted").
func (t *DailyQuotaTracker) UpstreamExhaustion() (bool, string, time.Time) {
	var exhausted bool
	var reason string
	var at time.Time
	t.readThrough(func(error) {
		exhausted, reason, at = t.upstreamExhausted, t.upstreamReason, t.upstreamAt
	})
	return exhausted, reason, at
}

// SetLimit updates the daily limit (e.g., when tier changes).
//
// The ceiling is per-process configuration (it comes from
// marketdata.FinMindDailyLimit / the constructor argument) and is deliberately
// NOT persisted: every process sharing the counter must resolve the same
// number from its own config. A process with a lower ceiling stops spending
// first; it cannot raise another process's ceiling.
func (t *DailyQuotaTracker) SetLimit(limit int) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.dailyLimit = limit
}

// update runs fn against the authoritative on-disk state with the exclusive
// cross-process lock held, persists the mutation when fn reports it consumed
// budget, and mirrors the result into the in-memory cache.
//
// It returns (allowed, nil) when the operation may proceed, (false, nil) when
// the budget is exhausted, and (false, err) when the state is unusable — in
// which case the tracker fails closed and err carries the reason.
func (t *DailyQuotaTracker) update(fn func(st *QuotaState) bool) (bool, error) {
	var allowed bool
	var err error
	var pending []*quotaLogEntry
	func() {
		t.mu.Lock()
		defer t.mu.Unlock() // a panic in fn must not leave t.mu locked forever
		allowed, err = t.updateFileLocked(fn)
		pending = t.takePendingLogsLocked()
	}()
	emitQuotaLogs(pending)
	return allowed, err
}

// updateFileLocked is update's body; the caller must hold t.mu and MUST NOT
// call any other tracker method while it runs (flock is not recursive — a
// nested call would wait on itself until quotaLockTimeout).
func (t *DailyQuotaTracker) updateFileLocked(fn func(st *QuotaState) bool) (bool, error) {
	unlock, err := t.lockState()
	if err != nil {
		t.recordStateErrLocked(err)
		return false, err
	}
	defer unlock()

	st, raw, err := t.readStateLocked()
	if err != nil {
		if errors.Is(err, ErrQuotaStateCorrupt) {
			// Durable fail-closed: replace the unparsable file with an explicit
			// marker for the current quota day so that a restart (or the next
			// process) cannot read "no file" as "0 calls used".
			if qErr := t.quarantineCorruptStateLocked(raw, err); qErr != nil {
				err = errors.Join(err, qErr)
			}
		}
		t.recordStateErrLocked(err)
		return false, err
	}

	normalizeQuotaState(&st, time.Now())
	if st.QuotaUnknown {
		reason := st.QuotaUnknownReason
		if reason == "" {
			reason = "usage for this quota day is unknown"
		}
		stateErr := fmt.Errorf("%w: %s (%s)", ErrQuotaStateCorrupt, reason, t.stateFile)
		t.applyLocked(st)
		t.recordStateErrLocked(stateErr)
		return false, stateErr
	}

	allowed := fn(&st)
	if allowed {
		if err := t.writeStateLocked(st); err != nil {
			// We already decided to spend, but we cannot record it: refusing is
			// the only option that keeps the ceiling honest. It is also the
			// difference between "counter broken" and "counter silently 0".
			t.writeBroken = err
			t.recordStateErrLocked(err)
			return false, err
		}
		t.writeBroken = nil
	}
	// A rollover observed while refusing is deliberately not written back: the
	// reset is idempotent and the next writer persists it.

	t.applyLocked(st)
	t.clearStateErrLocked()
	return allowed, nil
}

// readThrough runs fn while holding t.mu with a freshly read authoritative
// state, and emits any deferred log line after releasing it.
func (t *DailyQuotaTracker) readThrough(fn func(err error)) {
	var pending []*quotaLogEntry
	func() {
		t.mu.Lock()
		defer t.mu.Unlock() // a panic in fn must not leave t.mu locked forever
		pending = t.takePendingLogsLocked()
		fn(t.refreshFileLocked())
	}()
	emitQuotaLogs(pending)
}

// refreshFileLocked re-reads the authoritative state so getters never report
// another process's stale view. It is read-only: repairing a corrupt file is
// done by update (the path that matters for actually spending budget). The
// caller must hold t.mu and MUST NOT call other tracker methods while it runs
// (flock is not recursive).
func (t *DailyQuotaTracker) refreshFileLocked() error {
	unlock, err := t.lockState()
	if err != nil {
		t.recordStateErrLocked(err)
		return err
	}
	defer unlock()

	st, _, err := t.readStateLocked()
	if err != nil {
		t.recordStateErrLocked(err)
		return err
	}
	normalizeQuotaState(&st, time.Now())
	t.applyLocked(st)
	if st.QuotaUnknown {
		reason := st.QuotaUnknownReason
		if reason == "" {
			reason = "usage for this quota day is unknown"
		}
		stateErr := fmt.Errorf("%w: %s (%s)", ErrQuotaStateCorrupt, reason, t.stateFile)
		t.recordStateErrLocked(stateErr)
		return stateErr
	}
	if t.writeBroken != nil {
		t.recordStateErrLocked(t.writeBroken)
		return t.writeBroken
	}
	t.clearStateErrLocked()
	return nil
}

// lockState takes the exclusive cross-process lock for this provider's state
// file and returns its release function. The lock lives in a dedicated
// `<state>.lock` file so the state file itself can keep using the crash-safe
// tmp+rename write (renaming the locked file would silently drop the lock).
//
// The lock is advisory, so it binds only the processes that cooperate — which
// is exactly the atlas containers sharing one data/state directory.
func (t *DailyQuotaTracker) lockState() (func(), error) {
	dir := filepath.Dir(t.stateFile)
	preExisting := true
	if _, statErr := os.Stat(dir); errors.Is(statErr, os.ErrNotExist) {
		preExisting = false
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, fmt.Errorf("%w: create state dir %s: %v", ErrQuotaStateUnavailable, dir, err)
	}
	if !preExisting && !t.loggedStateDir {
		// The counter directory did not exist: nothing else can have written
		// today's count there, and this process just made its own private one.
		// If the shared data volume is mounted the directory will always exist,
		// so this is either a genuinely first-ever run or a path/WorkDir
		// mistake — and in the second case the ceiling silently becomes
		// per-process again, which is the defect #2014 fixed. Warn loudly
		// instead of letting it pass unnoticed.
		t.loggedStateDir = true
		t.pendingLogs = append(t.pendingLogs, &quotaLogEntry{warn: true, event: "daily_quota_state_dir_created", kv: []any{
			"provider", t.provider,
			"state_file", t.StateFile(),
			"state_dir", dir,
			"note", "created by this process; if the shared state volume is mounted this path should already exist (otherwise the daily ceiling is only per-process)",
		}})
	}

	// NOTE: the directory is deliberately NOT removed again if the lock file
	// cannot be opened. Removing it could race another process that is about to
	// use the same (empty) shared directory and hand it a transient ENOENT;
	// leaving an empty directory behind costs nothing.
	f, err := os.OpenFile(t.lockFile, os.O_CREATE|os.O_RDWR, 0o644)
	if err != nil {
		return nil, fmt.Errorf("%w: open lock file %s: %v", ErrQuotaStateUnavailable, t.lockFile, err)
	}

	deadline := time.Now().Add(quotaLockTimeout)
	for {
		locked, lockErr := tryLockFile(f)
		if lockErr != nil {
			_ = f.Close()
			return nil, fmt.Errorf("%w: lock %s: %v", ErrQuotaStateUnavailable, t.lockFile, lockErr)
		}
		if locked {
			break
		}
		if time.Now().After(deadline) {
			_ = f.Close()
			return nil, fmt.Errorf("%w: lock %s not acquired within %s (holder wedged or overrunning)",
				ErrQuotaStateUnavailable, t.lockFile, quotaLockTimeout)
		}
		time.Sleep(quotaLockRetryInterval)
	}
	return func() {
		_ = unlockFile(f)
		_ = f.Close()
	}, nil
}

// readStateLocked reads the persisted state. Callers must hold the lock.
//
// A missing state file on an existing state directory is an honest fresh start
// (0 calls used). Anything else that prevents the on-disk truth from being
// established is an error — never a silent zero.
func (t *DailyQuotaTracker) readStateLocked() (QuotaState, []byte, error) {
	raw, err := os.ReadFile(t.stateFile)
	if errors.Is(err, os.ErrNotExist) {
		// The directory was provisioned by lockState before this call, so a
		// missing file means "the shared counter does not exist yet" — an
		// honest fresh start. lockState warns when it had to create the
		// directory itself, which is the case where this could be a private,
		// non-shared counter instead.
		return QuotaState{CallsToday: 0, LastReset: quotaDay(time.Now())}, nil, nil
	}
	if err != nil {
		return QuotaState{}, nil, fmt.Errorf("%w: read %s: %v", ErrQuotaStateUnavailable, t.stateFile, err)
	}

	var st QuotaState
	if err := json.Unmarshal(raw, &st); err != nil {
		return QuotaState{}, raw, fmt.Errorf("%w: parse %s (%d bytes): %v",
			ErrQuotaStateCorrupt, t.stateFile, len(raw), err)
	}
	if st.LastReset.IsZero() {
		return QuotaState{}, raw, fmt.Errorf("%w: %s has no last_reset (cannot tell which quota day it describes)",
			ErrQuotaStateCorrupt, t.stateFile)
	}
	if st.CallsToday < 0 {
		return QuotaState{}, raw, fmt.Errorf("%w: %s has negative calls_today (%d)",
			ErrQuotaStateCorrupt, t.stateFile, st.CallsToday)
	}
	return st, raw, nil
}

// writeStateLocked persists state atomically (tmp + rename). Callers must hold
// the lock. The tmp name is shared by every process, which is safe precisely
// because all writers hold the lock: only one of them is writing at a time.
func (t *DailyQuotaTracker) writeStateLocked(st QuotaState) error {
	data, err := json.Marshal(st)
	if err != nil {
		return fmt.Errorf("%w: marshal quota state: %v", ErrQuotaStateUnavailable, err)
	}
	if err := os.MkdirAll(filepath.Dir(t.stateFile), 0o755); err != nil {
		return fmt.Errorf("%w: create state dir for %s: %v", ErrQuotaStateUnavailable, t.stateFile, err)
	}
	tmpPath := t.stateFile + ".tmp"
	if err := os.WriteFile(tmpPath, data, 0o644); err != nil {
		return fmt.Errorf("%w: write %s: %v", ErrQuotaStateUnavailable, tmpPath, err)
	}
	if err := os.Rename(tmpPath, t.stateFile); err != nil {
		_ = os.Remove(tmpPath)
		return fmt.Errorf("%w: rename %s: %v", ErrQuotaStateUnavailable, t.stateFile, err)
	}
	return nil
}

// quarantineCorruptStateLocked moves an unparsable state file aside and writes
// the explicit "usage unknown" marker for the current quota day. Callers must
// hold the lock and must have failed readStateLocked with ErrQuotaStateCorrupt.
func (t *DailyQuotaTracker) quarantineCorruptStateLocked(raw []byte, cause error) error {
	// ORDER MATTERS: the marker is written FIRST (atomically, over the corrupt
	// file) and the forensic copy is taken afterwards. Renaming the bad file
	// away first would leave a window in which no state file exists, and
	// readStateLocked treats "no file" as a fresh day — i.e. a crash (or simply
	// a failed marker write) between the two steps would silently reopen the
	// whole day's budget. With this order the state file always exists: either
	// the marker, or the untouched corrupt file (still fail-closed).
	marker := QuotaState{
		CallsToday:         0,
		LastReset:          quotaDay(time.Now()),
		QuotaUnknown:       true,
		QuotaUnknownReason: clampForError(quotaStateReason(cause), 240),
	}
	if err := t.writeStateLocked(marker); err != nil {
		return fmt.Errorf("%w: write fail-closed marker over %s: %v", ErrQuotaStateUnavailable, t.stateFile, err)
	}

	backupErr := error(nil)
	if raw != nil { // nil means "no file at all"; an empty file is still evidence
		backupPath := fmt.Sprintf("%s.corrupt-%s", t.stateFile, time.Now().UTC().Format("20060102T150405Z"))
		if err := quotaWriteBackup(backupPath, raw); err != nil {
			// The day is already durably closed; a failed forensic copy must
			// not reopen it, so this is reported alongside, not instead.
			backupErr = fmt.Errorf("%w: back up corrupt copy to %s: %v", ErrQuotaStateUnavailable, backupPath, err)
		}
	}
	t.pendingLogs = append(t.pendingLogs, &quotaLogEntry{event: "daily_quota_state_corrupt", kv: []any{
		"provider", t.provider,
		"state_file", t.stateFile,
		"error", clampForError(cause.Error(), 240),
		"action", "day marked quota_unknown (fail closed until the quota day rolls over); the marker file is the repair target",
	}})
	return backupErr
}

// quotaStateReason strips the sentinel prefix from a state error so a reason
// stored in the marker and re-wrapped by the reader does not read
// "daily quota state corrupt: daily quota state corrupt: ...".
func quotaStateReason(err error) string {
	if err == nil {
		return ""
	}
	msg := err.Error()
	for _, sentinel := range []error{ErrQuotaStateCorrupt, ErrQuotaStateUnavailable} {
		msg = strings.TrimPrefix(msg, sentinel.Error()+": ")
	}
	return msg
}

// quotaWriteBackup writes the forensic copy of a corrupt counter file. It is a
// package variable so tests can force the failure path: a failed backup must
// never reopen the quota day.
var quotaWriteBackup = func(path string, raw []byte) error {
	return os.WriteFile(path, raw, 0o644)
}

// applyLocked mirrors a durable state into the in-memory cache.
func (t *DailyQuotaTracker) applyLocked(st QuotaState) {
	t.callsToday = st.CallsToday
	t.lastReset = st.LastReset
	t.upstreamExhausted = st.UpstreamExhausted
	t.upstreamReason = st.UpstreamReason
	t.hourUsed = st.Hours[quotaHourKey(time.Now())]
	t.upstreamAt = time.Time{}
	if st.UpstreamAt != "" {
		if at, err := time.Parse(time.RFC3339, st.UpstreamAt); err == nil {
			t.upstreamAt = at
		}
	}
}

// recordStateErrLocked remembers a fail-closed condition and queues ONE log
// line per distinct message (a refused call happens on every probe; the
// operator does not need the same line every 5 seconds). The line is only
// emitted once the locks are released — see DailyQuotaTracker.pendingLog.
func (t *DailyQuotaTracker) recordStateErrLocked(err error) {
	if err == nil {
		return
	}
	t.stateErr = err
	msg := err.Error()
	if t.loggedErr == msg {
		return
	}
	t.loggedErr = msg
	t.pendingLogs = append(t.pendingLogs, &quotaLogEntry{event: "daily_quota_state_unusable", kv: []any{
		"provider", t.provider,
		"state_file", t.stateFile,
		"error", clampForError(msg, 240),
	}})
}

func (t *DailyQuotaTracker) clearStateErrLocked() {
	t.stateErr = nil
	t.loggedErr = ""
}

// takePendingLogsLocked removes and returns the queued log lines. Caller must
// hold t.mu.
func (t *DailyQuotaTracker) takePendingLogsLocked() []*quotaLogEntry {
	p := t.pendingLogs
	t.pendingLogs = nil
	return p
}

// emitQuotaLogs writes the queued log lines. It must be called with NO lock
// held: logging under the cross-process lock would let a blocked stderr stall
// every other process waiting on the same lock.
func emitQuotaLogs(pending []*quotaLogEntry) {
	for _, p := range pending {
		if p == nil {
			continue
		}
		if p.warn {
			logging.Warn("marketdata", p.event, p.kv...)
			continue
		}
		logging.Error("marketdata", p.event, p.kv...)
	}
}

// quotaDay is the quota-day boundary an instant belongs to: a UTC-aligned 24h
// window (time.Truncate on a UTC clock). Production containers run TZ-unset, so
// the boundary is 00:00Z = 08:00 Taipei, matching the upstream's own daily
// reset as observed in data/state/finmind_daily_quota.json.
func quotaDay(now time.Time) time.Time { return now.Truncate(24 * time.Hour) }

// normalizeQuotaState resets the per-day state when the quota day has advanced,
// and reports whether it changed anything.
func normalizeQuotaState(st *QuotaState, now time.Time) bool {
	today := quotaDay(now)
	if today.After(st.LastReset) {
		// A state file from an earlier quota day is intentionally ignored in
		// full — including the upstream latch and a quota-unknown marker.
		*st = QuotaState{CallsToday: 0, LastReset: today}
		return true
	}
	return false
}
