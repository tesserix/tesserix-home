package repository_test

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/tesserix/tesserix-home/platform-api/internal/modules/supportchat/internal/domain"
	"github.com/tesserix/tesserix-home/platform-api/internal/modules/supportchat/internal/repository"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/testdb"
)

var t0 = time.Date(2026, 12, 1, 9, 0, 0, 0, time.UTC)

func newRepo(t *testing.T) *repository.Repository {
	t.Helper()
	return repository.New(testdb.New(t), repository.DefaultLimits())
}

func open(t *testing.T, r *repository.Repository, tenant, user string, at time.Time) domain.Chat {
	t.Helper()
	c, _, err := r.Open(context.Background(), repository.NewChat{
		Product: "mark8ly", Environment: domain.EnvDevelopment, TenantID: tenant, TenantName: "Tenant " + tenant,
		StoreName: "Store " + tenant, RequesterID: user, RequesterName: "User " + user, RequesterEmail: user + "@example.com",
	}, at)
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	return c
}

func post(t *testing.T, r *repository.Repository, id string, who domain.AuthorType, body, clientID string, at time.Time) domain.Message {
	t.Helper()
	m, _, _, err := r.Post(context.Background(), id, domain.Message{AuthorType: who, AuthorID: "x", AuthorName: "n", Body: body, ClientID: clientID}, at)
	if err != nil {
		t.Fatalf("post: %v", err)
	}
	return m
}

func TestOpenQueuesAndResumesTheSameRequestersOpenChat(t *testing.T) {
	r := newRepo(t)
	a := open(t, r, "t1", "u1", t0)
	if a.Status != domain.StatusQueued || a.QueuePosition != 1 {
		t.Fatalf("want queued at 1, got %s at %d", a.Status, a.QueuePosition)
	}
	again, created, err := r.Open(context.Background(), repository.NewChat{
		Product: "mark8ly", Environment: domain.EnvDevelopment, TenantID: "t1", TenantName: "x", RequesterID: "u1", RequesterName: "x"}, t0.Add(time.Minute))
	if err != nil || created || again.ID != a.ID {
		t.Fatalf("second open: id=%s created=%v err=%v, want resume of %s", again.ID, created, err, a.ID)
	}
	b := open(t, r, "t2", "u9", t0.Add(2*time.Minute))
	if b.QueuePosition != 2 {
		t.Fatalf("second tenant position = %d, want 2", b.QueuePosition)
	}
	if other := open(t, r, "t1", "u2", t0); other.ID == a.ID {
		t.Fatal("a different user in the same tenant must get their own chat")
	}
}

func TestAcceptNextTakesTheOldestAndAConcurrentAcceptHasOneWinner(t *testing.T) {
	r := newRepo(t)
	ctx := context.Background()
	first := open(t, r, "t1", "u1", t0)
	open(t, r, "t2", "u2", t0.Add(time.Minute))

	got, err := r.AcceptNext(ctx, domain.EnvDevelopment, "", repository.Agent{ID: "a1", Name: "Asha"}, t0.Add(2*time.Minute))
	if err != nil || got.ID != first.ID || got.Status != domain.StatusActive || got.AssigneeName != "Asha" {
		t.Fatalf("accept next = %+v, %v", got, err)
	}

	target := open(t, r, "t3", "u3", t0.Add(3*time.Minute))
	var wins, losses int32
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			_, err := r.Accept(ctx, target.ID, repository.Agent{ID: fmt.Sprintf("agent-%d", i), Name: "x"}, t0.Add(4*time.Minute))
			switch {
			case err == nil:
				atomic.AddInt32(&wins, 1)
			case errors.Is(err, repository.ErrNotQueued):
				atomic.AddInt32(&losses, 1)
			default:
				t.Errorf("unexpected error: %v", err)
			}
		}(i)
	}
	wg.Wait()
	if wins != 1 || losses != 7 {
		t.Fatalf("wins=%d losses=%d, want exactly one winner", wins, losses)
	}
}

