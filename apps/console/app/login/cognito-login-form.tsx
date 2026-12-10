"use client";

import { useState, useTransition } from "react";
import {
  AuthCredentialForm,
  AuthOtpStep,
  AuthPanel,
  AuthPasswordResetRequest,
  AuthSetPasswordForm,
  type AuthCredentialValues,
} from "@tesserix/web";

import {
  confirmPasswordReset,
  requestPasswordReset,
  signInWithPassword,
  submitMfaSetupCode,
  submitNewPassword,
  submitTotpCode,
  type CognitoSignInOutcome,
} from "@/lib/auth/cognito-signin";

/**
 * The console's own sign-in under Cognito. Same @tesserix/web components and
 * the same form-level-only error as the Zitadel `LoginForm`; every step is a
 * server action, and nothing the server holds for the flow reaches this page
 * except the TOTP secret the operator has to type or scan.
 */

type Step =
  | { readonly name: "credentials" | "totp" | "new-password" | "reset-request" | "reset-code" }
  | { readonly name: "reset-password"; readonly code: string }
  | Extract<CognitoSignInOutcome, { outcome: "mfa-setup" }> & { readonly name: "mfa-setup" };

export function CognitoLoginForm({ returnTo }: { readonly returnTo: string }) {
  const [step, setStep] = useState<Step>({ name: "credentials" });
  const [values, setValues] = useState<AuthCredentialValues>({ loginName: "", password: "" });
  const [code, setCode] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  function run(action: () => Promise<CognitoSignInOutcome>) {
    setError(null);
    startTransition(async () => {
      const result = await action();
      setCode("");
      setPassword("");
      setConfirm("");
      switch (result.outcome) {
        case "complete":
          window.location.assign(result.redirectTo);
          return;
        case "totp":
        case "new-password":
          setStep({ name: result.outcome });
          return;
        case "mfa-setup":
          setStep({ ...result, name: "mfa-setup" });
          return;
        case "reset-code":
          setStep({ name: "reset-code" });
          setError(result.message);
          return;
        case "credentials":
        case "restart":
          setStep({ name: "credentials" });
          setError(result.message);
          return;
        default:
          // Stay on the step: a wrong code wants the next code, not a restart.
          // A refused reset goes back to the code, the half most likely wrong.
          setStep((current) => (current.name === "reset-password" ? { name: "reset-code" } : current));
          setError(result.message);
      }
    });
  }

  return (
    <AuthPanel title="Tesserix Console" tagline="Sign in to continue" mode="auto">
      {step.name === "credentials" ? (
        <AuthCredentialForm
          values={values}
          onValuesChange={setValues}
          onSubmit={(next) =>
            run(() =>
              signInWithPassword({ email: next.loginName ?? "", password: next.password ?? "", returnTo }),
            )
          }
          loading={pending}
          error={error}
          submitLabel="Sign in"
          loginNameLabel="Email"
          onForgotPassword={() => {
            setError(null);
            setStep({ name: "reset-request" });
          }}
        />
      ) : null}

      {step.name === "totp" ? (
        <AuthOtpStep
          factor="totp"
          value={code}
          onValueChange={setCode}
          onSubmit={(entered) => run(() => submitTotpCode({ code: entered }))}
          loading={pending}
          error={error}
        />
      ) : null}

      {step.name === "new-password" ? (
        <AuthSetPasswordForm
          title="Choose a new password"
          description="Your temporary password has to be replaced before you continue."
          password={password}
          onPasswordChange={setPassword}
          confirmPassword={confirm}
          onConfirmPasswordChange={setConfirm}
          onSubmit={(next) => run(() => submitNewPassword({ password: next }))}
          loading={pending}
          error={error}
        />
      ) : null}

      {step.name === "mfa-setup" ? (
        <div className="space-y-4">
          <p className="text-sm text-muted-foreground">
            Scan this code with your authenticator app, then enter the six-digit code it shows.
          </p>
          <svg
            role="img"
            aria-label="Authenticator setup QR code"
            viewBox={`-4 -4 ${step.qr.size + 8} ${step.qr.size + 8}`}
            className="mx-auto h-48 w-48 bg-white"
            shapeRendering="crispEdges"
          >
            <path d={step.qr.path} fill="#000" />
          </svg>
          <p className="text-sm text-muted-foreground">
            Or enter this key manually:{" "}
            <code className="break-all font-mono text-foreground">{step.secret}</code>
          </p>
          <AuthOtpStep
            factor="totp"
            value={code}
            onValueChange={setCode}
            onSubmit={(entered) => run(() => submitMfaSetupCode({ code: entered }))}
            loading={pending}
            error={error}
          />
        </div>
      ) : null}

      {step.name === "reset-request" ? (
        <AuthPasswordResetRequest
          value={email}
          onValueChange={setEmail}
          onSubmit={(address) => run(() => requestPasswordReset({ email: address }))}
          loading={pending}
          error={error}
          onBack={() => {
            setError(null);
            setStep({ name: "credentials" });
          }}
        />
      ) : null}

      {step.name === "reset-code" ? (
        <AuthOtpStep
          value={code}
          onValueChange={setCode}
          label="Reset code"
          description="Enter the code we emailed you."
          onSubmit={(entered) => {
            setError(null);
            setStep({ name: "reset-password", code: entered });
          }}
          loading={pending}
          error={error}
        />
      ) : null}

      {step.name === "reset-password" ? (
        <AuthSetPasswordForm
          title="Choose a new password"
          password={password}
          onPasswordChange={setPassword}
          confirmPassword={confirm}
          onConfirmPasswordChange={setConfirm}
          onSubmit={(next) => {
            const resetCode = step.code;
            run(() => confirmPasswordReset({ email, code: resetCode, password: next }));
          }}
          loading={pending}
          error={error}
        />
      ) : null}
    </AuthPanel>
  );
}
