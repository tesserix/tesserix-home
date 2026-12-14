/**
 * The browser half of a passkey: run the OS prompt on the JSON options the
 * server got from Cognito, and hand back the signed answer as JSON. Client-only.
 */

/** The WebAuthn JSON helpers, absent in older browsers (Safari before 18.4). */
function helpers(): typeof PublicKeyCredential | null {
  if (typeof window === "undefined" || typeof window.PublicKeyCredential === "undefined") return null;
  const pkc = window.PublicKeyCredential;
  return typeof pkc.parseRequestOptionsFromJSON === "function" && typeof pkc.parseCreationOptionsFromJSON === "function"
    ? pkc
    : null;
}

/** Whether this browser can run the console's passkey prompts. */
export function passkeysSupported(): boolean {
  return helpers() !== null;
}

/** The person dismissed the prompt or it timed out: not an error worth reporting. */
export function isCancel(error: unknown): boolean {
  return error instanceof DOMException && (error.name === "NotAllowedError" || error.name === "AbortError");
}

export async function getAssertion(optionsJson: string): Promise<string> {
  const pkc = helpers();
  if (!pkc) throw new Error("passkeys unsupported");
  const publicKey = pkc.parseRequestOptionsFromJSON(JSON.parse(optionsJson));
  return serialise(await navigator.credentials.get({ publicKey }));
}

export async function createCredential(optionsJson: string): Promise<string> {
  const pkc = helpers();
  if (!pkc) throw new Error("passkeys unsupported");
  const publicKey = pkc.parseCreationOptionsFromJSON(JSON.parse(optionsJson));
  return serialise(await navigator.credentials.create({ publicKey }));
}

function serialise(credential: Credential | null): string {
  if (!credential) throw new DOMException("no credential", "NotAllowedError");
  return JSON.stringify((credential as PublicKeyCredential).toJSON());
}
