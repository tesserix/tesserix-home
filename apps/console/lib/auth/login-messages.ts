/**
 * Sign-in copy shared by the Zitadel login (`actions.ts`) and the Cognito one
 * (`lib/auth/cognito-signin.ts`), so the two cannot drift. Not in `actions.ts`
 * because a "use server" module may export only async functions.
 */

/**
 * One message for every credential failure.
 *
 * Zitadel distinguishes "no such user" from "wrong password" and this must
 * not. The instance already has `ignoreUnknownUsernames` on for the same
 * reason, and it would be undone by a login page that helpfully said which
 * half was wrong.
 */
export const CREDENTIAL_FAILURE = "That username and password don't match.";

/**
 * A rejected authenticator code.
 *
 * Distinct from CREDENTIAL_FAILURE, and safely so: this message is only ever
 * reached by someone who already passed the password check, so it reveals
 * nothing about whether an account exists that they did not already know. It
 * says nothing about enrolment for the same reason the other message says
 * nothing about which half was wrong.
 */
export const TOTP_FAILURE = "That code didn't work. Try the next one from your authenticator.";

/**
 * A code the console declined to forward (#457).
 *
 * NOT "locked", and not by accident. The operator is not locked — Zitadel's
 * counter was never touched, which is the entire point of declining — and the
 * console is exactly where they would come to find out whether they were. The
 * wrong word here sends someone to a break-glass procedure for a state that
 * clears itself.
 *
 * So it says two things and no more: the attempt was not sent, and when to
 * come back. The minutes are rounded UP and floored at one, because "try again
 * in 0 minutes" reads as a bug and a rounded-down estimate would send them
 * back a moment early to be refused again.
 */
export function totpCooldownMessage(retryAt: Date): string {
  const minutes = Math.max(1, Math.ceil((retryAt.getTime() - Date.now()) / 60_000));
  return (
    `Too many incorrect codes. This one wasn't sent — ` +
    `try again in ${minutes} minute${minutes === 1 ? "" : "s"}.`
  );
}

/** Neither half is unrecoverable, but both need the whole login started over. */
export const RESTART = "This sign-in link has expired. Start again.";
export const UNAVAILABLE = "Sign-in is temporarily unavailable.";
