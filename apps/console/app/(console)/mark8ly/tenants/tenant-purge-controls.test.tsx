import {
  getDefaultNormalizer,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComponentProps } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

const refresh = vi.fn();
const onNotice = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh, replace: vi.fn(), push: vi.fn() }),
}));
vi.mock("./actions", () => ({
  previewStorePurgeAction: vi.fn(),
  purgeStoreAction: vi.fn(),
}));

import type { StorePurgePreview } from "@/lib/tenant-purge";
import type { EstateTenant } from "@/lib/tenants";
import { TenantPurgeAction } from "./tenant-purge-controls";

afterEach(() => {
  vi.resetAllMocks();
});

const SUSPENDED: EstateTenant = {
  id: "mark8ly:42",
  source: "mark8ly",
  name: "Acme Stores",
  status: "suspended",
};

const PREVIEW: StorePurgePreview = {
  tenantId: "42",
  tenantName: "Acme Stores",
  status: "suspended",
  storeSlugs: ["acme", "acme-outlet"],
  tables: [
    { table: "orders", rows: 12 },
    { table: "reviews", rows: 0 },
    { table: "products", rows: 30 },
  ],
  totalRows: 42,
};

type PurgeProps = ComponentProps<typeof TenantPurgeAction>;

function setup(
  overrides: {
    tenant?: EstateTenant;
    canHardDelete?: boolean;
    preview?: StorePurgePreview;
    onPurge?: ReturnType<typeof vi.fn>;
    onPreview?: ReturnType<typeof vi.fn>;
  } = {},
) {
  const onPreview =
    overrides.onPreview ??
    vi
      .fn()
      .mockResolvedValue({ ok: true, preview: overrides.preview ?? PREVIEW });
  const onPurge =
    overrides.onPurge ?? vi.fn().mockResolvedValue({ ok: true, totalRows: 42 });
  const user = userEvent.setup();
  render(
    <TenantPurgeAction
      tenant={overrides.tenant ?? SUSPENDED}
      canHardDelete={overrides.canHardDelete ?? true}
      onPreview={onPreview as PurgeProps["onPreview"]}
      onPurge={onPurge as PurgeProps["onPurge"]}
      onNotice={onNotice}
    />,
  );
  return { user, onPreview, onPurge };
}

async function openDialog(user: ReturnType<typeof userEvent.setup>) {
  await user.click(
    screen.getByRole("button", { name: "Delete store Acme Stores" }),
  );
  await screen.findByText(/in total\. This cannot be undone\./);
}

async function toReason(user: ReturnType<typeof userEvent.setup>) {
  await openDialog(user);
  await user.click(screen.getByRole("button", { name: "Continue" }));
}

async function pickReason(
  user: ReturnType<typeof userEvent.setup>,
  label: RegExp,
) {
  await user.click(screen.getByLabelText("Reason"));
  await user.click(await screen.findByRole("option", { name: label }));
}

async function toConfirm(
  user: ReturnType<typeof userEvent.setup>,
  note = "never onboarded",
) {
  await toReason(user);
  await pickReason(user, /abandoned/i);
  if (note) await user.type(screen.getByLabelText("Notes (optional)"), note);
  await user.click(screen.getByRole("button", { name: "Continue" }));
}

const confirmButton = () =>
  screen.getByRole("button", { name: "Delete store permanently" });

describe("who sees the control", () => {
  it("shows it on a suspended row when the session holds hard-delete", () => {
    setup();
    expect(
      screen.getByRole("button", { name: "Delete store Acme Stores" }),
    ).toHaveTextContent("Delete store…");
  });

  // Review focus 1, at the UI: never offered for a store that is not suspended.
  it("does not show it on a row that is not suspended", () => {
    setup({ tenant: { ...SUSPENDED, status: "active" } });
    expect(screen.queryByRole("button", { name: /Delete store/ })).toBeNull();
  });

  // Review focus 2: a platform-only operator never sees the button.
  it("does not show it without hard-delete", () => {
    setup({ canHardDelete: false });
    expect(screen.queryByRole("button", { name: /Delete store/ })).toBeNull();
  });
});

