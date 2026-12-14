package repository_test

import (
	"context"
	"errors"
	"fmt"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/tesserix/tesserix-home/platform-api/internal/modules/crm/internal/domain"
	"github.com/tesserix/tesserix-home/platform-api/internal/modules/crm/internal/repository"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/paging"
)

// ---------------------------------------------------------------------------
// The two queues' own predicates
// ---------------------------------------------------------------------------

func TestDueSurfacesArrivedActionsMostOverdueFirstAndNothingElse(t *testing.T) {
	w := newWorld(t)
	w.org(orgSpec{name: "acme"})
	w.opportunity(oppSpec{org: "acme", label: "due-3h", nextActionAt: w.ago(3 * time.Hour)})
	w.opportunity(oppSpec{org: "acme", label: "due-1d", nextActionAt: w.ago(day)})
	w.opportunity(oppSpec{org: "acme", label: "due-1m", nextActionAt: w.ago(time.Minute)})
	// Excluded, each for its own reason.
	w.opportunity(oppSpec{org: "acme", label: "not-yet", nextActionAt: w.hence(day)})
	w.opportunity(oppSpec{org: "acme", label: "nothing-scheduled"})
	w.opportunity(oppSpec{org: "acme", label: "already-won",
		stage: domain.StageWon, product: ptr("mark8ly"), nextActionAt: w.ago(2 * day)})
	w.opportunity(oppSpec{org: "acme", label: "already-lost",
		stage: domain.StageLost, product: ptr("mark8ly"), nextActionAt: w.ago(2 * day)})

	page, err := repository.Due(w.ctx, w.pool, domain.Filter{}, 50, "")
	if err != nil {
		t.Fatalf("Due: %v", err)
	}
	want := []string{"due-1d", "due-3h", "due-1m"}
	if got := labels(page.Opportunities); !equal(got, want) {
		t.Errorf("order =\n  %v\nwant\n  %v", got, want)
	}
	if page.Total != 3 {
		t.Errorf("Total = %d, want 3", page.Total)
	}
}

func TestDriftingRequiresBothNoNextActionAndAStaleQuietSince(t *testing.T) {
	// The AND is the whole rule. An OR would surface every scheduled lead as
	// drifting the moment it went quiet, which is the opposite of the point.
	w := newWorld(t)
	w.org(orgSpec{name: "acme"})
	w.opportunity(oppSpec{org: "acme", label: "quiet-30d", lastContactedAt: w.ago(30 * day)})
	w.opportunity(oppSpec{org: "acme", label: "quiet-8d", lastContactedAt: w.ago(8 * day)})
	w.opportunity(oppSpec{org: "acme", label: "contacted-yesterday", lastContactedAt: w.ago(day)})
	w.opportunity(oppSpec{org: "acme", label: "quiet-but-scheduled",
		lastContactedAt: w.ago(30 * day), nextActionAt: w.hence(5 * day)})
	w.opportunity(oppSpec{org: "acme", label: "quiet-but-won",
		stage: domain.StageWon, product: ptr("mark8ly"), lastContactedAt: w.ago(30 * day)})

	page, err := repository.Drifting(w.ctx, w.pool, domain.Filter{}, 7, 50, "")
	if err != nil {
		t.Fatalf("Drifting: %v", err)
	}
	want := []string{"quiet-30d", "quiet-8d"}
	if got := labels(page.Opportunities); !equal(got, want) {
		t.Errorf("rows =\n  %v\nwant\n  %v", got, want)
	}
}

func TestDriftingMeasuresANeverContactedLeadFromWhenItArrived(t *testing.T) {
	// COALESCE(last_contacted_at, created_at). Without it every freshly
	// imported lead — NULL last_contacted_at, no next action — would be
	// instantly drifting, flooding the queue the moment an import finishes.
	w := newWorld(t)
	w.org(orgSpec{name: "acme"})
	w.opportunity(oppSpec{org: "acme", label: "imported-a-month-ago", createdAt: w.ago(30 * day)})
	w.opportunity(oppSpec{org: "acme", label: "imported-an-hour-ago", createdAt: w.ago(time.Hour)})

	page, err := repository.Drifting(w.ctx, w.pool, domain.Filter{}, 7, 50, "")
	if err != nil {
		t.Fatalf("Drifting: %v", err)
	}
	if got := labels(page.Opportunities); !equal(got, []string{"imported-a-month-ago"}) {
		t.Errorf("rows = %v, want [imported-a-month-ago]", got)
	}
	// The row reports the instant the order and the staleness were measured
	// from, so a caller renders the order it was given rather than recomputing
	// the COALESCE and risking two copies that disagree.
	if got := page.Opportunities[0].QuietSince.UTC(); got.Sub(*w.ago(30 * day)).Abs() > time.Second {
		t.Errorf("QuietSince = %s, want the created_at the fixture wrote", got)
	}
}

