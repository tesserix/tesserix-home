import {
  AdminGetUserCommand,
  AdminLinkProviderForUserCommand,
  CognitoIdentityProviderClient,
  ListUsersCommand,
} from "@aws-sdk/client-cognito-identity-provider";
import type { PreSignUpTriggerEvent } from "aws-lambda";

// Google sign-in is allowed only for staff who already exist and finished their first sign-in
// (status CONFIRMED). We link the Google identity to that native user and reject every other
// Google sign-up. Admin-created users pass through (the pool is invite-only).
const reject = () => new Error("Not invited");
const GOOGLE_PREFIX = /^google_/i; // Cognito names federated users "<Provider>_<sub>"

// Values in a ListUsers filter are double-quoted; escape so an email cannot alter the filter.
const filterValue = (s: string) => s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');

export const makeHandler =
  (client: Pick<CognitoIdentityProviderClient, "send">) =>
  async (event: PreSignUpTriggerEvent): Promise<PreSignUpTriggerEvent> => {
    if (event.triggerSource !== "PreSignUp_ExternalProvider") return event;

    const sub = GOOGLE_PREFIX.test(event.userName) ? event.userName.replace(GOOGLE_PREFIX, "") : "";
    const email = event.request.userAttributes?.email?.toLowerCase();
    // Only a Google-verified email may claim a staff address (else anyone could link in).
    const verified = String(event.request.userAttributes?.email_verified).toLowerCase() === "true";
    if (!sub || !email || !verified) throw reject();

    // Cognito filters are case-sensitive; the invite script lowercases emails, so query lowercased.
    const { Users = [] } = await client.send(
      new ListUsersCommand({ UserPoolId: event.userPoolId, Filter: `email = "${filterValue(email)}"`, Limit: 2 }),
    );
    const matches = Users.filter((u) =>
      u.Attributes?.some((a) => a.Name === "email" && a.Value?.toLowerCase() === email),
    );
    const [native] = matches;
    if (matches.length !== 1 || native.UserStatus !== "CONFIRMED" || native.Enabled === false || !native.Username) {
      throw reject();
    }

    // First sign-in done means TOTP enrolled; Google skips TOTP, so require it before linking.
    const { UserMFASettingList = [] } = await client.send(
      new AdminGetUserCommand({ UserPoolId: event.userPoolId, Username: native.Username }),
    );
    if (!UserMFASettingList.includes("SOFTWARE_TOKEN_MFA")) throw reject();

    await client.send(
      new AdminLinkProviderForUserCommand({
        UserPoolId: event.userPoolId,
        DestinationUser: { ProviderName: "Cognito", ProviderAttributeValue: native.Username },
        SourceUser: { ProviderName: "Google", ProviderAttributeName: "Cognito_Subject", ProviderAttributeValue: sub },
      }),
    );
    // Throwing is the documented way to stop Cognito creating a second (Google-only) user next to
    // the one we just linked; the user's next Google sign-in resolves to the linked native user.
    throw new Error("linked");
  };

export const handler = makeHandler(new CognitoIdentityProviderClient({}));
