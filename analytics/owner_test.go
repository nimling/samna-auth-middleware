package analytics

import (
	"testing"

	"github.com/google/uuid"

	"github.com/nimling/samna-auth-middleware/v2/shared"
)

func TestOwnerOfASignedInCustomerIsTheCustomerRoot(t *testing.T) {
	system := uuid.New()
	customer := uuid.New()
	app := shared.Organization{ID: uuid.New(), RootID: system, Type: shared.ORGANIZATION_TYPE_ENTITY}
	roots := []shared.Organization{
		{ID: system, RootID: system, Type: shared.ORGANIZATION_TYPE_SYSTEM},
		{ID: customer, RootID: customer, Type: shared.ORGANIZATION_TYPE_CUSTOMER},
	}
	root, owner := getOwner(roots, &app)
	if root != customer || owner != customer {
		t.Fatalf("owner = %s under %s, want the customer root %s", owner, root, customer)
	}
}

func TestOwnerOfAnAnonymousVisitorIsTheAppOwner(t *testing.T) {
	system := uuid.New()
	app := shared.Organization{ID: uuid.New(), RootID: system, Type: shared.ORGANIZATION_TYPE_ENTITY}
	root, owner := getOwner(nil, &app)
	if root != system || owner != app.ID {
		t.Fatalf("owner = %s under %s, want the app owner %s under %s", owner, root, app.ID, system)
	}
}

func TestOwnerOfAUserWithTwoCustomerRootsIsTheAppOwner(t *testing.T) {
	system := uuid.New()
	first, second := uuid.New(), uuid.New()
	app := shared.Organization{ID: uuid.New(), RootID: system, Type: shared.ORGANIZATION_TYPE_ENTITY}
	roots := []shared.Organization{
		{ID: first, RootID: first, Type: shared.ORGANIZATION_TYPE_CUSTOMER},
		{ID: second, RootID: second, Type: shared.ORGANIZATION_TYPE_CUSTOMER},
	}
	root, owner := getOwner(roots, &app)
	if root != system || owner != app.ID {
		t.Fatalf("owner = %s under %s, want the app owner %s", owner, root, app.ID)
	}
}

func TestOwnerWithoutAnAppOwnerIsLeftToTheIngest(t *testing.T) {
	root, owner := getOwner(nil, nil)
	if root != uuid.Nil || owner != uuid.Nil {
		t.Fatalf("owner = %s under %s, want none", owner, root)
	}
}
