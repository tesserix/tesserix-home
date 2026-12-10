/// <reference path="./.sst/platform/config.d.ts" />

// Tesserix platform account (ap-south-1): the invite-only staff sign-in for the console.
//   npx sst deploy --stage production   (automatic from main via CI, behind the production
//                                         environment's reviewer). One stage only, by decision.
// See README.md for outputs and the console/platform-api settings they feed.

const ACCOUNTS: Record<string, string> = {
  production: "916521377677",
};

// Google sign-in for staff who already signed in once (off until the Google OAuth client and its
// two SSM parameters exist; see README). Flip a stage to true to turn it on.
const GOOGLE_SIGNIN: Record<string, boolean> = {
  production: false,
};

// Where the console runs for each stage.
const CONSOLE_ORIGINS: Record<string, string> = {
  production: "https://console.tesserix.app",
};

export default $config({
  app(input) {
    const stage = input?.stage ?? "";
    if (!ACCOUNTS[stage]) throw new Error(`unknown stage "${stage}": use ${Object.keys(ACCOUNTS).join(" or ")}`);
    const prod = stage === "production";
    return {
      name: "tesserix-platform",
      home: "aws",
      removal: prod ? "retain" : "remove",
      protect: prod,
      providers: {
        aws: {
          region: "ap-south-1",
          // Refuses to run against the wrong account, whatever credentials are loaded.
          allowedAccountIds: [ACCOUNTS[stage]],
        },
      },
    };
  },

  async run() {
    const stage = $app.stage;
    const prod = stage === "production";
    const region = "ap-south-1";
    const origin = CONSOLE_ORIGINS[stage];
    const googleSignin = GOOGLE_SIGNIN[stage];

    // Pre-sign-up Lambda role, made here (not by SST) so its policy can name the pool's ARN without
    // a cycle: pool -> trigger -> role, and the policy below depends on the pool, not the reverse.
    // Only created when googleSignin is on; off, the pool has no pre-sign-up trigger at all.
    const preSignUpRole = googleSignin
      ? new aws.iam.Role("StaffPreSignUpRole", {
          assumeRolePolicy: aws.iam.assumeRolePolicyForPrincipal({ Service: "lambda.amazonaws.com" }),
          managedPolicyArns: [aws.iam.ManagedPolicy.AWSLambdaBasicExecutionRole],
        })
      : undefined;

    // ─── Staff user pool: invite-only, MFA on ───────────────────────────
    // Renaming "StaffPool" or changing `usernames` replaces the pool and loses every user.
    const pool = new sst.aws.CognitoUserPool("StaffPool", {
      usernames: ["email"],
      mfa: "on",
      softwareToken: true, // TOTP; SMS stays off (no `sms` config)
      triggers: {
        // V2 adds the access-token claims; V1 would ignore them.
        preTokenGeneration: { handler: "functions/pre-token.handler", architecture: "arm64" },
        preTokenGenerationVersion: "v2",
        // Links Google to an existing signed-in-once user and rejects every other Google sign-up.
        ...(preSignUpRole
          ? { preSignUp: { handler: "functions/pre-sign-up.handler", architecture: "arm64" as const, role: preSignUpRole.arn } }
          : {}),
      },
      transform: {
        userPool: (args) => {
          args.adminCreateUserConfig = { allowAdminCreateUserOnly: true };
          // Access-token customisation (V2 trigger) needs ESSENTIALS or PLUS.
          args.userPoolTier = "ESSENTIALS";
          args.passwordPolicy = {
            minimumLength: 12,
            requireLowercase: true,
            requireUppercase: true,
            requireNumbers: true,
            requireSymbols: true,
            temporaryPasswordValidityDays: 3,
          };
          args.accountRecoverySetting = { recoveryMechanisms: [{ name: "verified_email", priority: 1 }] };
          args.deletionProtection = prod ? "ACTIVE" : "INACTIVE";
        },
      },
    });

    new aws.cognito.UserGroup("SuperAdmin", {
      userPoolId: pool.id,
      name: "super-admin",
      description: "Tesserix staff with every console capability",
    });

    if (preSignUpRole) {
      new aws.iam.RolePolicy("StaffPreSignUpPolicy", {
        role: preSignUpRole.id,
        policy: pool.arn.apply((arn) =>
          JSON.stringify({
            Version: "2012-10-17",
            Statement: [
              { Effect: "Allow", Action: ["cognito-idp:ListUsers", "cognito-idp:AdminGetUser", "cognito-idp:AdminLinkProviderForUser"], Resource: arn },
            ],
          }),
        ),
      });
    }

    // Google identity provider; the OAuth client id and secret are SSM parameters Mahesh creates.
    const google = googleSignin
      ? new aws.cognito.IdentityProvider("StaffGoogle", {
          userPoolId: pool.id,
          providerName: "Google",
          providerType: "Google",
          providerDetails: {
            client_id: aws.ssm.getParameterOutput({ name: `/tesserix-platform/${stage}/google/client-id`, withDecryption: true }).value,
            client_secret: $util.secret(aws.ssm.getParameterOutput({ name: `/tesserix-platform/${stage}/google/client-secret`, withDecryption: true }).value),
            authorize_scopes: "openid email profile",
          },
          attributeMapping: { email: "email", email_verified: "email_verified", username: "sub" },
        })
      : undefined;

    const client = pool.addClient("Console", {
      providers: googleSignin ? ["COGNITO", "Google"] : ["COGNITO"],
      callbackUrls: [`${origin}/auth/callback`],
      transform: {
        client: (args, opts) => {
          // Cognito rejects a client that lists a provider which does not exist yet.
          if (google) opts.dependsOn = [...(Array.isArray(opts.dependsOn) ? opts.dependsOn : []), google];
          args.generateSecret = true;
          // The console's own sign-in (InitiateAuth USER_PASSWORD_AUTH with
          // SECRET_HASH, server-side only) plus refresh; the managed-login code
          // flow is unaffected by this list and stays for federated sign-in.
          args.explicitAuthFlows = ["ALLOW_USER_PASSWORD_AUTH", "ALLOW_REFRESH_TOKEN_AUTH"];
          args.allowedOauthFlows = ["code"];
          args.allowedOauthFlowsUserPoolClient = true;
          args.allowedOauthScopes = ["openid", "email", "profile"];
          args.logoutUrls = [`${origin}/login`];
          args.tokenValidityUnits = { accessToken: "minutes", idToken: "minutes", refreshToken: "hours" };
          args.accessTokenValidity = 15;
          args.idTokenValidity = 15;
          args.refreshTokenValidity = 12;
          args.preventUserExistenceErrors = "ENABLED";
          args.enableTokenRevocation = true;
        },
      },
    });

    // ─── Managed login (Cognito-hosted sign-in) ─────────────────────────
    const domainPrefix = `tesserix-staff-${stage}`;
    // Renaming "StaffDomain" replaces the domain (and it hangs off the pool, so the same user-loss warning applies).
    const domain = new aws.cognito.UserPoolDomain("StaffDomain", {
      domain: domainPrefix,
      userPoolId: pool.id,
      managedLoginVersion: 2,
    });
    new aws.cognito.ManagedLoginBranding(
      "StaffBranding",
      { userPoolId: pool.id, clientId: client.id, useCognitoProvidedValues: true },
      { dependsOn: [domain] },
    );

    // Non-secret outputs as SSM String parameters: sst 4 has no `sst output`, and the invite script
    // and the platform stack read these. Renaming a parameter breaks those readers.
    const issuer = $interpolate`https://cognito-idp.${region}.amazonaws.com/${pool.id}`;
    const managedLoginDomain = `https://${domainPrefix}.auth.${region}.amazoncognito.com`;
    const published: Record<string, $util.Input<string>> = {
      "pool-id": pool.id,
      "pool-arn": pool.arn,
      "console-client-id": client.id,
      issuer,
      "managed-login-domain": managedLoginDomain,
    };
    for (const [key, value] of Object.entries(published)) {
      new aws.ssm.Parameter(`Staff${key.replace(/(^|-)(\w)/g, (_, __, c: string) => c.toUpperCase())}Param`, {
        name: `/tesserix-platform/${stage}/staff/${key}`,
        type: "String",
        value,
      });
    }

    return {
      staffPoolId: pool.id,
      staffPoolArn: pool.arn,
      consoleClientId: client.id,
      issuer,
      managedLoginDomain,
    };
  },
});
