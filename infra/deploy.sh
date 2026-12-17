#!/usr/bin/env bash
# =============================================================================
# Provision one environment with Bicep (IaC) and wire it into GitHub Actions.
# Run from the repository root in Azure Cloud Shell (Bash):
#
#   export AUTH0_M2M_CLIENT_SECRET='<secret from Auth0>'
#   bash infra/deploy.sh test          # or: staging | prod
#
# What it does:
#   1. creates resource group rg-cdl-<env> and deploys infra/main.bicep
#   2. enables the static website on the frontend storage account
#   3. seeds Cosmos DB with demo devices (idempotent)
#   4. if the GitHub CLI is signed in (gh auth login), creates the GitHub
#      environment and stores its variables + secrets (staging/production get
#      a required reviewer => gated deployments)
# =============================================================================
set -euo pipefail

ENV="${1:?usage: infra/deploy.sh <test|staging|prod>}"
case "$ENV" in test) GH_ENV=test ;; staging) GH_ENV=staging ;; prod) GH_ENV=production ;; *) echo "bad env"; exit 2 ;; esac
RG="rg-cdl-$ENV"
LOCATION="${LOCATION:-uaenorth}"
REPO="${GITHUB_REPO:-ttalavv/campus-device-loan}"
SPA_CLIENT_ID="${AUTH0_SPA_CLIENT_ID:-itRCBS1silxRLT6J9QgEES6zyspI9F5M}"
: "${AUTH0_M2M_CLIENT_SECRET:?export AUTH0_M2M_CLIENT_SECRET first}"

echo "==> [1/4] Bicep deployment of $ENV into $RG ($LOCATION)"
# Azure Communication Services (real notification emails) needs its provider registered once
az provider register --namespace Microsoft.Communication --wait -o none
az group create -n "$RG" -l "$LOCATION" -o none
az deployment group create -g "$RG" -n "cdl-$ENV" -p "infra/env/$ENV.bicepparam" -o none
out() { az deployment group show -g "$RG" -n "cdl-$ENV" --query "properties.outputs.$1.value" -o tsv; }
CAT_APP=$(out catalogueAppName); LOANS_APP=$(out loansAppName)
CAT_URL=$(out catalogueUrl); LOANS_URL=$(out loansUrl)
WEB_URL=$(out frontendUrl); WEB_ACCOUNT=$(out webStorageAccountName)
COSMOS=$(out cosmosAccountName); COSMOS_ENDPOINT=$(out cosmosEndpoint)
echo "    notification emails are sent from: $(out emailSenderAddress)"

echo "==> [2/4] Enable static website on $WEB_ACCOUNT"
WEB_KEY=$(az storage account keys list -g "$RG" -n "$WEB_ACCOUNT" --query "[0].value" -o tsv)
az storage blob service-properties update --account-name "$WEB_ACCOUNT" --account-key "$WEB_KEY" \
  --static-website --index-document index.html --404-document index.html -o none

echo "==> [3/4] Seed Cosmos DB ($COSMOS)"
[ -d node_modules ] || npm ci --no-audit --no-fund --loglevel=error
COSMOS_ENDPOINT="$COSMOS_ENDPOINT" \
COSMOS_KEY=$(az cosmosdb keys list -g "$RG" -n "$COSMOS" --query primaryMasterKey -o tsv) \
  npx tsx scripts/seed.ts

if gh auth status >/dev/null 2>&1; then
  echo "==> [4/4] Configure GitHub environment '$GH_ENV' in $REPO"
  if [ "$GH_ENV" = "test" ]; then
    gh api -X PUT "repos/$REPO/environments/$GH_ENV" --silent
  else
    ME=$(gh api user --jq .id)
    gh api -X PUT "repos/$REPO/environments/$GH_ENV" --silent \
      --input - <<<"{\"reviewers\":[{\"type\":\"User\",\"id\":$ME}]}"
  fi
  setvar() { gh variable set "$1" --env "$GH_ENV" -R "$REPO" --body "$2"; }
  setvar CATALOGUE_APP_NAME "$CAT_APP"
  setvar LOANS_APP_NAME "$LOANS_APP"
  setvar CATALOGUE_URL "$CAT_URL"
  setvar LOANS_URL "$LOANS_URL"
  setvar FRONTEND_URL "$WEB_URL"
  setvar WEB_STORAGE_ACCOUNT "$WEB_ACCOUNT"
  setvar AUTH0_DOMAIN "dev-e6so34eh1ynlnqqr.us.auth0.com"
  setvar AUTH0_AUDIENCE "https://cdl-api"
  setvar AUTH0_SPA_CLIENT_ID "$SPA_CLIENT_ID"
  # Secrets are piped straight from Azure into GitHub - never printed.
  az functionapp deployment list-publishing-profiles -g "$RG" -n "$CAT_APP" --xml \
    | gh secret set CATALOGUE_PUBLISH_PROFILE --env "$GH_ENV" -R "$REPO"
  az functionapp deployment list-publishing-profiles -g "$RG" -n "$LOANS_APP" --xml \
    | gh secret set LOANS_PUBLISH_PROFILE --env "$GH_ENV" -R "$REPO"
  printf '%s' "$WEB_KEY" | gh secret set WEB_STORAGE_KEY --env "$GH_ENV" -R "$REPO"
else
  echo "==> [4/4] skipped: run 'gh auth login' to let this script configure GitHub"
fi

echo
echo "Done: $ENV"
echo "  Frontend : $WEB_URL"
echo "  Catalogue: $CAT_URL"
echo "  Loans    : $LOANS_URL"