func TestAnAgentCannotHoldMoreThanTheActiveLimit(t *testing.T) {
	r := repository.New(testdb.New(t), repository.Limits{ReplyTimeout: time.Hour, AbandonTimeout: time.Hour, Retention: time.Hour, EphemeralTTL: time.Hour, MaxActive: 2})
	ctx := context.Background()
	for i := 0; i < 3; i++ {
		open(t, r, "t", fmt.Sprintf("u%d", i), t0.Add(time.Duration(i)*time.Minute))
	}
	a := repository.Agent{ID: "a1", Name: "A"}
	for i := 0; i < 2; i++ {
		if _, err := r.AcceptNext(ctx, domain.EnvDevelopment, "", a, t0.Add(time.Hour)); err != nil {
			t.Fatalf("accept %d: %v", i, err)
		}
	}
	if _, err := r.AcceptNext(ctx, domain.EnvDevelopment, "", a, t0.Add(time.Hour)); !errors.Is(err, repository.ErrAgentAtLimit) {
		t.Fatalf("third accept err = %v, want ErrAgentAtLimit", err)
	}
	if _, err := r.AcceptNext(ctx, domain.EnvDevelopment, "", repository.Agent{ID: "a2", Name: "B"}, t0.Add(time.Hour)); err != nil {
		t.Fatalf("a different agent must still be able to take the next chat: %v", err)
	}
}

func TestEnvironmentsNeverShareAQueue(t *testing.T) {
	r := newRepo(t)
	open(t, r, "t1", "u1", t0)
	if _, err := r.AcceptNext(context.Background(), domain.EnvProduction, "", repository.Agent{ID: "a", Name: "A"}, t0); !errors.Is(err, repository.ErrQueueEmpty) {
		t.Fatalf("production agent saw a development chat: %v", err)
	}
}

func TestPostIsIdempotentAndDrivesTheReplyClock(t *testing.T) {
	r := newRepo(t)
	ctx := context.Background()
	c := open(t, r, "t1", "u1", t0)
	if _, err := r.Accept(ctx, c.ID, repository.Agent{ID: "a1", Name: "A"}, t0.Add(time.Minute)); err != nil {
		t.Fatal(err)
	}

	m1 := post(t, r, c.ID, domain.AuthorAgent, "hello", "c-1", t0.Add(2*time.Minute))
	m2, _, dup, err := r.Post(ctx, c.ID, domain.Message{AuthorType: domain.AuthorAgent, Body: "hello", ClientID: "c-1"}, t0.Add(3*time.Minute))
	if err != nil || !dup || m2.ID != m1.ID {
		t.Fatalf("retry: id=%d dup=%v err=%v, want the original %d", m2.ID, dup, err, m1.ID)
	}
	msgs, _ := r.Messages(ctx, c.ID, 0, 50)
	if len(msgs) != 1 {
		t.Fatalf("history has %d messages, want 1", len(msgs))
	}

	got, _ := r.Get(ctx, c.ID)
	if got.ReplyDeadline == nil || !got.ReplyDeadline.Equal(t0.Add(2*time.Minute+domain.CustomerReplyTimeout)) {
		t.Fatalf("reply deadline = %v, want 30 minutes after the agent's message", got.ReplyDeadline)
	}
	post(t, r, c.ID, domain.AuthorAgent, "still there?", "c-2", t0.Add(10*time.Minute))
	got, _ = r.Get(ctx, c.ID)
	if !got.ReplyDeadline.Equal(t0.Add(2*time.Minute + domain.CustomerReplyTimeout)) {
		t.Fatal("a second agent message must not push the clock out")
	}
	post(t, r, c.ID, domain.AuthorCustomer, "yes", "c-3", t0.Add(11*time.Minute))
	got, _ = r.Get(ctx, c.ID)
	if got.ReplyDeadline != nil {
		t.Fatal("a customer reply must stop the clock")
	}
}