func TestDriftingIncludesARowExactlyOnTheStaleBoundary(t *testing.T) {
	// `<=`, so the row whose quiet_since is exactly the window's edge is IN.
	//
	// The margin is a minute rather than a tick, and it only means anything
	// because `base` comes from the DATABASE (see newWorld). now() at query
	// time is then later than base by however long seeding took — never
	// earlier — so the exact-boundary row is pushed further inside the window
	// and the just-inside row no further out. Read against a HOST clock the
	// reasoning does not hold in either direction: a container lagging the
	// host by a second puts exactly-7d outside the window, and a container
	// running more than a minute ahead pulls one-minute-short inside it.
	w := newWorld(t)
	w.org(orgSpec{name: "acme"})
	w.opportunity(oppSpec{org: "acme", label: "exactly-7d", lastContactedAt: w.ago(7 * day)})
	w.opportunity(oppSpec{org: "acme", label: "one-minute-short",
		lastContactedAt: w.ago(7*day - time.Minute)})

	page, err := repository.Drifting(w.ctx, w.pool, domain.Filter{}, 7, 50, "")
	if err != nil {
		t.Fatalf("Drifting: %v", err)
	}
	if got := labels(page.Opportunities); !equal(got, []string{"exactly-7d"}) {
		t.Errorf("rows = %v, want [exactly-7d]", got)
	}
}

// ---------------------------------------------------------------------------
// The follower band: a correlated subquery, not a column predicate
// ---------------------------------------------------------------------------

// followerWorld gives each organisation one due opportunity labelled with the
// organisation's own name, so a filter's result reads as a list of orgs.
func followerWorld(t *testing.T) *world {
	w := newWorld(t)
	// The primary is the OLDER contact — neither is flagged — so this row also
	// pins the created_at tiebreak in primaryContactOrder. Its secondary
	// contact is deliberately in a different band.
	w.org(orgSpec{name: "small-primary", contacts: []contactSpec{
		{followers: ptr(500), createdAt: w.base.Add(-2 * day)},
		{followers: ptr(50000), createdAt: w.base.Add(-day)},
	}})
	// Here the FLAGGED contact is the younger one, so is_primary must win over
	// created_at.
	w.org(orgSpec{name: "big-primary", contacts: []contactSpec{
		{followers: ptr(10), createdAt: w.base.Add(-2 * day)},
		{followers: ptr(50000), primary: true, createdAt: w.base.Add(-day)},
	}})
	// A primary with no count, beside a secondary that has one. The row shows
	// a blank cell, so it belongs to "unset" and to no band.
	w.org(orgSpec{name: "unmeasured-primary", contacts: []contactSpec{
		{followers: nil, primary: true, createdAt: w.base.Add(-2 * day)},
		{followers: ptr(5000), createdAt: w.base.Add(-day)},
	}})
	// No contacts at all: nothing to show either, so it is unset as well.
	w.org(orgSpec{name: "no-contacts"})

	for i, name := range []string{"small-primary", "big-primary", "unmeasured-primary", "no-contacts"} {
		w.opportunity(oppSpec{org: name, label: name, nextActionAt: w.ago(time.Duration(10-i) * day)})
	}
	return w
}

func TestTheFollowerBandTestsThePrimaryContactNotAnyContact(t *testing.T) {
	// The obvious wrong query — EXISTS over every contact — would put
	// small-primary in the 10k+ band on the strength of a contact the row does
	// not display, and the same organisation would then appear under two
	// bands.
	w := followerWorld(t)
	for _, tc := range []struct {
		band domain.FollowerBand
		want []string
	}{
		{domain.FollowersUnder1k, []string{"small-primary"}},
		{domain.Followers1kTo10k, nil},
		{domain.FollowersOver10k, []string{"big-primary"}},
	} {
		t.Run(string(tc.band), func(t *testing.T) {
			page, err := repository.Due(w.ctx, w.pool,
				domain.Filter{Followers: domain.Is(string(tc.band))}, 50, "")
			if err != nil {
				t.Fatalf("Due: %v", err)
			}
			if got := labels(page.Opportunities); !equal(got, tc.want) {
				t.Errorf("rows = %v, want %v", got, tc.want)
			}
		})
	}
}

func TestTheBandsAndUnsetPartitionEveryRow(t *testing.T) {
	// The property the unset option exists to restore: before it, 51
	// production organisations were reachable from no follower value at all,
	// with nothing on the surface saying so. Asserted as a partition — every
	// row in exactly one bucket — rather than as four independent results,
	// because a double-count and a gap are the two ways this breaks and only
	// one of them shows up in a single-bucket assertion.
	w := followerWorld(t)
	seen := map[string]string{}
	buckets := map[string]domain.Match{
		"under1k": domain.Is("under1k"),
		"k1to10k": domain.Is("k1to10k"),
		"over10k": domain.Is("over10k"),
		"unset":   domain.Unset(),
	}
	for bucket, match := range buckets {
		page, err := repository.Due(w.ctx, w.pool, domain.Filter{Followers: match}, 50, "")
		if err != nil {
			t.Fatalf("Due(%s): %v", bucket, err)
		}
		for _, label := range labels(page.Opportunities) {
			if other, ok := seen[label]; ok {
				t.Errorf("%q is in both %q and %q", label, other, bucket)
			}
			seen[label] = bucket
		}
	}
	for _, label := range []string{"small-primary", "big-primary", "unmeasured-primary", "no-contacts"} {
		if _, ok := seen[label]; !ok {
			t.Errorf("%q is reachable from no follower option at all", label)
		}
	}
	if got := seen["unmeasured-primary"]; got != "unset" {
		t.Errorf("unmeasured-primary is in %q; a primary with no count is unset, whatever its colleagues have", got)
	}
	if got := seen["no-contacts"]; got != "unset" {
		t.Errorf("no-contacts is in %q; an organisation with nothing to show has nothing to show", got)
	}
}

