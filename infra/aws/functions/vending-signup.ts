import type { PreSignUpTriggerHandler } from "aws-lambda";

export const handler: PreSignUpTriggerHandler = async event => {
  const { email, email_verified: verified } = event.request.userAttributes;
  if (!email || !process.env.VENDING_OPERATORS?.split(",").includes(email.toLowerCase())) throw new Error("Access denied");
  if (event.triggerSource === "PreSignUp_AdminCreateUser") return event;
  if (event.triggerSource !== "PreSignUp_ExternalProvider" ||
      !/^google_.+/i.test(event.userName) || verified !== "true") throw new Error("Access denied");
  event.response.autoConfirmUser = true;
  return event;
};