describe("step 1: the preview", () => {
  it("shows the name, the stores, the tables with rows and the total", async () => {
    const { user, onPreview } = setup();
    await openDialog(user);
    expect(onPreview).toHaveBeenCalledWith("mark8ly:42");
    expect(screen.getByText("acme")).toBeInTheDocument();
    expect(screen.getByText("acme-outlet")).toBeInTheDocument();
    expect(screen.getByText("orders")).toBeInTheDocument();
    expect(screen.getByText("products")).toBeInTheDocument();
    // Tables with nothing in them are not listed.
    expect(screen.queryByText("reviews")).toBeNull();
    expect(screen.getByText(/42 rows in total/)).toBeInTheDocument();
    expect(screen.getByText(/billing archive/)).toBeInTheDocument();
  });

  it("refuses to go on when the fresh preview says the store is not suspended", async () => {
    const { user } = setup({ preview: { ...PREVIEW, status: "active" } });
    await openDialog(user);
    expect(
      screen.getByText(/only a suspended store can be deleted/i),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Continue" })).toBeNull();
  });

  it("shows why when the preview cannot be read", async () => {
    const { user } = setup({
      onPreview: vi
        .fn()
        .mockResolvedValue({
          ok: false,
          message: "mark8ly does not offer store deletion",
        }),
    });
    await user.click(
      screen.getByRole("button", { name: "Delete store Acme Stores" }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "mark8ly does not offer store deletion",
    );
    expect(screen.queryByRole("button", { name: "Continue" })).toBeNull();
  });
});

describe("step 2: the reason", () => {
  it("needs a reason code before going on", async () => {
    const { user } = setup();
    await toReason(user);
    expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
    await pickReason(user, /fraud/i);
    expect(screen.getByRole("button", { name: "Continue" })).toBeEnabled();
  });

  // Review focus 5: no box to type erasure free text into.
  it("disables and clears the note for an erasure request, and says why", async () => {
    const { user } = setup();
    await toReason(user);
    await user.type(screen.getByLabelText("Notes (optional)"), "Jane Doe");
    await pickReason(user, /erasure/i);
    expect(screen.getByLabelText("Notes (optional)")).toBeDisabled();
    expect(screen.getByLabelText("Notes (optional)")).toHaveValue("");
    expect(
      screen.getByText(/free text is not kept for erasure requests/i),
    ).toBeInTheDocument();
  });
});

describe("step 3: typing the name", () => {
  // Leading, trailing and doubled spaces are part of the name to type, so
  // they must be visible.
  it("shows the name to type in a whitespace-preserving code span", async () => {
    const { user } = setup({
      preview: { ...PREVIEW, tenantName: " Acme  Stores " },
    });
    await toConfirm(user);
    const name = screen.getByText(" Acme  Stores ", {
      selector: "code",
      normalizer: getDefaultNormalizer({
        trim: false,
        collapseWhitespace: false,
      }),
    });
    expect(name).toHaveClass("whitespace-pre");
    const input = screen.getByLabelText(/to confirm/);
    await user.type(input, "Acme Stores");
    expect(confirmButton()).toBeDisabled();
    await user.clear(input);
    await user.type(input, " Acme  Stores ");
    expect(confirmButton()).toBeEnabled();
  });

  it("never enables the delete for an empty name", async () => {
    const { user } = setup({ preview: { ...PREVIEW, tenantName: "" } });
    await toConfirm(user);
    expect(confirmButton()).toBeDisabled();
  });

  it("enables the delete only for the exact name", async () => {
    const { user } = setup();
    await toConfirm(user);
    expect(confirmButton()).toBeDisabled();
    const input = screen.getByLabelText(/Type Acme Stores to confirm/);
    await user.type(input, "acme stores");
    expect(confirmButton()).toBeDisabled();
    await user.clear(input);
    await user.type(input, "Acme Stores ");
    expect(confirmButton()).toBeDisabled();
    await user.clear(input);
    await user.type(input, "Acme Stores");
    expect(confirmButton()).toBeEnabled();
  });

  // Review focus 3: the slugs sent are the preview's.
  it("sends the preview's store slugs, the reason and the note", async () => {
    const { user, onPurge } = setup();
    await toConfirm(user);
    await user.type(
      screen.getByLabelText(/Type Acme Stores to confirm/),
      "Acme Stores",
    );
    await user.click(confirmButton());
    expect(onPurge).toHaveBeenCalledWith({
      tenantId: "mark8ly:42",
      storeSlugs: ["acme", "acme-outlet"],
      reasonCode: "abandoned",
      reason: "never onboarded",
    });
  });
});

async function submit(
  onPurge: ReturnType<typeof vi.fn>,
  onPreview?: ReturnType<typeof vi.fn>,
) {
  const ctx = setup({ onPurge, onPreview });
  await toConfirm(ctx.user);
  await ctx.user.type(
    screen.getByLabelText(/Type Acme Stores to confirm/),
    "Acme Stores",
  );
  await ctx.user.click(confirmButton());
  return ctx;
}

describe("outcomes", () => {
  it("closes on success, says what was deleted and refreshes", async () => {
    await submit(vi.fn().mockResolvedValue({ ok: true, totalRows: 42 }));
    await waitFor(() =>
      expect(onNotice).toHaveBeenCalledWith("Deleted Acme Stores: 42 rows."),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(refresh).toHaveBeenCalled();
  });

  it("reads local cleanup still running as a deletion with a warning", async () => {
    await submit(
      vi.fn().mockResolvedValue({
        ok: true,
        totalRows: null,
        warning:
          "mark8ly's local cleanup is still running; it retries on its own.",
      }),
    );
    await waitFor(() =>
      expect(onNotice).toHaveBeenCalledWith(
        expect.stringMatching(
          /^Deleted Acme Stores\. .*cleanup is still running/,
        ),
      ),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(refresh).toHaveBeenCalled();
  });

  // The store is gone even though mark8ly's own audit row is missing.
  it("closes and refreshes when mark8ly could not write its audit row", async () => {
    await submit(
      vi.fn().mockResolvedValue({
        ok: true,
        totalRows: null,
        warning:
          "mark8ly could not write its audit row; the console recorded the deletion.",
      }),
    );
    await waitFor(() =>
      expect(onNotice).toHaveBeenCalledWith(
        expect.stringMatching(/could not write its audit row/),
      ),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(refresh).toHaveBeenCalled();
  });

  // No answer in time: the store may be gone, so the list is re-read.
  it("closes, says the delete may not have finished, and refreshes when unconfirmed", async () => {
    const message =
      "The delete may or may not have finished — mark8ly didn't answer in time. Check the tenant list in a minute; if the store is still there, try again.";
    await submit(
      vi.fn().mockResolvedValue({ ok: false, kind: "unconfirmed", message }),
    );
    await waitFor(() => expect(onNotice).toHaveBeenCalledWith(message));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(refresh).toHaveBeenCalled();
  });

  // Review focus 3: a stale preview goes back to step 1 with a fresh preview.
  it("goes back to the preview with a fresh read when the store changed", async () => {
    const onPreview = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, preview: PREVIEW })
      .mockResolvedValueOnce({
        ok: true,
        preview: {
          ...PREVIEW,
          storeSlugs: ["acme", "acme-outlet", "acme-new"],
        },
      });
    await submit(
      vi.fn().mockResolvedValue({
        ok: false,
        kind: "stale",
        message: "the store changed since the preview — review it again",
      }),
      onPreview,
    );
    expect(await screen.findByText("acme-new")).toBeInTheDocument();
    expect(onPreview).toHaveBeenCalledTimes(2);
    expect(
      screen.getByText(/the store changed since the preview/),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Delete store permanently" }),
    ).toBeNull();
  });

  // Review focus 4: a retry after success reads as already deleted, not an error.
  it("reads already deleted as a closed dialog and a refresh, not an error", async () => {
    await submit(
      vi
        .fn()
        .mockResolvedValue({
          ok: false,
          kind: "gone",
          message: "This store no longer exists.",
        }),
    );
    await waitFor(() =>
      expect(onNotice).toHaveBeenCalledWith("Acme Stores was already deleted."),
    );
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(refresh).toHaveBeenCalled();
  });

  it("keeps the dialog open with the message for anything else", async () => {
    await submit(
      vi
        .fn()
        .mockResolvedValue({
          ok: false,
          kind: "error",
          message: "mark8ly does not offer store deletion",
        }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "mark8ly does not offer store deletion",
    );
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(refresh).not.toHaveBeenCalled();
    expect(onNotice).not.toHaveBeenCalled();
  });

  // Review focus 4: a double click sends one request.
  it("sends one request for a double click", async () => {
    let release: (v: unknown) => void = () => {};
    const onPurge = vi.fn(() => new Promise((resolve) => (release = resolve)));
    const { user } = setup({ onPurge });
    await toConfirm(user);
    await user.type(
      screen.getByLabelText(/Type Acme Stores to confirm/),
      "Acme Stores",
    );
    await user.dblClick(confirmButton());
    release({ ok: true, totalRows: 42 });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(onPurge).toHaveBeenCalledTimes(1);
  });
});