// erasedWorld holds the two shapes an erased contact can leave behind: an
// organisation whose ONLY contact is erased, and one where an erased contact
// still holds the primary slot beside a live colleague.
//
// Both erased contacts keep a follower count the live erasure path would have
// nulled. That is what makes these tests bite on the predicate rather than on
// erasure's column list: with `c2.erased_at IS NULL` removed they both fail,
// and they would both still pass if the queue read nothing but
// `followers_count`.
func erasedWorld(t *testing.T) *world {
	w := newWorld(t)
	// The only contact, erased. There is no primary contact left, so this is
	// unset — the bucket that already exists for an organisation with nothing
	// to show — and NOT the 10k+ band its erased contact's count would place
	// it in.
	w.org(orgSpec{name: "erased-only", contacts: []contactSpec{
		{followers: ptr(15000), primary: true, erased: true, createdAt: w.base.Add(-2 * day)},
	}})
	// The erased contact is BOTH flagged primary and the older of the two, so
	// it wins every clause of primaryContactOrder. Only the erasure predicate
	// can hand the slot to the live contact — and it must, or this row is
	// filtered on someone who asked to be forgotten while the live contact's
	// 500 followers are invisible.
	w.org(orgSpec{name: "erased-primary", contacts: []contactSpec{
		{followers: ptr(50000), primary: true, erased: true, createdAt: w.base.Add(-2 * day)},
		{followers: ptr(500), createdAt: w.base.Add(-day)},
	}})
	for i, name := range []string{"erased-only", "erased-primary"} {
		w.opportunity(oppSpec{org: name, label: name, nextActionAt: w.ago(time.Duration(10-i) * day)})
	}
	return w
}

func TestAnErasedContactIsNotTheOrganisationsPrimaryContact(t *testing.T) {
	w := erasedWorld(t)
	for _, tc := range []struct {
		name string
		// bucket is a band, or the unset option when empty.
		bucket domain.Match
		want   []string
	}{
		{"under1k", domain.Is(string(domain.FollowersUnder1k)), []string{"erased-primary"}},
		{"k1to10k", domain.Is(string(domain.Followers1kTo10k)), nil},
		// Neither erased count (15000, 50000) may reach this band.
		{"over10k", domain.Is(string(domain.FollowersOver10k)), nil},
		{"unset", domain.Unset(), []string{"erased-only"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			page, err := repository.Due(w.ctx, w.pool,
				domain.Filter{Followers: tc.bucket}, 50, "")
			if err != nil {
				t.Fatalf("Due: %v", err)
			}
			if got := labels(page.Opportunities); !equal(got, tc.want) {
				t.Errorf("rows = %v, want %v", got, tc.want)
			}
		})
	}
}

func TestTheBandEdgesAreInclusiveOnBothSides(t *testing.T) {
	// Asserted as a SET — sorted, then compared exactly. An earlier version of
	// this test used strings.Contains over the joined labels and would have
	// passed the very defect it exists to catch: "9999" contains "999", so
	// under1k wrongly returning the 9999-follower organisation instead of the
	// 999-follower one satisfied both the length check and the substring
	// check. The four fixture rows share a next_action_at and come back in
	// uuid order, which is why the comparison sorts rather than assuming one.
	w := newWorld(t)
	for _, edge := range []struct {
		name  string
		count int
	}{{"999", 999}, {"1000", 1000}, {"9999", 9999}, {"10000", 10000}} {
		w.org(orgSpec{name: edge.name, contacts: []contactSpec{{primary: true, followers: ptr(edge.count)}}})
		w.opportunity(oppSpec{org: edge.name, label: edge.name, nextActionAt: w.ago(day)})
	}
	for _, tc := range []struct {
		band string
		want []string
	}{
		{"under1k", []string{"999"}},
		{"k1to10k", []string{"1000", "9999"}},
		{"over10k", []string{"10000"}},
	} {
		t.Run(tc.band, func(t *testing.T) {
			page, err := repository.Due(w.ctx, w.pool, domain.Filter{Followers: domain.Is(tc.band)}, 50, "")
			if err != nil {
				t.Fatalf("Due: %v", err)
			}
			if got := sortedLabels(page.Opportunities); !equal(got, tc.want) {
				t.Errorf("%s = %v, want exactly %v", tc.band, got, tc.want)
			}
		})
	}
}

// ---------------------------------------------------------------------------
// The five axes
// ---------------------------------------------------------------------------

