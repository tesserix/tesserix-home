// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.stubEnv("NEXT_PUBLIC_TURNSTILE_SITE_KEY", "site-key");
const { Turnstile } = await import("./form-guard");

let options: Record<string, unknown> | undefined;
beforeEach(() => {
  options = undefined;
});
afterEach(() => {
  cleanup();
  delete window.turnstile;
  document.head.querySelectorAll("script").forEach((s) => s.remove());
});

describe("Turnstile", () => {
  it("renders the widget with the site key and action, without an error", async () => {
    window.turnstile = { render: (_el, o) => ((options = o), "w1"), remove: vi.fn() };
    const onToken = vi.fn();
    render(<Turnstile action="contact" onToken={onToken} />);
    await act(async () => {});
    expect(options).toMatchObject({ sitekey: "site-key", action: "contact" });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("tells the visitor when the widget errors, with a way to reach us", async () => {
    window.turnstile = { render: (_el, o) => ((options = o), "w1"), remove: vi.fn() };
    const onToken = vi.fn();
    render(<Turnstile action="contact" onToken={onToken} />);
    await act(async () => {});
    act(() => (options!["error-callback"] as () => void)());
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toMatch(/reload the page/i);
    expect(screen.getByRole("link", { name: "sales@tesserix.app" }).getAttribute("href")).toBe("mailto:sales@tesserix.app");
    expect(onToken).toHaveBeenLastCalledWith("");
  });

  it("tells the visitor when Cloudflare's script fails to load", async () => {
    render(<Turnstile action="waitlist" onToken={vi.fn()} />);
    const script = document.head.querySelector<HTMLScriptElement>('script[src^="https://challenges.cloudflare.com/"]');
    expect(script).not.toBeNull();
    await act(async () => {
      script!.dispatchEvent(new Event("error"));
    });
    expect(screen.getByRole("alert").textContent).toMatch(/couldn.t load/i);
  });
});
