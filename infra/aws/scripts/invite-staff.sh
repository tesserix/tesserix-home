#!/usr/bin/env bash
# Invite a Tesserix staff member to the Cognito staff pool.
#   invite-staff.sh <dev|production> <email> [--super-admin] [--pool-id <id>]
# Cognito emails a temporary password; there is no password argument by design.
set -euo pipefail

usage() { echo "usage: $0 <dev|production> <email> [--super-admin] [--pool-id <id>]" >&2; exit 2; }

[ $# -ge 2 ] || usage
stage=$1 email=$2
shift 2
case "$stage" in dev | production) ;; *) echo "unknown stage: $stage (use dev or production)" >&2; exit 2 ;; esac
case "$email" in -*) echo "not an email address: $email" >&2; exit 2 ;; esac
case "$email" in *?@?*.?*) ;; *) echo "not an email address: $email" >&2; exit 2 ;; esac
# Lowercase so the Google sign-in lookup (lowercased email) always finds the user.
email=$(printf '%s' "$email" | tr '[:upper:]' '[:lower:]')

super_admin=false pool_id=""
while [ $# -gt 0 ]; do
  case "$1" in
    --super-admin) super_admin=true ;;
    --pool-id) [ $# -ge 2 ] || usage; pool_id=$2; shift ;;
    *) usage ;;
  esac
  shift
done

if [ -z "$pool_id" ]; then
  pool_id=$(aws ssm get-parameter --name "/tesserix-platform/$stage/staff/pool-id" \
    --query Parameter.Value --output text)
fi
[ -n "$pool_id" ] || { echo "could not determine the pool id" >&2; exit 1; }

echo "Stage:       $stage"
echo "Pool:        $pool_id"
echo "Email:       $email"
echo "Super admin: $super_admin"
[ -t 0 ] || { echo "needs an interactive terminal for the confirmation" >&2; exit 1; }
read -r -p "Invite this user? [y/N] " answer
case "$answer" in y | Y) ;; *) echo "aborted"; exit 1 ;; esac

aws cognito-idp admin-create-user \
  --user-pool-id "$pool_id" \
  --username "$email" \
  --user-attributes "Name=email,Value=$email" "Name=email_verified,Value=true" \
  --desired-delivery-mediums EMAIL

if [ "$super_admin" = true ]; then
  aws cognito-idp admin-add-user-to-group \
    --user-pool-id "$pool_id" --username "$email" --group-name super-admin
fi
echo "Invited $email."