// filterWorld carries one row per interesting combination, each due at a
// distinct instant so every result below has an unambiguous order.
func filterWorld(t *testing.T) *world {
	w := newWorld(t)
	w.org(orgSpec{name: "india", country: ptr("IN"),
		contacts: []contactSpec{{primary: true, followers: ptr(5000)}}})
	w.org(orgSpec{name: "australia", country: ptr("AU"),
		contacts: []contactSpec{{primary: true, followers: ptr(100)}}})
	w.org(orgSpec{name: "nowhere"})

	w.opportunity(oppSpec{org: "india", label: "a", product: ptr("mark8ly"),
		stage: domain.StageNew, owner: ptr("Mahesh Sangawar"), nextActionAt: w.ago(5 * day)})
	w.opportunity(oppSpec{org: "australia", label: "b",
		stage: domain.StageContacted, owner: ptr("priya"), nextActionAt: w.ago(4 * day)})
	w.opportunity(oppSpec{org: "nowhere", label: "c", product: ptr("kora"),
		stage: domain.StageQualified, owner: ptr("100% Committed"), nextActionAt: w.ago(3 * day)})
	w.opportunity(oppSpec{org: "india", label: "d",
		stage: domain.StageNew, nextActionAt: w.ago(2 * day)})
	// A literal backslash in an owner name. Contrived as a name, and exactly
	// the character whose escaping order decides whether the other two escapes
	// survive.
	w.opportunity(oppSpec{org: "india", label: "e", product: ptr("mark8ly"),
		stage: domain.StageNew, owner: ptr(`DOMAIN\user`), nextActionAt: w.ago(day)})
	return w
}

