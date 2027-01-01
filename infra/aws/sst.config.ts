/// <reference path="./.sst/platform/config.d.ts" />

// Tesserix platform account (ap-south-1): the invite-only staff sign-in, platform-api (Lambda,
// IAM-only function URL), the console and the marketing site (OpenNext on CloudFront), the
// migrations Lambda and the event bus. console.tesserix.app and tesserix.app (+ www) are served by
// the two distributions, DNS in Cloudflare.
//   npx sst deploy --stage production   (automatic from main via CI, behind the production
//                                         environment's reviewer). One stage only, by decision.
// See README.md for outputs and the console/platform-api settings they feed.

const ACCOUNTS: Record<string, string> = {
  production: "916521377677",
};

// The management account's read-only cost role (aws-foundation org/console-costs.tf), assumed by
// the console server for the Cloud costs page. Its trust names the console server role.
const COST_READER_ROLE_ARN = "arn:aws:iam::329930151578:role/tesserix-console-cost-reader";
// The Billing page's Offline, in the clients account (aws-foundation security/clients/console-switch.tf).
const CONSOLE_SWITCH_ROLE_ARN = "arn:aws:iam::326820228159:role/tesserix-console-switch";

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
        // DNS for the custom domains (the tesserix.app zone is on Cloudflare); needs CLOUDFLARE_API_TOKEN.
        cloudflare: "6.15.0",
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

    // Passkeys belong to the console's own domain (they never work on the raw CloudFront URL).
    const passkeyRelyingParty = new URL(origin).hostname;
    const { PASSKEY_USER_VERIFICATION } = await import("./functions/passkey-config");

    // ─── Staff user pool: invite-only, MFA on ───────────────────────────
    // Renaming "StaffPool" or changing `usernames` replaces the pool and loses every user.
    const pool = new sst.aws.CognitoUserPool("StaffPool", {
      usernames: ["email"],
      // MFA ON; passkeys count as MFA via PasskeyConfigRun below (Pulumi can't set FactorConfiguration).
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
          // Exactly what Cognito reports back, so Pulumi never re-sends it: the provider has no
          // FactorConfiguration and re-sending resets it to SINGLE_FACTOR (PasskeyConfigRun sets it).
          // Changing either value re-runs PasskeyConfigRun after the pool update.
          args.webAuthnConfiguration = { relyingPartyId: passkeyRelyingParty, userVerification: PASSKEY_USER_VERIFICATION };
          // Passkey sign-in. Cognito accepts WEB_AUTHN here only once PasskeyConfigRun has made a
          // verified passkey count as MFA (it refuses while MFA is ON and passkeys are single-factor).
          args.signInPolicy = { allowedFirstAuthFactors: ["PASSWORD", "WEB_AUTHN"] };
        },
      },
    });

    // Passkeys: a verified passkey counts as MFA. Runs after the pool's own update, and again
    // whenever its MFA inputs or this function change (a provider MFA update resets the factor).
    const passkeyConfig = new sst.aws.Function("PasskeyConfig", {
      handler: "functions/passkey-config.handler",
      architecture: "arm64",
      permissions: [{ actions: ["cognito-idp:SetUserPoolMfaConfig"], resources: [pool.arn] }],
    });
    new aws.lambda.Invocation(
      "PasskeyConfigRun",
      {
        functionName: passkeyConfig.name,
        input: $jsonStringify({ userPoolId: pool.id, relyingPartyId: passkeyRelyingParty }),
        triggers: {
          poolId: pool.id,
          mfa: pool.nodes.userPool.mfaConfiguration.apply((m) => m ?? ""),
          relyingPartyId: passkeyRelyingParty,
          userVerification: PASSKEY_USER_VERIFICATION,
          code: (await import("node:crypto"))
            .createHash("sha256")
            .update((await import("node:fs")).readFileSync(`${$cli.paths.root}/functions/passkey-config.ts`))
            .digest("hex"),
        },
      },
      { dependsOn: [passkeyConfig] },
    );

    new aws.cognito.UserGroup("SuperAdmin", {
      userPoolId: pool.id,
      name: "super-admin",
      description: "Tesserix staff with every console capability",
    });

    new aws.cognito.UserGroup("CrmEditor", {
      userPoolId: pool.id,
      name: "crm-editor",
      description: "Social media team: the CRM only (no import, delete or bulk send)",
    });

    // The only grant of `kill-switch`; super-admin does not carry it.
    new aws.cognito.UserGroup("KillSwitch", {
      userPoolId: pool.id,
      name: "kill-switch",
      description: "Mahesh and Samyak: may switch apps off from Billing",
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

    // ─── Managed login (Cognito-hosted sign-in) ─────────────────────────
    const domainPrefix = `tesserix-staff-${stage}`;
    // Renaming "StaffDomain" replaces the domain (and it hangs off the pool, so the same user-loss warning applies).
    const domain = new aws.cognito.UserPoolDomain("StaffDomain", {
      domain: domainPrefix,
      userPoolId: pool.id,
      managedLoginVersion: 2,
    });
    const issuer = $interpolate`https://cognito-idp.${region}.amazonaws.com/${pool.id}`;
    const managedLoginDomain = `https://${domainPrefix}.auth.${region}.amazoncognito.com`;

    // ─── Claude's connector (OAuth for /api/mcp) ────────────────────────
    // Claude (Duet, the apps, Claude Code) signs people in with its published Client ID
    // Metadata Document; the CIMD policy below maps those URLs to this public client, so
    // nobody registers a client. Same pre-token trigger as the console: tokens carry the
    // person's capabilities, and the connector narrows them to the CRM.
    const connectorClient = new aws.cognito.UserPoolClient("ClaudeConnector", {
      name: "Claude connector",
      userPoolId: pool.id,
      generateSecret: false,
      supportedIdentityProviders: ["COGNITO"],
      allowedOauthFlows: ["code"],
      allowedOauthFlowsUserPoolClient: true,
      allowedOauthScopes: ["openid", "email", "profile"],
      // CIMD sign-ins take their redirect URIs from Claude's metadata document (which carries
      // Claude Code's loopback ones); the client itself needs only the hosted apps' callback.
      callbackUrls: ["https://claude.ai/api/mcp/auth_callback"],
      // Rotation needs REFRESH_TOKEN_AUTH off (refresh goes through /oauth2/token); an empty
      // list would mean Cognito's defaults, which include it. SRP is password + MFA only.
      explicitAuthFlows: ["ALLOW_USER_SRP_AUTH"],
      tokenValidityUnits: { accessToken: "minutes", idToken: "minutes", refreshToken: "days" },
      accessTokenValidity: 15,
      idTokenValidity: 15,
      refreshTokenValidity: 30,
      // Public clients must rotate refresh tokens (OAuth 2.1, which MCP adopts).
      refreshTokenRotation: { feature: "ENABLED", retryGracePeriodSeconds: 10 },
      enableTokenRevocation: true,
      preventUserExistenceErrors: "ENABLED",
    }, { dependsOn: [domain] });
    // Claude asks for a token bound to the connector's URL (RFC 8707 `resource`); Cognito redeems
    // such a code only when the URL is a registered resource server. The console requires the
    // resulting `aud` (apps/console/lib/crm-keys/oauth.ts).
    new aws.cognito.ResourceServer("ClaudeConnectorResource", {
      userPoolId: pool.id,
      identifier: "https://console.tesserix.app/api/mcp",
      name: "Tesserix CRM connector",
    });
    new aws.cognito.ManagedLoginBranding("ClaudeConnectorBranding", {
      userPoolId: pool.id,
      clientId: connectorClient.id,
      useCognitoProvidedValues: true,
    });
    const cimdPolicy = new sst.aws.Function("CimdPolicy", {
      handler: "functions/cimd-policy.handler",
      architecture: "arm64",
      permissions: [
        {
          actions: ["cognito-idp:ListCIMDPolicies", "cognito-idp:CreateCIMDPolicy", "cognito-idp:UpdateCIMDPolicy"],
          resources: [pool.arn],
        },
      ],
    });
    new aws.lambda.Invocation(
      "CimdPolicyRun",
      {
        functionName: cimdPolicy.name,
        input: $jsonStringify({ userPoolId: pool.id, clientId: connectorClient.id }),
        // Re-applied when the client changes or the function (its URLs included) does.
        triggers: {
          clientId: connectorClient.id,
          code: (await import("node:crypto"))
            .createHash("sha256")
            .update((await import("node:fs")).readFileSync(`${$cli.paths.root}/functions/cimd-policy.ts`))
            .digest("hex"),
        },
      },
      { dependsOn: [cimdPolicy] },
    );
    // ─── Platform: shared inputs ────────────────────────────────────────
    const { crossAccountUrlGrants, developmentSubjects, federationEnv, iamPrincipals, invokeUrlPolicy, DEVELOPMENT_ASSISTANCE, MARK8LY_ADMIN, MARK8LY_CALLERS, MARK8LY_PRODUCTION, PLATFORM_API_ROLE_ARN, ROAMIE_ADMIN } = await import("./iam");
    // One switch for console → mark8ly federation: on once MARK8LY_ADMIN.url is filled in (iam.ts).
    const federation = MARK8LY_ADMIN.url !== "";
    type IamPrincipal = import("./iam").IamPrincipal;
    const account = ACCOUNTS[stage];
    const prefix = `/tesserix-platform/${stage}`;
    const paramArn = (name: string) => `arn:aws:ssm:${region}:${account}:parameter${prefix}/${name}`;
    // The agent gateway's Cut AI denylist (aws-foundation shared/agentgateway/solo). The console
    // and the AI usage collector rewrite it from billing_switches; the gateway reads it.
    const BLOCKED_ACTORS = "/platform/agentgateway/blocked-actors";
    const blockedActorsAccess = {
      actions: ["ssm:GetParameter", "ssm:PutParameter"],
      resources: [`arn:aws:ssm:${region}:${account}:parameter${BLOCKED_ACTORS}`],
    };
    // aws-foundation's outputs: the VPC, the shared Postgres and the platform edge ACL.
    const foundation = (name: string) => aws.ssm.getParameterOutput({ name: `/platform/${name}` }).value;
    const vpc = {
      privateSubnets: foundation("network/private-subnet-ids").apply((v) => v.split(",")),
      // The tesserix client group: the only one the database's group admits on 5432.
      securityGroups: [foundation("postgres/clients/tesserix/security-group-id")],
    };
    const adminSecretArn = foundation("postgres/admin-secret-arn");
    const sharedWebAcl = foundation("waf/cloudfront-web-acl-arn");
    // The application connection: database tesserix_admin, role tesserix_app (created by Migrate).
    const dbEnv = {
      TESSERIX_DB_HOST: foundation("postgres/endpoint"),
      TESSERIX_DB_PORT: foundation("postgres/port"),
      TESSERIX_DB_NAME: "tesserix_admin",
      TESSERIX_DB_USER: "tesserix_app",
      TESSERIX_DB_SSLMODE: "require",
    };

    // Secrets are SSM SecureStrings Mahesh creates before the first deploy (README). Each Lambda
    // gets the names it lists in SSM_ENV and reads them through the Parameters and Secrets
    // extension at start (platform-api config.LoadSSMEnv, the apps' lib/aws/ssm-env.ts); never
    // plain env, never an output. Each consumer may read exactly the parameters it lists.
    const ssmLayer = aws.ssm.getParameterOutput({
      name: "/aws/service/aws-parameters-and-secrets-lambda-extension/arm64/latest",
    }).value;
    // A name written "?name" is optional (SSM_ENV's "?" marker): missing, the app runs without
    // that feature. Only for non-security settings such as an analytics key; secrets stay required.
    const asLambdaSsm = (s: Record<string, string>) => ({
      SSM_ENV: Object.entries(s)
        .map(([k, v]) => (v.startsWith("?") ? `${k}=?${prefix}/${v.slice(1)}` : `${k}=${prefix}/${v}`))
        .join(","),
    });
    const ssmRead = (s: Record<string, string>) => [
      { actions: ["ssm:GetParameter"], resources: [...new Set(Object.values(s).map((v) => v.replace(/^\?/, "")))].map(paramArn) },
      // SecureStrings use the account's aws/ssm key; decrypt only through SSM.
      {
        actions: ["kms:Decrypt"],
        resources: ["*"],
        conditions: [{ test: "StringEquals", variable: "kms:ViaService", values: [`ssm.${region}.amazonaws.com`] }],
      },
    ];
    // Values this stack publishes below and the apps read at runtime through SSM_ENV, not as
    // env: each would otherwise be a cycle. platform-api's IAM_PRINCIPALS needs the apps' roles;
    // the Cognito client's callback URLs need the console's URL; each app's own origin is its
    // distribution's URL. A cold start before they exist fails and the next request reads again.
    const platformApiUrlParam = "platform-api/url";
    const vendingOperators = ["samyak.rout@gmail.com", "sampurnarout@gmail.com", "subratkrout@gmail.com"];
    const vendingPool = new sst.aws.CognitoUserPool("VendingPool", {
      usernames: ["email"],
      triggers: {
        preSignUp: { handler: "functions/vending-signup.handler", architecture: "arm64",
          environment: { VENDING_OPERATORS: vendingOperators.join(",") } },
      },
      transform: {
        userPool: (args) => {
          args.userPoolTier = "ESSENTIALS";
          args.adminCreateUserConfig = { allowAdminCreateUserOnly: true };
          args.signInPolicy = { allowedFirstAuthFactors: ["PASSWORD"] };
          args.autoVerifiedAttributes = ["email"];
          args.deletionProtection = "ACTIVE";
        },
      },
    });
    for (const [index, email] of vendingOperators.entries()) {
      new aws.cognito.User("VendingOperator" + index, {
        userPoolId: vendingPool.id, username: email, messageAction: "SUPPRESS",
        attributes: { email, email_verified: "true" },
      }, { dependsOn: [vendingPool] });
    }
    const vendingPrefix = "tesserix-vending-" + stage;
    const vendingDomain = new aws.cognito.UserPoolDomain("VendingDomain", {
      domain: vendingPrefix, userPoolId: vendingPool.id,
    });
    const vendingGoogle =
      new aws.cognito.IdentityProvider("VendingGoogle", {
        userPoolId: vendingPool.id, providerName: "Google", providerType: "Google",
        providerDetails: {
          client_id: aws.ssm.getParameterOutput({ name: prefix + "/vending/google-client-id", withDecryption: true }).value,
          client_secret: $util.secret(aws.ssm.getParameterOutput({ name: prefix + "/vending/google-client-secret", withDecryption: true }).value),
          authorize_scopes: "openid email profile",
        },
        attributeMapping: { email: "email", email_verified: "email_verified", username: "sub" },
      });
    const vendingClient = new aws.cognito.UserPoolClient("VendingClient", {
      userPoolId: vendingPool.id, generateSecret: true,
      explicitAuthFlows: ["ALLOW_REFRESH_TOKEN_AUTH"],
      tokenValidityUnits: { accessToken: "hours", idToken: "hours", refreshToken: "days" },
      accessTokenValidity: 1, idTokenValidity: 24, refreshTokenValidity: 30, enableTokenRevocation: true,
      preventUserExistenceErrors: "ENABLED", authSessionValidity: 5,
      supportedIdentityProviders: ["Google"],
      allowedOauthFlowsUserPoolClient: true, allowedOauthFlows: ["code"],
      allowedOauthScopes: ["openid", "email", "profile"],
      callbackUrls: ["https://questionnaire.tesserix.app/auth/vending-machine-checklist/callback"],
    }, { dependsOn: [vendingDomain, vendingGoogle] });
    new aws.ssm.Parameter("VendingClientSecret", {
      name: prefix + "/vending/client-secret", type: "SecureString", value: $util.secret(vendingClient.clientSecret),
    });

    // shortcut: we build the Go binaries ourselves, as mark8ly does. SST 4.17's Go runtime runs
    // `go build <rel>` without a leading ./, so a main package below the module root resolves as a
    // stdlib path. Drop this for `runtime: "go"` once SST prefixes the path.
    const { execFileSync } = await import("node:child_process");
    const path = await import("node:path");
    const goBundle = (name: string, pkg: string) => {
      const out = path.join($cli.paths.root, ".sst", "artifacts", "go", name);
      execFileSync("go", ["build", "-trimpath", "-ldflags", "-s -w", "-o", path.join(out, "bootstrap"), pkg], {
        cwd: path.join($cli.paths.root, "../../platform-api"),
        env: { ...process.env, CGO_ENABLED: "0", GOOS: "linux", GOARCH: "arm64" },
        stdio: "inherit",
      });
      return out;
    };
    const goFunction = { runtime: "provided.al2023" as const, handler: "bootstrap", architecture: "arm64" as const };

    // ─── Migrate: database, role and migrations ─────────────────────────
    // Run by `sst deploy` itself, before any app code changes (MigrateRun below).
    // BOOTSTRAP=1 connects as the RDS admin (its managed secret) to create tesserix_admin and the
    // tesserix_app role, then applies the migrations as tesserix_app. Idempotent.
    const migrateSecrets = { TESSERIX_DB_PASSWORD: "db/app-password" };
    const migrateBundle = goBundle("migrate", "./cmd/migrate");
    const migrate = new sst.aws.Function("Migrate", {
      ...goFunction,
      bundle: migrateBundle,
      timeout: "5 minutes",
      vpc,
      layers: [ssmLayer],
      environment: { ...dbEnv, BOOTSTRAP: "1", ADMIN_SECRET_ARN: adminSecretArn, ...asLambdaSsm(migrateSecrets) },
      permissions: [
        ...ssmRead(migrateSecrets),
        { actions: ["secretsmanager:GetSecretValue"], resources: [adminSecretArn] },
      ],
    });
    // Invokes Migrate during the deploy whenever its binary changes (the migrations are embedded
    // in it, so a new migration changes the hash) or db/app-password gets a new version (Migrate
    // sets the role's password from it, so rotating stays "update the parameter, deploy"). Its
    // version only: the value is never read here. A FunctionError fails the resource and so
    // `sst deploy`, and the app functions below depend on this run: they never take new code
    // ahead of the schema. dependsOn the whole component so its role policies are in place first.
    const { createHash } = await import("node:crypto");
    const { readFileSync } = await import("node:fs");
    const migrateRun = new aws.lambda.Invocation(
      "MigrateRun",
      {
        functionName: migrate.name,
        input: "{}",
        triggers: {
          bundle: createHash("sha256").update(readFileSync(path.join(migrateBundle, "bootstrap"))).digest("hex"),
          appPassword: aws.ssm.getParameterOutput({ name: `${prefix}/db/app-password`, withDecryption: false }).version.apply(String),
        },
      },
      { dependsOn: [migrate] },
    );
    // For each app function's `transform.function`. On the inner aws.lambda.Function: Pulumi
    // does not pass a component's dependsOn down to the resources inside it. SST gives that
    // function only `{ parent }` as options, so there is no dependsOn to merge.
    const afterMigrate = (_args: unknown, opts: $util.CustomResourceOptions): undefined => {
      opts.dependsOn = [migrateRun];
    };

    // ─── Console and site (OpenNext on CloudFront) ──────────────────────
    const openNextVersion = "4.2.2"; // 3.x image optimizer breaks on Next >=16.2.6 (sst#6867)

    // The console reads the platform database directly (CRM, audit, catalog), so its server runs
    // in the private subnets with the client group, and reaches Cognito, Stripe and platform-api
    // through the NAT. Deliberately unset: every ZITADEL_* (Cognito replaces it here),
    // AUTH_PROVIDER and NEXT_PUBLIC_WEB_URL (only the Zitadel/legacy paths read them),
    // CONSOLE_RBAC_ENFORCEMENT (kill switch, off = enforced), CONSOLE_ALLOWED_HOSTS,
    // CONSOLE_CALLBACK_RETRY and FEDERATION_* (the console does not federate: platform-api does, once
    // MARK8LY_ADMIN.url is set).
    const consoleSecrets = {
      VENDING_CLIENT_SECRET: "vending/client-secret",
      COGNITO_CLIENT_SECRET: "console/cognito-client-secret",
      SESSION_ENCRYPT_KEY: "console/session-encrypt-key",
      OPERATOR_TOKEN_ENCRYPT_KEY: "console/operator-token-encrypt-key",
      LOGIN_THROTTLE_HASH_KEY: "console/login-throttle-hash-key",
      TESSERIX_DB_PASSWORD: "db/app-password",
      CRM_ERASURE_HASH_KEY: "crm/erasure-hash-key",
      STRIPE_RESTRICTED_READ_KEY_TEST: "stripe/restricted-read-key-test",
      STRIPE_RESTRICTED_READ_KEY_LIVE: "stripe/restricted-read-key-live",
      STRIPE_WRITE_KEY_TEST: "stripe/write-key-test",
      // Dispatches mark8ly's "Development start / stop" workflow (Maintenance page, Development tab).
      GITHUB_DEV_RUNTIME_TOKEN: "github/dev-runtime-token",
      // STRIPE_WRITE_KEY_LIVE is added at cutover (Plan 6): until then this console's database is
      // not the real one, and a live write from it would contradict GKE's record. Without it the
      // live write paths refuse with StripeWriteUnavailableError.
      PLATFORM_API_ORIGIN: platformApiUrlParam,
      COGNITO_CLIENT_ID: "staff/console-client-id",
      CONSOLE_PUBLIC_ORIGIN: "console/url",
      COGNITO_REDIRECT_URI: "console/redirect-uri",
    };
    const consoleSite = new sst.aws.Nextjs("Console", {
      path: "../../apps/console",
      openNextVersion,
      domain: { name: "console.tesserix.app", aliases: ["questionnaire.tesserix.app"], dns: sst.cloudflare.dns() },
      // The server's function URL accepts only this distribution (OAC; a Lambda@Edge function in
      // us-east-1 signs each request, bodies up to 1 MB), so the edge ACL cannot be bypassed.
      protection: "oac-with-edge-signing",
      // OAC re-signs each request to the server function and overwrites `Authorization`.
      // Keep the caller's copy for the CRM connector's key (lib/crm-keys/presented.ts).
      edge: {
        viewerRequest: {
          injection: `if (event.request.headers.host.value === "questionnaire.tesserix.app") {
            var path = event.request.uri;
            if (path === "/") return { statusCode: 302, headers: { location: { value: "/auth/vending-machine-checklist" } } };
            if (["/vending-customers", "/vending-business", "/vending-machine-checklist", "/vending-profit", "/vending-revenue"].indexOf(path) >= 0) {
              return { statusCode: 302, headers: { location: { value: "/auth/vending-machine-checklist?app=" + path.slice(1) } } };
            }
            if (path.indexOf("/auth/vending-machine-checklist") !== 0 && path.indexOf("/_next/") !== 0) return { statusCode: 404 };
          }
          if (event.request.headers.authorization) { event.request.headers["x-forwarded-authorization"] = { value: event.request.headers.authorization.value }; }`,
        },
      },
      vpc,
      server: { architecture: "arm64", layers: [ssmLayer] },
      environment: {
        IDENTITY_PROVIDER: "cognito",
        VENDING_CLIENT_ID: vendingClient.id,
        VENDING_ISSUER: $interpolate`https://cognito-idp.${region}.amazonaws.com/${vendingPool.id}`,
        VENDING_GOOGLE_DOMAIN: `https://${vendingPrefix}.auth.${region}.amazoncognito.com`,
        COGNITO_ISSUER: issuer,
        COGNITO_DOMAIN: managedLoginDomain,
        // Personal CRM keys read their owner's groups live (lib/crm-keys/owner.ts).
        COGNITO_USER_POOL_ID: pool.id,
        // Access tokens from Claude's connector client are accepted at /api/mcp.
        CLAUDE_CONNECTOR_CLIENT_ID: connectorClient.id,
        COST_READER_ROLE_ARN,
        // Per-store cost estimates on mark8ly's Billing page split this account's bill (lib/costs).
        MARK8LY_PRODUCTION_ACCOUNT_ID: MARK8LY_PRODUCTION.account,
        BLOCKED_ACTORS_PARAMETER: BLOCKED_ACTORS,
        PLATFORM_API_SIGV4: "true",
        ...dbEnv,
        ...asLambdaSsm(consoleSecrets),
      },
      permissions: [
        ...ssmRead(consoleSecrets),
        // A personal CRM key acts with its owner's live groups: read-only, this pool only.
        { actions: ["cognito-idp:AdminGetUser", "cognito-idp:AdminListGroupsForUser"], resources: [pool.arn] },
        // The Cloud costs page (apps/console/lib/costs).
        { actions: ["sts:AssumeRole"], resources: [COST_READER_ROLE_ARN] },
        // The Billing page's Cut AI and Offline (apps/console/lib/app-switches).
        blockedActorsAccess,
        { actions: ["sts:AssumeRole"], resources: [CONSOLE_SWITCH_ROLE_ARN] },
      ],
      // The platform account's shared edge ACL (aws-foundation, us-east-1). SST's Cdn takes it
      // as webAclArn (CloudFront's webAclId).
      transform: {
        cdn: (args) => {
          args.webAclArn = sharedWebAcl;
        },
        server: (args) => {
          args.transform = { ...args.transform, function: afterMigrate };
        },
      },
    });

    // consoleSite.url is the custom domain now; the distribution's own URL stays a second Cognito entry.
    const consoleCdnUrl = consoleSite.nodes.cdn!.url;

    // ─── Staff pool console client ──────────────────────────────────────
    // After the console: its callback URLs name the console's CloudFront URL, and the console
    // reads the client id from SSM at runtime (staff/console-client-id), so there is no cycle.
    const client = pool.addClient("StaffConsole", {
      providers: googleSignin ? ["COGNITO", "Google"] : ["COGNITO"],
      // The custom domain and the raw CloudFront URL (kept so testing on it still works).
      callbackUrls: [`${origin}/auth/callback`, $interpolate`${consoleCdnUrl}/auth/callback`],
      transform: {
        client: (args, opts) => {
          // Cognito rejects a client that lists a provider which does not exist yet.
          if (google) opts.dependsOn = [...(Array.isArray(opts.dependsOn) ? opts.dependsOn : []), google];
          args.name = "Console"; // the deployed client's name, kept across the rename below
          args.generateSecret = true;
          // The console's own sign-in (InitiateAuth with SECRET_HASH, server-side
          // only): USER_PASSWORD_AUTH, USER_AUTH for passkeys, plus refresh; the
          // managed-login code flow is unaffected by this list and stays for federated sign-in.
          args.explicitAuthFlows = ["ALLOW_USER_PASSWORD_AUTH", "ALLOW_USER_AUTH", "ALLOW_REFRESH_TOKEN_AUTH"];
          args.allowedOauthFlows = ["code"];
          args.allowedOauthFlowsUserPoolClient = true;
          args.allowedOauthScopes = ["openid", "email", "profile"];
          args.logoutUrls = [`${origin}/login`, $interpolate`${consoleCdnUrl}/login`];
          // 30-day sessions (matching COGNITO_TOKEN_LIFETIME_SECONDS in platform-auth); offboarding
          // is bounded by the console's 5-minute capability revalidation, which refreshes against this.
          args.tokenValidityUnits = { accessToken: "minutes", idToken: "minutes", refreshToken: "days" };
          args.accessTokenValidity = 15;
          args.idTokenValidity = 15;
          args.refreshTokenValidity = 30;
          args.preventUserExistenceErrors = "ENABLED";
          args.enableTokenRevocation = true;
        },
      },
    }, {
      // "StaffConsole", not "Console": SST requires unique top-level names and the console's Nextjs
      // is "Console". The alias keeps the client deployed as "Console" (its id and the secret in
      // console/cognito-client-secret) instead of replacing it; Pulumi carries it to the inner
      // StaffConsoleClient as ConsoleClient, since that name starts with the component's.
      aliases: [{ name: "Console" }],
    });

    new aws.cognito.ManagedLoginBranding(
      "StaffBranding",
      { userPoolId: pool.id, clientId: client.id, useCognitoProvidedValues: true },
      { dependsOn: [domain] },
    );

    // Non-secret outputs as SSM String parameters: sst 4 has no `sst output`, and the invite script
    // and the apps read these. Renaming a parameter breaks those readers.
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

    // The site's own edge ACL: the form endpoints are public and unauthenticated, so they get a
    // per-IP limit that blocks now; the managed groups count first, so false positives show in
    // the sampled requests before any of them is switched to blocking.
    const usEast1 = new aws.Provider("UsEast1", { region: "us-east-1", allowedAccountIds: [account] });
    const visibility = (metricName: string) => ({ cloudwatchMetricsEnabled: true, metricName, sampledRequestsEnabled: true });
    const managedCounting = (name: string, priority: number) => ({
      name,
      priority,
      overrideAction: { count: {} },
      statement: { managedRuleGroupStatement: { vendorName: "AWS", name } },
      visibilityConfig: visibility(name),
    });
    const siteAcl = new aws.wafv2.WebAcl(
      "SiteWebAcl",
      {
        name: `tesserix-site-${stage}`,
        description: "Marketing site: form rate limit, managed rules counting",
        scope: "CLOUDFRONT",
        defaultAction: { allow: {} },
        rules: [
          {
            name: "FormPostsPerIp",
            priority: 0,
            action: { block: {} },
            statement: {
              rateBasedStatement: {
                limit: 100,
                evaluationWindowSec: 300,
                aggregateKeyType: "IP",
                scopeDownStatement: {
                  andStatement: {
                    statements: [
                      {
                        byteMatchStatement: {
                          searchString: "POST",
                          positionalConstraint: "EXACTLY",
                          fieldToMatch: { method: {} },
                          textTransformations: [{ priority: 0, type: "NONE" }],
                        },
                      },
                      {
                        regexMatchStatement: {
                          regexString: "^/api/(contact|waitlist)/?$",
                          fieldToMatch: { uriPath: {} },
                          textTransformations: [{ priority: 0, type: "NONE" }],
                        },
                      },
                    ],
                  },
                },
              },
            },
            visibilityConfig: visibility("FormPostsPerIp"),
          },
          managedCounting("AWSManagedRulesAmazonIpReputationList", 10),
          managedCounting("AWSManagedRulesKnownBadInputsRuleSet", 20),
          managedCounting("AWSManagedRulesCommonRuleSet", 30),
        ],
        visibilityConfig: visibility(`tesserix-site-${stage}`),
      },
      { provider: usEast1 },
    );

    // Outside the VPC: the site reaches nothing private, only platform-api, Turnstile and the CMS.
    // Caching: SST's server cache policy (default TTL 0) honours the origin's no-store, which
    // /api/form-stamp sets, and its origin request policy (Managed-AllViewerExceptHostHeader)
    // forwards the viewer location headers, cloudfront-viewer-address included, which the
    // Turnstile check reads. AWS_REGION is the Lambda runtime's own. TESSERIX_DB_* stay unset:
    // with SITE_WRITES=platform-api the site has no database.
    const turnstileSiteKey = process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY;
    if (!turnstileSiteKey) throw new Error("NEXT_PUBLIC_TURNSTILE_SITE_KEY is not set: the site's forms are built with it (README)");
    const siteSecrets = {
      TURNSTILE_SECRET_KEY: "site/turnstile-secret-key",
      SITE_FORM_SECRET: "site/form-secret",
      CMS_WEBHOOK_SECRET: "site/cms-webhook-secret",
      POSTHOG_KEY: "?site/posthog-key", // optional: analytics only
      PLATFORM_API_ORIGIN: platformApiUrlParam,
      SITE_ORIGIN: "site/url",
    };
    const site = new sst.aws.Nextjs("Site", {
      path: "../../apps/web",
      openNextVersion,
      // GKE served www.tesserix.app as the same site (istio host list), so it is an alias, not a redirect.
      domain: { name: "tesserix.app", aliases: ["www.tesserix.app"], dns: sst.cloudflare.dns() },
      // The server's function URL accepts only this distribution (OAC; a Lambda@Edge function in
      // us-east-1 signs each request, bodies up to 1 MB), so the edge ACL cannot be bypassed.
      protection: "oac-with-edge-signing",
      // ≥ 15 s: Turnstile verification alone can take ~10 s with its one retry.
      server: { architecture: "arm64", layers: [ssmLayer], timeout: "20 seconds" },
      environment: {
        SITE_WRITES: "platform-api",
        // The CMS's public host: the in-cluster URL GKE uses is not reachable from AWS.
        CMS_URL: "https://cms.tesserix.app",
        POSTHOG_HOST: "https://eu.i.posthog.com",
        NEXT_PUBLIC_TURNSTILE_SITE_KEY: turnstileSiteKey, // build time
        ...asLambdaSsm(siteSecrets),
      },
      permissions: ssmRead(siteSecrets),
      transform: {
        cdn: (args) => {
          args.webAclArn = siteAcl.arn;
        },
        server: (args) => {
          args.transform = { ...args.transform, function: afterMigrate };
        },
      },
    });

    // The nightly plan-catalog parity check, as on GKE (02:15 UTC). Retries off: a retry writes
    // a second row for the same day. Its role is a read-only platform-api service (entitlements).
    const paritySecrets = {
      TESSERIX_DB_PASSWORD: "db/app-password",
      STRIPE_RESTRICTED_READ_KEY_TEST: "stripe/restricted-read-key-test",
      STRIPE_RESTRICTED_READ_KEY_LIVE: "stripe/restricted-read-key-live",
      PLATFORM_API_ORIGIN: platformApiUrlParam,
    };
    const parity = new sst.aws.Function("ParityCheck", {
      handler: "../../apps/console/scripts/parity-lambda.handler",
      runtime: "nodejs22.x",
      architecture: "arm64",
      timeout: "5 minutes",
      retries: 0,
      vpc,
      layers: [ssmLayer],
      // server-only resolves to its empty build under react-server, as in the console's build:cron.
      nodejs: { esbuild: { conditions: ["react-server"], external: ["pg-native"] } },
      environment: { NODE_ENV: "production", PLATFORM_API_SIGV4: "true", ...dbEnv, ...asLambdaSsm(paritySecrets) },
      permissions: ssmRead(paritySecrets),
      transform: { function: afterMigrate },
    });
    // Support chat timeouts and 30-day retention. Readers also sweep lazily; this guarantees the purge when nobody is
    // watching. It connects to the database directly (like Migrate), so it needs no platform-api invoke grant.
    const chatSweepSecrets = { TESSERIX_DB_PASSWORD: "db/app-password" };
    const chatSweep = new sst.aws.Function("ChatSweep", {
      ...goFunction,
      bundle: goBundle("chatsweep", "./cmd/chatsweep"),
      memory: "256 MB",
      timeout: "1 minute",
      retries: 0,
      vpc,
      layers: [ssmLayer],
      environment: { APP_ENV: "production", ...dbEnv, ...asLambdaSsm(chatSweepSecrets) },
      permissions: ssmRead(chatSweepSecrets),
      transform: { function: afterMigrate },
    });
    new sst.aws.Cron("ChatSweepSchedule", { schedule: "rate(5 minutes)", function: chatSweep.arn });

    // Copies the AI gateway's request log and agent registry into the console ledger (35-day retention).
    // Both databases share this server; read access is a grant owned by aws-foundation.
    const aiUsageSecrets = { TESSERIX_DB_PASSWORD: "db/app-password" };
    const aiUsageCollect = new sst.aws.Function("AiUsageCollect", {
      ...goFunction,
      bundle: goBundle("aiusagecollect", "./cmd/aiusagecollect"),
      memory: "256 MB",
      timeout: "5 minutes",
      retries: 0,
      vpc,
      layers: [ssmLayer],
      environment: { APP_ENV: "production", BLOCKED_ACTORS_PARAMETER: BLOCKED_ACTORS, ...dbEnv, ...asLambdaSsm(aiUsageSecrets) },
      // The monthly AI cap cuts an app through the gateway's denylist (aiusage capcheck).
      permissions: [...ssmRead(aiUsageSecrets), blockedActorsAccess],
      transform: { function: afterMigrate },
    });
    new sst.aws.Cron("AiUsageCollectSchedule", { schedule: "rate(15 minutes)", function: aiUsageCollect.arn });

    // The entitlement pass asks mark8ly through platform-api, which reaches mark8ly only when
    // federation is on (MARK8LY_ADMIN.url filled in after mark8ly's production deploy); enabled
    // before that, every night would record a failed day. So it follows the same switch.
    new sst.aws.Cron("ParityCheckSchedule", { schedule: "cron(15 2 * * ? *)", function: parity.arn, enabled: federation });

    // ─── platform-api (Lambda, IAM-only function URL) ───────────────────
    // SECURITY: platform-api identifies callers from the request-context header the Lambda Web
    // Adapter builds from the invoke event (platform-auth iam.go). That is trustworthy only while
    // the URL is AWS_IAM, every lambda:InvokeFunction grant is held to lambda:InvokedViaFunctionUrl,
    // and nothing else can invoke the function: a principal with a plain InvokeFunction could hand
    // the Invoke API a made-up function-URL event naming any configured role. So: no event sources,
    // and the only grants are the three identity policies below (console, site and parity roles)
    // plus mark8ly production's three roles in the resource policy, each held to the same two
    // conditions. mark8ly's grants are resource-policy ones because its roles are in another account.
    const roleArn = (fn: $util.Input<sst.aws.Function>) => $util.output(fn).apply((f) => f.nodes.role.arn);
    const consoleRole = roleArn(consoleSite.nodes.server!);
    const siteRole = roleArn(site.nodes.server!);
    const parityRole = parity.nodes.role.arn;
    // What each mark8ly role reads lives in iam.ts (MARK8LY_CALLERS), where iam.test.ts pins it.
    const mark8lyCallers = MARK8LY_CALLERS;
    // Support chat files. Private and encrypted; objects expire a day after the 30-day chat retention. Browsers PUT with
    // presigned URLs (CORS below). GuardDuty tags every object clean or infected; platform-api serves only clean ones.
    const chatFiles = new aws.s3.BucketV2("ChatFiles", { forceDestroy: false });
    new aws.s3.BucketPublicAccessBlock("ChatFilesPublicBlock", {
      bucket: chatFiles.id, blockPublicAcls: true, blockPublicPolicy: true, ignorePublicAcls: true, restrictPublicBuckets: true,
    });
    // Versioned so a verdict is tied to the exact bytes scanned: an overwrite through a live presigned PUT is a new, unserved version.
    const chatFilesVersioning = new aws.s3.BucketVersioningV2("ChatFilesVersioning", {
      bucket: chatFiles.id, versioningConfiguration: { status: "Enabled" },
    });
    new aws.s3.BucketServerSideEncryptionConfigurationV2("ChatFilesEncryption", {
      bucket: chatFiles.id, rules: [{ applyServerSideEncryptionByDefault: { sseAlgorithm: "AES256" } }],
    });
    new aws.s3.BucketLifecycleConfigurationV2("ChatFilesLifecycle", {
      bucket: chatFiles.id,
      rules: [{
        id: "expire-chat-files", status: "Enabled", filter: { prefix: "chat/" }, expiration: { days: 31 },
        noncurrentVersionExpiration: { noncurrentDays: 1 },
        abortIncompleteMultipartUpload: { daysAfterInitiation: 1 },
      }],
    }, { dependsOn: [chatFilesVersioning] });
    new aws.s3.BucketCorsConfigurationV2("ChatFilesCors", {
      bucket: chatFiles.id,
      corsRules: [{
        allowedMethods: ["PUT"], allowedHeaders: ["content-type", "content-length", "x-amz-*"], maxAgeSeconds: 600,
        allowedOrigins: ["https://console.tesserix.app", "https://*-admin.mark8ly.com", "https://*-admin.dev.mark8ly.com", "https://admin.mark8ly.com", "https://admin.dev.mark8ly.com"],
      }],
    });
    new aws.s3.BucketPolicy("ChatFilesTls", {
      bucket: chatFiles.id,
      policy: chatFiles.arn.apply((arn) => JSON.stringify({
        Version: "2012-10-17",
        Statement: [{ Sid: "DenyInsecureTransport", Effect: "Deny", Principal: "*", Action: "s3:*", Resource: [arn, `${arn}/*`], Condition: { Bool: { "aws:SecureTransport": "false" } } }],
      })),
    });
    const scanRole = new aws.iam.Role("ChatFilesScanRole", {
      assumeRolePolicy: JSON.stringify({
        Version: "2012-10-17",
        Statement: [{ Effect: "Allow", Principal: { Service: "malware-protection-plan.guardduty.amazonaws.com" }, Action: "sts:AssumeRole" }],
      }),
    });
    const callerAccount = aws.getCallerIdentityOutput().accountId;
    new aws.iam.RolePolicy("ChatFilesScanPolicy", {
      role: scanRole.id,
      policy: $util.all([chatFiles.arn, callerAccount]).apply(([arn, account]) => JSON.stringify({
        Version: "2012-10-17",
        Statement: [
          { Sid: "ManageScanRule", Effect: "Allow", Action: ["events:PutRule", "events:DeleteRule", "events:PutTargets", "events:RemoveTargets"],
            Resource: `arn:aws:events:${region}:${account}:rule/DO-NOT-DELETE-AmazonGuardDutyMalwareProtectionS3*`,
            Condition: { StringLike: { "events:ManagedBy": "malware-protection-plan.guardduty.amazonaws.com" } } },
          { Sid: "ReadScanRule", Effect: "Allow", Action: ["events:DescribeRule", "events:ListTargetsByRule"],
            Resource: `arn:aws:events:${region}:${account}:rule/DO-NOT-DELETE-AmazonGuardDutyMalwareProtectionS3*` },
          { Sid: "TagAfterScan", Effect: "Allow", Action: ["s3:PutObjectTagging", "s3:GetObjectTagging", "s3:PutObjectVersionTagging", "s3:GetObjectVersionTagging"], Resource: `${arn}/*` },
          { Sid: "EnableEvents", Effect: "Allow", Action: ["s3:PutBucketNotification", "s3:GetBucketNotification", "s3:ListBucket"], Resource: arn },
          { Sid: "ValidationObject", Effect: "Allow", Action: "s3:PutObject", Resource: `${arn}/malware-protection-resource-validation-object` },
          { Sid: "ReadToScan", Effect: "Allow", Action: ["s3:GetObject", "s3:GetObjectVersion"], Resource: `${arn}/*` },
        ],
      })),
    });
    new aws.guardduty.MalwareProtectionPlan("ChatFilesScan", {
      role: scanRole.arn,
      protectedResource: { s3Bucket: { bucketName: chatFiles.bucket } },
      actions: [{ taggings: [{ status: "ENABLED" }] }],
    }, { dependsOn: [scanRole] });

    const apiSecrets = { TESSERIX_DB_PASSWORD: "db/app-password", CRM_ERASURE_HASH_KEY: "crm/erasure-hash-key" };
    const platformApi = new sst.aws.Function("PlatformApi", {
      ...goFunction,
      // Pinned: mark8ly's roles are granted on this exact ARN from another account.
      name: "tesserix-platform-api",
      bundle: goBundle("platform-api", "./cmd/server"),
      memory: "512 MB",
      timeout: "30 seconds",
      vpc,
      // The Lambda Web Adapter runs the Go server unchanged; the extension serves SSM_ENV.
      layers: [`arn:aws:lambda:${region}:753240598075:layer:LambdaAdapterLayerArm64:30`, ssmLayer],
      url: { authorization: "iam", cors: false },
      environment: {
        PORT: "8080",
        AWS_LWA_PORT: "8080",
        AWS_LWA_READINESS_CHECK_PATH: "/health",
        APP_ENV: "production",
        PLATFORM_API_AUTH_ENABLED: "true",
        ...dbEnv,
        ...federationEnv(MARK8LY_ADMIN.url, ROAMIE_ADMIN.url),
        MARK8LY_DEVELOPMENT_ASSISTANCE_URL: `${DEVELOPMENT_ASSISTANCE.url}/api/v1/platform`,
        COGNITO_ISSUER: issuer,
        COGNITO_CONSOLE_CLIENT_ID: client.id,
        // mark8ly's subjects are its roles in IAM_PRINCIPALS, so it needs no _SUBJECTS list.
        PRODUCT_SCOPE_PRODUCTS: "mark8ly",
        // mark8ly's development-account roles: development chats and development maintenance.
        DEVELOPMENT_SUBJECTS: developmentSubjects(),
        SUPPORT_CHAT_ATTACHMENTS_BUCKET: chatFiles.bucket,
        IAM_PRINCIPALS: $util.all([consoleRole, siteRole, parityRole]).apply(([c, s, p]) =>
          iamPrincipals([
            [c, { kind: "operator-proxy" }],
            [s, { kind: "service", capabilities: ["site-intake"] }],
            [p, { kind: "service", capabilities: ["read-entitlements"] }],
            ...mark8lyCallers.map(([arn, capabilities]): [string, IamPrincipal] => [arn, { kind: "service", capabilities, product: "mark8ly" }]),
          ]),
        ),
        ...asLambdaSsm(apiSecrets),
      },
      permissions: [
        ...ssmRead(apiSecrets),
        { actions: ["s3:PutObject", "s3:GetObject", "s3:GetObjectVersion", "s3:GetObjectTagging", "s3:GetObjectVersionTagging", "s3:DeleteObject"], resources: [$util.interpolate`${chatFiles.arn}/chat/*`] },
        { actions: ["s3:ListBucket"], resources: [chatFiles.arn] },
      ],
      // Role name pinned: mark8ly's account grants it by ARN. Changing it replaces the role.
      transform: { function: afterMigrate, role: (args) => { args.name = PLATFORM_API_ROLE_ARN.split("/").pop()!; } },
    });
    // Separate policies rather than the callers' `permissions`: those are inline on roles that
    // IAM_PRINCIPALS (on this function) already depends on.
    for (const [name, role] of [["Console", consoleRole], ["Site", siteRole], ["ParityCheck", parityRole]] as const) {
      new aws.iam.RolePolicy(`${name}InvokesPlatformApi`, {
        role: role.apply((arn) => arn.split("/").pop()!),
        policy: platformApi.arn.apply(invokeUrlPolicy),
      });
    }
    // No gate on the grant itself: invoke rights on one pinned ARN are inert until that function
    // exists, and mark8ly's resource policy (its side) is what actually admits this role.
    new aws.iam.RolePolicy("PlatformApiInvokesMark8lyAdmin", {
      role: platformApi.nodes.role.name,
      policy: invokeUrlPolicy(MARK8LY_ADMIN.functionArn),
    });
    new aws.iam.RolePolicy("PlatformApiInvokesRoamieAdmin", {
      role: platformApi.nodes.role.name,
      policy: invokeUrlPolicy(ROAMIE_ADMIN.functionArn),
    });
    new aws.iam.RolePolicy("PlatformApiInvokesDevelopmentAssistance", {
      role: platformApi.nodes.role.name,
      policy: invokeUrlPolicy(DEVELOPMENT_ASSISTANCE.functionArn),
    });
    const roleKey = (arn: string) => arn.split("/").pop()!.replace(/(^|-)(\w)/g, (_, _d, c: string) => c.toUpperCase());
    for (const [arn] of mark8lyCallers) {
      for (const grant of crossAccountUrlGrants(arn)) {
        new aws.lambda.Permission(`${roleKey(arn)}${grant.action === "lambda:InvokeFunctionUrl" ? "Url" : "Invoke"}`, {
          function: platformApi.name,
          ...grant,
        });
      }
    }

    // ─── Event bus: mark8ly production publishes here ───────────────────
    const bus = new aws.cloudwatch.EventBus("EventBus", { name: "tesserix-platform" });
    new aws.cloudwatch.EventBusPolicy("EventBusPolicy", {
      eventBusName: bus.name,
      policy: bus.arn.apply((arn) =>
        JSON.stringify({
          Version: "2012-10-17",
          Statement: [
            {
              Sid: "Mark8lyProductionPuts",
              Effect: "Allow",
              Principal: { AWS: "arn:aws:iam::838547582458:root" },
              Action: "events:PutEvents",
              Resource: arn,
            },
          ],
        }),
      ),
    });

    // Non-secret outputs, as SSM String parameters like the staff ones. The apps read
    // platform-api/url at runtime; migrate/function-name is for a manual re-run (README).
    const platformApiUrl = platformApi.url.apply((u) => u.replace(/\/$/, ""));
    const platformOutputs: Record<string, $util.Input<string>> = {
      [platformApiUrlParam]: platformApiUrl,
      "console/url": consoleSite.url,
      "site/url": site.url,
      "event-bus/arn": bus.arn,
      "console/redirect-uri": $interpolate`${consoleSite.url}/auth/callback`,
      "migrate/function-name": migrate.name,
    };
    for (const [key, value] of Object.entries(platformOutputs)) {
      new aws.ssm.Parameter(`${key.replace(/(^|[-/])(\w)/g, (_, __, c: string) => c.toUpperCase())}Param`, {
        name: `${prefix}/${key}`,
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
      platformApi: platformApiUrl,
      console: consoleSite.url,
      site: site.url,
      eventBus: bus.arn,
      migrate: migrate.name,
    };
  },
});
