import {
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
    if (!sub || !email) throw reject();

    // shortcut: Cognito filters are case-sensitive, so this finds users invited with a lowercase
    // email (the invite script's form); results are re-checked case-insensitively below.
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