func TestEachFilterAxisNarrowsOnItsOwn(t *testing.T) {
	w := filterWorld(t)
	for _, tc := range []struct {
		name   string
		filter domain.Filter
		want   []string
	}{
		{"product", domain.Filter{Product: domain.Is("mark8ly")}, []string{"a", "e"}},
		// The busiest option on this axis, not an edge case: every import and
		// every migrated lead lands with a null product.
		{"product unset", domain.Filter{Product: domain.Unset()}, []string{"b", "d"}},
		{"stage", domain.Filter{Stage: domain.StageContacted}, []string{"b"}},
		// Case-insensitive substring, matching the console.
		{"owner", domain.Filter{Owner: "mahesh"}, []string{"a"}},
		// The escaping. Unescaped, "%" is a LIKE wildcard and would match
		// every row with a non-null owner — a filter that silently means
		// "everything" is worse than one that matches nothing.
		{"owner with a literal percent", domain.Filter{Owner: "%"}, []string{"c"}},
		{"owner with a literal underscore", domain.Filter{Owner: "_"}, nil},
		// The backslash is escaped FIRST, so it does not double-escape the
		// characters it is about to introduce — and it is the one whose
		// ordering bug would be subtlest, because getting it wrong turns the
		// escape character itself into an unterminated escape sequence.
		{"owner with a literal backslash", domain.Filter{Owner: `\`}, []string{"e"}},
		{"country", domain.Filter{Country: domain.Is("IN")}, []string{"a", "d", "e"}},
		{"country unset", domain.Filter{Country: domain.Unset()}, []string{"c"}},
		{"followers", domain.Filter{Followers: domain.Is("k1to10k")}, []string{"a", "d", "e"}},
		{"followers unset", domain.Filter{Followers: domain.Unset()}, []string{"c"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			page, err := repository.Due(w.ctx, w.pool, tc.filter, 50, "")
			if err != nil {
				t.Fatalf("Due: %v", err)
			}
			if got := labels(page.Opportunities); !equal(got, tc.want) {
				t.Errorf("rows = %v, want %v", got, tc.want)
			}
			if page.Total != int64(len(tc.want)) {
				t.Errorf("Total = %d, want %d — the count and the rows must describe one set",
					page.Total, len(tc.want))
			}
		})
	}
}

func TestFiltersCombineAsAConjunction(t *testing.T) {
	w := filterWorld(t)
	for _, tc := range []struct {
		name   string
		filter domain.Filter
		want   []string
	}{
		{"country and unset product", domain.Filter{Country: domain.Is("IN"), Product: domain.Unset()}, []string{"d"}},
		{"country and owner", domain.Filter{Country: domain.Is("IN"), Owner: "sangawar"}, []string{"a"}},
		{"a combination nothing satisfies", domain.Filter{Country: domain.Is("AU"), Stage: domain.StageQualified}, nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			page, err := repository.Due(w.ctx, w.pool, tc.filter, 50, "")
			if err != nil {
				t.Fatalf("Due: %v", err)
			}
			if got := labels(page.Opportunities); !equal(got, tc.want) {
				t.Errorf("rows = %v, want %v", got, tc.want)
			}
		})
	}
}

// The filters apply to the DRIFTING queue too — the same builder, spliced
// after a different predicate. Checked because a shared builder that only one
// caller actually passes through is a shared builder in name only.
func TestTheSameFiltersNarrowTheDriftingQueue(t *testing.T) {
	w := newWorld(t)
	w.org(orgSpec{name: "india", country: ptr("IN")})
	w.org(orgSpec{name: "nowhere"})
	w.opportunity(oppSpec{org: "india", label: "quiet-in", lastContactedAt: w.ago(30 * day)})
	w.opportunity(oppSpec{org: "nowhere", label: "quiet-nowhere", lastContactedAt: w.ago(20 * day)})

	page, err := repository.Drifting(w.ctx, w.pool, domain.Filter{Country: domain.Is("IN")}, 7, 50, "")
	if err != nil {
		t.Fatalf("Drifting: %v", err)
	}
	if got := labels(page.Opportunities); !equal(got, []string{"quiet-in"}) {
		t.Errorf("rows = %v, want [quiet-in]", got)
	}
	if page.Total != 1 {
		t.Errorf("Total = %d, want 1", page.Total)
	}
}

// ---------------------------------------------------------------------------
// Paging
// ---------------------------------------------------------------------------

// pagedWorld is seven due opportunities, ordered a..g, sharing one instant in
// the middle so the `o.id` tiebreak is exercised rather than assumed.
func pagedWorld(t *testing.T) *world {
	w := newWorld(t)
	w.org(orgSpec{name: "acme"})
	for i, label := range []string{"a", "b", "c", "d", "e", "f", "g"} {
		w.opportunity(oppSpec{org: "acme", label: label, nextActionAt: w.ago(time.Duration(20-i) * day)})
	}
	return w
}

func TestPagingForwardVisitsEveryOpportunityExactlyOnceInOrder(t *testing.T) {
	// The property a keyset predicate exists to provide, and the one a subtly
	// wrong predicate breaks silently: a row skipped at a page boundary is
	// invisible unless the whole queue is walked.
	w := pagedWorld(t)
	var walked []string
	cursor := ""
	for range 10 {
		page, err := repository.Due(w.ctx, w.pool, domain.Filter{}, 2, cursor)
		if err != nil {
			t.Fatalf("Due(cursor=%q): %v", cursor, err)
		}
		walked = append(walked, labels(page.Opportunities)...)
		if page.NextCursor == "" {
			break
		}
		cursor = page.NextCursor
	}
	want := []string{"a", "b", "c", "d", "e", "f", "g"}
	if !equal(walked, want) {
		t.Errorf("walked\n  %v\nwant\n  %v", walked, want)
	}
}

func TestAMiddlePageCountsItsTotalAndItsPosition(t *testing.T) {
	// Both SQL-counted. A keyset cursor names an anchor row, not an offset, so
	// neither number is recoverable by arithmetic from the cursor.
	w := pagedWorld(t)
	cursor := ""
	for page := 1; page <= 3; page++ {
		got, err := repository.Due(w.ctx, w.pool, domain.Filter{}, 2, cursor)
		if err != nil {
			t.Fatalf("page %d: %v", page, err)
		}
		if got.Total != 7 {
			t.Errorf("page %d: Total = %d, want 7", page, got.Total)
		}
		if want := (page - 1) * 2; got.Preceding != want {
			t.Errorf("page %d: Preceding = %d, want %d", page, got.Preceding, want)
		}
		// The first page has nothing ahead of it and says so; every later page
		// offers a way back.
		if (got.PreviousCursor != "") != (page > 1) {
			t.Errorf("page %d: PreviousCursor = %q", page, got.PreviousCursor)
		}
		cursor = got.NextCursor
	}
}

func TestABackwardPageComesBackInDisplayOrderWithACorrectedPreceding(t *testing.T) {
	// The asymmetry paging.Resolve owns: a backward fetch runs with a flipped
	// ORDER BY, so it arrives nearest-anchor-first and must be re-reversed,
	// and its SQL count covers this page as well as everything ahead of it.
	// Both failures are silent — the page renders upside down, or the position
	// is off by exactly one page — so this walks to page three and steps back.
	w := pagedWorld(t)
	first, err := repository.Due(w.ctx, w.pool, domain.Filter{}, 2, "")
	if err != nil {
		t.Fatalf("page 1: %v", err)
	}
	second, err := repository.Due(w.ctx, w.pool, domain.Filter{}, 2, first.NextCursor)
	if err != nil {
		t.Fatalf("page 2: %v", err)
	}
	third, err := repository.Due(w.ctx, w.pool, domain.Filter{}, 2, second.NextCursor)
	if err != nil {
		t.Fatalf("page 3: %v", err)
	}
	back, err := repository.Due(w.ctx, w.pool, domain.Filter{}, 2, third.PreviousCursor)
	if err != nil {
		t.Fatalf("stepping back from page 3: %v", err)
	}
	if got := labels(back.Opportunities); !equal(got, labels(second.Opportunities)) {
		t.Errorf("back = %v, want page two's %v in the same order", got, labels(second.Opportunities))
	}
	if back.Preceding != 2 {
		t.Errorf("Preceding = %d, want 2 — the backward count was not corrected by the page's own length", back.Preceding)
	}
	if back.Total != 7 {
		t.Errorf("Total = %d, want 7", back.Total)
	}
	// A page reached from behind has, by construction, a page ahead: the one
	// whose cursor was followed.
	if back.NextCursor == "" {
		t.Error("NextCursor is empty on a page that was reached from the page after it")
	}
	if back.PreviousCursor == "" {
		t.Error("PreviousCursor is empty on page two")
	}
}

func TestAnEmptyResultStillReportsItsCounts(t *testing.T) {
	// Zero is an answer — "nothing matches your filter" — and it must be
	// distinguishable from "this endpoint does not count". The counts are
	// present and zero; the cursors are absent, because an empty page that
	// offered one would promise a neighbour it cannot name a row for.
	w := filterWorld(t)
	page, err := repository.Due(w.ctx, w.pool, domain.Filter{Product: domain.Is("no-such-product")}, 50, "")
	if err != nil {
		t.Fatalf("Due: %v", err)
	}
	if len(page.Opportunities) != 0 {
		t.Fatalf("rows = %v, want none", labels(page.Opportunities))
	}
	if page.Opportunities == nil {
		t.Error("rows is nil; an empty collection must stay a collection so it serialises as []")
	}
	if page.Total != 0 || page.Preceding != 0 {
		t.Errorf("Total = %d, Preceding = %d, want 0 and 0", page.Total, page.Preceding)
	}
	if page.NextCursor != "" || page.PreviousCursor != "" {
		t.Errorf("cursors = %q/%q, want neither", page.NextCursor, page.PreviousCursor)
	}
}

// ---------------------------------------------------------------------------
// Refusals, all of which happen before a round trip is spent
// ---------------------------------------------------------------------------

// refusing fails the test if the repository reaches the database at all. That
// is the assertion: a filter or a cursor the module cannot honour must be
// refused BEFORE the count query, not after it.
type refusing struct{ t *testing.T }

func (r refusing) Query(context.Context, string, ...any) (pgx.Rows, error) {
	r.t.Fatal("a query ran; the input should have been refused before any round trip")
	return nil, nil
}

func (r refusing) QueryRow(context.Context, string, ...any) pgx.Row {
	r.t.Fatal("a query ran; the input should have been refused before any round trip")
	return nil
}

func TestAnInvalidFilterIsRefusedBeforeAnyQueryRuns(t *testing.T) {
	db := refusing{t}
	for _, tc := range []struct {
		name   string
		filter domain.Filter
	}{
		{"unknown stage", domain.Filter{Stage: domain.Stage("archived")}},
		{"unknown follower band", domain.Filter{Followers: domain.Is("massive")}},
		{"country that is not alpha-2", domain.Filter{Country: domain.Is("india")}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := repository.Due(context.Background(), db, tc.filter, 50, ""); err == nil {
				t.Error("Due accepted the filter")
			}
			if _, err := repository.Drifting(context.Background(), db, tc.filter, 7, 50, ""); err == nil {
				t.Error("Drifting accepted the filter")
			}
		})
	}
}

func TestAMalformedCursorIsRefusedBeforeAnyQueryRuns(t *testing.T) {
	_, err := repository.Due(context.Background(), refusing{t}, domain.Filter{}, 50, "not-a-cursor")
	if !errors.Is(err, paging.ErrMalformedCursor) {
		t.Errorf("err = %v, want a malformed-cursor rejection", err)
	}
}

func TestACursorFromAListingThatSortsDifferentlyIsRejected(t *testing.T) {
	// The ticket queue sorts on four components; these queues declare three (a
	// timestamp, a uuid and the queue's own name). A four-component key bound
	// positionally against columns that mean something else is a page rendered
	// from the wrong anchor and reported as a success, which is the failure
	// the length check exists to turn into a 400.
	foreign, err := paging.Encode(paging.Cursor{
		Direction: paging.After,
		Key:       []string{"0", "1", "2026-08-20T00:00:00Z", "3f2a1c94-0000-4000-8000-0000000000aa"},
	})
	if err != nil {
		t.Fatalf("Encode: %v", err)
	}
	if _, err := repository.Due(context.Background(), refusing{t}, domain.Filter{}, 50, foreign); !errors.Is(err, paging.ErrMalformedCursor) {
		t.Errorf("err = %v, want a malformed-cursor rejection", err)
	}
}

func TestAWellFormedCursorCarryingNonsenseIsRefusedBeforeAnyQueryRuns(t *testing.T) {
	// The right NUMBER of components, right version, valid direction, and the
	// queue's own name in the last one — everything except the content of the
	// two that anchor. Before paging.Shape this decoded cleanly, reached
	// `$1::timestamptz` and came back as a 500 on what is actually a bad link.
	// This pins that both queues declare a shape, not just that the kernel has
	// one, and the queue name is correct here precisely so the CONTENT check
	// is what refuses it rather than the identity check added beside it.
	nonsense := func(t *testing.T, queue string) string {
		t.Helper()
		raw, err := paging.Encode(paging.Cursor{
			Direction: paging.After,
			Key:       []string{"hello", "world", queue},
		})
		if err != nil {
			t.Fatalf("Encode: %v", err)
		}
		return raw
	}
	for _, tc := range []struct {
		name string
		call func(*testing.T) error
	}{
		{"due", func(t *testing.T) error {
			_, err := repository.Due(context.Background(), refusing{t}, domain.Filter{}, 50, nonsense(t, "due"))
			return err
		}},
		{"drifting", func(t *testing.T) error {
			_, err := repository.Drifting(context.Background(), refusing{t}, domain.Filter{}, 7, 50, nonsense(t, "drifting"))
			return err
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if err := tc.call(t); !errors.Is(err, paging.ErrMalformedCursor) {
				t.Errorf("err = %v, want a malformed-cursor rejection so the handler answers 400", err)
			}
		})
	}
}

// A cursor is refused by the queue that did not mint it.
//
// This is the failure the single package-level shape allowed and nothing
// caught: both queues sorted on a timestamp and a uuid, so a DRIFTING cursor —
// anchored on COALESCE(last_contacted_at, created_at) — decoded cleanly on the
// due queue, bound against o.next_action_at, and produced a 200 whose rows,
// `total` and `preceding_count` were all computed consistently from an anchor
// that means something else. §3 names that exactly: "a page rendered from the
// wrong anchor, reported as a success".
//
// The cursors are MINTED BY THE QUEUES THEMSELVES over a real database rather
// than assembled here, because a hand-built key would only prove that
// queue.shape rejects a string this test wrote. What needs pinning is that the
// cursor a caller actually receives from one route cannot be pasted onto the
// other — which is what the console avoids by keeping two separate query
// parameters, and what this API cannot avoid that way because both routes take
// one `cursor`.
//
// The refusal is asserted against `refusing`, so it also pins that it happens
// BEFORE any round trip: a cross-queue cursor is a bad link, not a query.
func TestACursorIsRefusedByTheQueueThatDidNotMintIt(t *testing.T) {
	w := newWorld(t)
	w.org(orgSpec{name: "acme"})
	// Two rows in each queue, so each queue returns a full page under limit 1
	// and therefore mints a next cursor.
	w.opportunity(oppSpec{org: "acme", label: "due-a", nextActionAt: w.ago(2 * day)})
	w.opportunity(oppSpec{org: "acme", label: "due-b", nextActionAt: w.ago(day)})
	w.opportunity(oppSpec{org: "acme", label: "quiet-a", lastContactedAt: w.ago(40 * day)})
	w.opportunity(oppSpec{org: "acme", label: "quiet-b", lastContactedAt: w.ago(30 * day)})

	duePage, err := repository.Due(w.ctx, w.pool, domain.Filter{}, 1, "")
	if err != nil {
		t.Fatalf("Due: %v", err)
	}
	driftingPage, err := repository.Drifting(w.ctx, w.pool, domain.Filter{}, 7, 1, "")
	if err != nil {
		t.Fatalf("Drifting: %v", err)
	}
	if duePage.NextCursor == "" || driftingPage.NextCursor == "" {
		t.Fatalf("a queue minted no cursor: due %q, drifting %q", duePage.NextCursor, driftingPage.NextCursor)
	}

	// Each queue still pages from its OWN cursor. Without this the test would
	// pass just as well if queue.shape refused everything.
	if _, err := repository.Due(w.ctx, w.pool, domain.Filter{}, 1, duePage.NextCursor); err != nil {
		t.Errorf("the due queue refused its own cursor: %v", err)
	}
	if _, err := repository.Drifting(w.ctx, w.pool, domain.Filter{}, 7, 1, driftingPage.NextCursor); err != nil {
		t.Errorf("the drifting queue refused its own cursor: %v", err)
	}

	if _, err := repository.Due(context.Background(), refusing{t}, domain.Filter{}, 1,
		driftingPage.NextCursor); !errors.Is(err, paging.ErrMalformedCursor) {
		t.Errorf("the due queue accepted a drifting cursor: err = %v", err)
	}
	if _, err := repository.Drifting(context.Background(), refusing{t}, domain.Filter{}, 7, 1,
		duePage.NextCursor); !errors.Is(err, paging.ErrMalformedCursor) {
		t.Errorf("the drifting queue accepted a due cursor: err = %v", err)
	}
}

func TestANegativeStaleWindowIsRefusedBeforeAnyQueryRuns(t *testing.T) {
	// It asks for rows quiet since the future, which is empty — and answering
	// "no drifting leads" to a caller bug is the silent success this package
	// spends its validation on avoiding.
	if _, err := repository.Drifting(context.Background(), refusing{t}, domain.Filter{}, -1, 50, ""); err == nil {
		t.Error("Drifting accepted a negative staleness window")
	}
}

// ---------------------------------------------------------------------------
// Paging the DRIFTING queue, whose sort key is an expression
// ---------------------------------------------------------------------------

func TestPagingTheDriftingQueueWalksTheCoalescedSortKey(t *testing.T) {
	// Every other keyset test here pages `Due`, whose sort key is a bare
	// column. Drifting's is COALESCE(last_contacted_at, created_at) — the only
	// expression in the module, and precisely the case appendAnchor's explicit
	// ::timestamptz cast was written for, because one side of the comparison
	// is not a column whose type the planner can read off.
	//
	// The fixture alternates between the two branches of the COALESCE, so a
	// predicate that compared against last_contacted_at alone would order the
	// never-contacted rows wrongly rather than not at all.
	w := newWorld(t)
	w.org(orgSpec{name: "acme"})
	w.opportunity(oppSpec{org: "acme", label: "a", lastContactedAt: w.ago(50 * day)})
	w.opportunity(oppSpec{org: "acme", label: "b", createdAt: w.ago(40 * day)})
	w.opportunity(oppSpec{org: "acme", label: "c", lastContactedAt: w.ago(30 * day)})
	w.opportunity(oppSpec{org: "acme", label: "d", createdAt: w.ago(25 * day)})
	w.opportunity(oppSpec{org: "acme", label: "e", lastContactedAt: w.ago(20 * day)})
	w.opportunity(oppSpec{org: "acme", label: "f", createdAt: w.ago(10 * day)})

	var walked []string
	cursor := ""
	for range 10 {
		page, err := repository.Drifting(w.ctx, w.pool, domain.Filter{}, 7, 2, cursor)
		if err != nil {
			t.Fatalf("Drifting(cursor=%q): %v", cursor, err)
		}
		if page.Total != 6 {
			t.Errorf("Total = %d, want 6", page.Total)
		}
		walked = append(walked, labels(page.Opportunities)...)
		if page.NextCursor == "" {
			break
		}
		cursor = page.NextCursor
	}
	want := []string{"a", "b", "c", "d", "e", "f"}
	if !equal(walked, want) {
		t.Errorf("walked\n  %v\nwant\n  %v", walked, want)
	}
}

func TestSteppingBackThroughTheDriftingQueue(t *testing.T) {
	// The backward comparison over the same expression, flipped, with the
	// anchor bound through the same cast.
	w := newWorld(t)
	w.org(orgSpec{name: "acme"})
	w.opportunity(oppSpec{org: "acme", label: "a", lastContactedAt: w.ago(50 * day)})
	w.opportunity(oppSpec{org: "acme", label: "b", createdAt: w.ago(40 * day)})
	w.opportunity(oppSpec{org: "acme", label: "c", lastContactedAt: w.ago(30 * day)})
	w.opportunity(oppSpec{org: "acme", label: "d", createdAt: w.ago(25 * day)})

	first, err := repository.Drifting(w.ctx, w.pool, domain.Filter{}, 7, 2, "")
	if err != nil {
		t.Fatalf("page 1: %v", err)
	}
	second, err := repository.Drifting(w.ctx, w.pool, domain.Filter{}, 7, 2, first.NextCursor)
	if err != nil {
		t.Fatalf("page 2: %v", err)
	}
	back, err := repository.Drifting(w.ctx, w.pool, domain.Filter{}, 7, 2, second.PreviousCursor)
	if err != nil {
		t.Fatalf("stepping back: %v", err)
	}
	if got := labels(back.Opportunities); !equal(got, []string{"a", "b"}) {
		t.Errorf("back = %v, want [a b] in display order", got)
	}
	if back.Preceding != 0 {
		t.Errorf("Preceding = %d, want 0 — the backward count was not corrected", back.Preceding)
	}
}

// ---------------------------------------------------------------------------
// A filter and a cursor at once
// ---------------------------------------------------------------------------

func TestAFilteredQueuePagesOverTheMatchingRowsAlone(t *testing.T) {
	// The count statement and the page statement share a filter prefix and
	// then append DIFFERENT trailing parameters — the count adds the anchor,
	// the page adds the anchor and a limit — so their numbering diverges after
	// that prefix. Nothing pinned it before this test, and a misnumbering
	// would show as a page and a total describing different sets rather than
	// as an error.
	//
	// It also pins the property Ruling 11 is about: the filter is applied
	// BEFORE the limit, so a matching row ranked below the first page's
	// cut-off still appears — filtering a fetched page in Go would drop it
	// silently.
	w := newWorld(t)
	w.org(orgSpec{name: "india", country: ptr("IN")})
	w.org(orgSpec{name: "australia", country: ptr("AU")})
	var want []string
	for i := range 9 {
		org, label := "india", fmt.Sprintf("in-%d", i)
		if i%2 == 1 {
			org, label = "australia", fmt.Sprintf("au-%d", i)
		} else {
			want = append(want, label)
		}
		w.opportunity(oppSpec{org: org, label: label, nextActionAt: w.ago(time.Duration(20-i) * day)})
	}

	filter := domain.Filter{Country: domain.Is("IN")}
	var walked []string
	cursor := ""
	for range 10 {
		page, err := repository.Due(w.ctx, w.pool, filter, 2, cursor)
		if err != nil {
			t.Fatalf("Due(cursor=%q): %v", cursor, err)
		}
		if page.Total != int64(len(want)) {
			t.Errorf("Total = %d, want %d on every page of a filtered walk", page.Total, len(want))
		}
		if got := page.Preceding; got != len(walked) {
			t.Errorf("Preceding = %d after %d rows walked", got, len(walked))
		}
		walked = append(walked, labels(page.Opportunities)...)
		if page.NextCursor == "" {
			break
		}
		cursor = page.NextCursor
	}
	if !equal(walked, want) {
		t.Errorf("walked\n  %v\nwant\n  %v", walked, want)
	}
}

// The review holding area (migration 0060): leads awaiting review, and
// rejected ones, never reach a work queue. The console's reviewApproved
// (apps/console/lib/db/crm-sql.ts) is the same predicate; the two must agree.
func TestTheQueuesShowOnlyApprovedLeads(t *testing.T) {
	w := newWorld(t)
	for _, name := range []string{"approved", "pending", "rejected"} {
		w.org(orgSpec{name: name})
		w.opportunity(oppSpec{org: name, label: name + "-due", nextActionAt: w.ago(day)})
		w.opportunity(oppSpec{org: name, label: name + "-drifting", lastContactedAt: w.ago(60 * day)})
	}
	for _, name := range []string{"pending", "rejected"} {
		if _, err := w.pool.Exec(w.ctx,
			`UPDATE crm_organisations SET review_state = $1 WHERE id = $2::uuid`, name, w.orgs[name],
		); err != nil {
			t.Fatalf("setting review state %q: %v", name, err)
		}
	}

	due, err := repository.Due(w.ctx, w.pool, domain.Filter{}, 50, "")
	if err != nil {
		t.Fatalf("Due: %v", err)
	}
	if got := labels(due.Opportunities); !equal(got, []string{"approved-due"}) || due.Total != 1 {
		t.Errorf("Due = %v (total %d), want only approved-due", got, due.Total)
	}

	drifting, err := repository.Drifting(w.ctx, w.pool, domain.Filter{}, 14, 50, "")
	if err != nil {
		t.Fatalf("Drifting: %v", err)
	}
	if got := labels(drifting.Opportunities); !equal(got, []string{"approved-drifting"}) || drifting.Total != 1 {
		t.Errorf("Drifting = %v (total %d), want only approved-drifting", got, drifting.Total)
	}
}