func TestSweepClosesSilentChatsAtThirtyMinutesAndNotBefore(t *testing.T) {
	r := newRepo(t)
	ctx := context.Background()
	c := open(t, r, "t1", "u1", t0)
	_, _ = r.Accept(ctx, c.ID, repository.Agent{ID: "a1", Name: "A"}, t0)
	post(t, r, c.ID, domain.AuthorAgent, "ping", "k1", t0)

	if res, _ := r.Sweep(ctx, t0.Add(29*time.Minute+59*time.Second)); res.TimedOut != 0 {
		t.Fatal("closed before 30 minutes")
	}
	res, err := r.Sweep(ctx, t0.Add(30*time.Minute))
	if err != nil || res.TimedOut != 1 {
		t.Fatalf("sweep at 30m = %+v, %v", res, err)
	}
	got, _ := r.Get(ctx, c.ID)
	if got.Status != domain.StatusClosed || got.CloseReason != domain.CloseCustomerTimeout {
		t.Fatalf("chat = %s/%s", got.Status, got.CloseReason)
	}
	if _, _, _, err := r.Post(ctx, c.ID, domain.Message{AuthorType: domain.AuthorCustomer, Body: "late"}, t0.Add(time.Hour)); !errors.Is(err, repository.ErrClosed) {
		t.Fatalf("posting to a timed-out chat: %v", err)
	}
	if freed := open(t, r, "t1", "u1", t0.Add(time.Hour)); freed.ID == c.ID {
		t.Fatal("the requester must be able to start a fresh chat after a timeout")
	}
}

func TestSweepAbandonsAQueuedChatWhoseRequesterLeft(t *testing.T) {
	r := newRepo(t)
	ctx := context.Background()
	gone := open(t, r, "t1", "u1", t0)
	here := open(t, r, "t2", "u2", t0)
	if err := r.Touch(ctx, here.ID, domain.AuthorCustomer, t0.Add(25*time.Minute)); err != nil {
		t.Fatal(err)
	}
	res, _ := r.Sweep(ctx, t0.Add(31*time.Minute))
	if res.Abandoned != 1 {
		t.Fatalf("abandoned = %d, want 1", res.Abandoned)
	}
	if g, _ := r.Get(ctx, gone.ID); g.CloseReason != domain.CloseAbandoned {
		t.Fatalf("gone chat reason = %s", g.CloseReason)
	}
	if h, _ := r.Get(ctx, here.ID); h.Status != domain.StatusQueued {
		t.Fatal("a requester who is still present must keep their place")
	}
}

func TestReleaseReturnsTheChatToItsOriginalPlaceForAnotherAgent(t *testing.T) {
	r := newRepo(t)
	ctx := context.Background()
	older := open(t, r, "t1", "u1", t0)
	open(t, r, "t2", "u2", t0.Add(time.Minute))
	a1, a2 := repository.Agent{ID: "a1", Name: "A"}, repository.Agent{ID: "a2", Name: "B"}
	if _, err := r.Accept(ctx, older.ID, a1, t0.Add(2*time.Minute)); err != nil {
		t.Fatal(err)
	}
	if _, err := r.Release(ctx, older.ID, a2, t0.Add(3*time.Minute)); !errors.Is(err, repository.ErrNotAssignee) {
		t.Fatalf("another agent released someone else's chat: %v", err)
	}
	rel, err := r.Release(ctx, older.ID, a1, t0.Add(3*time.Minute))
	if err != nil || rel.Status != domain.StatusQueued || rel.QueuePosition != 1 {
		t.Fatalf("release = %+v, %v; want queued at position 1", rel, err)
	}
	next, err := r.AcceptNext(ctx, domain.EnvDevelopment, "", a2, t0.Add(4*time.Minute))
	if err != nil || next.ID != older.ID || next.AssigneeID != "a2" {
		t.Fatalf("next agent got %+v, %v", next, err)
	}
}

func TestSweepDeletesClosedChatsAfterThirtyDaysWithTheirData(t *testing.T) {
	r := newRepo(t)
	ctx := context.Background()
	c := open(t, r, "t1", "u1", t0)
	post(t, r, c.ID, domain.AuthorCustomer, "hi", "", t0)
	if _, err := r.CloseByCustomer(ctx, c.ID, t0); err != nil {
		t.Fatal(err)
	}
	if res, _ := r.Sweep(ctx, t0.Add(domain.Retention-time.Second)); res.Purged != 0 {
		t.Fatal("purged before 30 days")
	}
	res, _ := r.Sweep(ctx, t0.Add(domain.Retention))
	if res.Purged != 1 {
		t.Fatalf("purged = %d, want 1", res.Purged)
	}
	if _, err := r.Get(ctx, c.ID); !errors.Is(err, repository.ErrNotFound) {
		t.Fatalf("chat still readable after purge: %v", err)
	}
	if msgs, _ := r.Messages(ctx, c.ID, 0, 10); len(msgs) != 0 {
		t.Fatal("messages outlived their chat")
	}
	if evs, _ := r.Events(ctx, repository.Filter{}, 0, 100); len(evs) != 0 {
		t.Fatalf("%d events outlived their chat", len(evs))
	}
}

func TestEventsAreScopedAndResumableByCursor(t *testing.T) {
	r := newRepo(t)
	ctx := context.Background()
	a := open(t, r, "t1", "u1", t0)
	open(t, r, "t2", "u2", t0)
	post(t, r, a.ID, domain.AuthorCustomer, "one", "", t0)

	all, _ := r.Events(ctx, repository.Filter{Environment: domain.EnvDevelopment}, 0, 100)
	if len(all) != 3 {
		t.Fatalf("operator sees %d events, want 3", len(all))
	}
	if prod, _ := r.Events(ctx, repository.Filter{Environment: domain.EnvProduction}, 0, 100); len(prod) != 0 {
		t.Fatal("production stream saw development events")
	}
	mine, _ := r.Events(ctx, repository.Filter{Environment: domain.EnvDevelopment, TenantID: "t1", ChatID: a.ID}, 0, 100)
	if len(mine) != 2 {
		t.Fatalf("scoped stream sees %d events, want 2", len(mine))
	}
	rest, _ := r.Events(ctx, repository.Filter{Environment: domain.EnvDevelopment}, all[1].Seq, 100)
	if len(rest) != 1 || rest[0].Seq != all[2].Seq {
		t.Fatalf("resume after %d returned %d events", all[1].Seq, len(rest))
	}
}

func TestPresenceEventsAreThrottledAndTypingIsEphemeral(t *testing.T) {
	r := newRepo(t)
	ctx := context.Background()
	c := open(t, r, "t1", "u1", t0)
	for i := 0; i < 5; i++ {
		_ = r.Touch(ctx, c.ID, domain.AuthorCustomer, t0.Add(25*time.Second+time.Duration(i)*time.Second))
	}
	_ = r.Typing(ctx, c.ID, domain.AuthorCustomer, "U", true, t0.Add(30*time.Second))
	evs, _ := r.Events(ctx, repository.Filter{ChatID: c.ID}, 0, 100)
	types := map[domain.EventType]int{}
	for _, e := range evs {
		types[e.Type]++
	}
	if types[domain.EventPresence] != 1 || types[domain.EventTyping] != 1 {
		t.Fatalf("event mix = %v, want one presence (throttled) and one typing", types)
	}
	if res, _ := r.Sweep(ctx, t0.Add(2*time.Hour)); res.EventsPurged != 2 {
		t.Fatalf("ephemeral events purged = %d, want 2", res.EventsPurged)
	}
}
