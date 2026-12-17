#!/bin/bash
set -e

# Default Values
PROJECT_ID=$(gcloud config get-value project)
SERVICE_NAME="prism"
SITE_NAME=""
GA_TRACKING_ID="G-9V2H96477R"
REGION="us-central1"
MIN_INSTANCES=""
MAX_INSTANCES=""
CONCURRENCY=""
GITHUB_CLIENT_ID="${GITHUB_CLIENT_ID:-}"
GITHUB_CLIENT_SECRET="${GITHUB_CLIENT_SECRET:-}"
PRISM_CLI_TOKEN_SECRET="${PRISM_CLI_TOKEN_SECRET:-}"
PRISM_CLI_TOKEN_TTL_SECONDS="${PRISM_CLI_TOKEN_TTL_SECONDS:-}"
PRISM_CLI_ADMIN_TOKEN_TTL_SECONDS="${PRISM_CLI_ADMIN_TOKEN_TTL_SECONDS:-}"
PRISM_CLI_DEVICE_FLOW_ENABLED="${PRISM_CLI_DEVICE_FLOW_ENABLED:-}"
PRISM_CLI_TOKEN_MIN_IAT="${PRISM_CLI_TOKEN_MIN_IAT:-}"
ALLOW_UNAUTHENTICATED="true"
PUBLIC_URL=""
COMMIT_SHA="${COMMIT_SHA:-}"
RESULTS_STORE_BUCKET="${RESULTS_STORE_BUCKET:-llm-d-benchmarks}"
# Which Prism this deployment is (src/config/site.js). Only llm-d's public
# deployment sets PRISM_BRAND=llm-d; every other Prism shows its own mark.
# The app itself falls back to llm-d's logo when nothing is set (dev server,
# forks), but a deploy always says which brand it is.
PRISM_INSTANCE="public"
PRISM_BRAND="prism"
PRISM_PINNED_REPORTS=""
# Optional GitHub org whose admins approve results here. Empty: llm-d Prism
# (PRISM_BRAND=llm-d) trusts the llm-d org; every other Prism uses only its
# own allowlists in the IAM bucket (server/oauth.ts, server/iam.ts).
PRISM_GITHUB_ADMIN_ORG=""

# Helper function to print usage
usage() {
  echo "Usage: $0 [options]"
  echo "Options:"
  echo "  -f, --config <FILE>           Configuration file (default: .deploy_config)"
  echo "  -p, --project <PROJECT_ID>    GCP Project ID (default: current gcloud project)"
  echo "  -s, --service <SERVICE_NAME>  Cloud Run Service Name (default: 'prism')"
  echo "  -n, --name <TEXT>             Site Name (e.g. 'Internal')"
  echo "  -g, --ga-id <ID>              Google Analytics Tracking ID (e.g. 'G-XXXX')"
  echo "  -c, --contact <URL>           Contact Us URL/Email"
  echo "  -giq, --giq-projects <IDS>    Comma-separated list of GIQ project IDs"
  echo "  -rsb, --results-store-bucket <NAME> Bucket name for the Results Store (default: 'llm-d-benchmarks')"
  echo "  -b, --gcs-buckets <NAMES>     Comma-separated list of GCS buckets"
  echo "  -k, --commit <SHA>            Git commit SHA to label the deployment with"
  echo "  --instance <internal|public>  Who can get in and how results rank (default: public)"
  echo "  --brand <llm-d|prism>         Logo: only llm-d's public Prism uses llm-d (default: prism)"
  echo "  --pinned-reports \"<IDS>\"      Space-separated report ids pinned to Home, in order"
  echo "  --github-admin-org <ORG>      GitHub org whose admins approve here (default: llm-d on llm-d Prism, none elsewhere)"
  echo "  --[no-]allow-unauthenticated Control whether the service is publicly accessible"
  echo "  -h, --help                    Show this help message"
  exit 1
}

# Config Persistence
CONFIG_FILE=".deploy_config"

# First pass to find config file
for ((i=1; i<=$#; i++)); do
    arg="${!i}"
    next=$((i+1))
    if [[ "$arg" == "-f" ]] || [[ "$arg" == "--config" ]]; then
        CONFIG_FILE="${!next}"
    fi
done

if [ ! -f "$CONFIG_FILE" ]; then
    echo "Error: Configuration file '$CONFIG_FILE' not found." >&2
    exit 1
fi

echo "Loading defaults from $CONFIG_FILE..."
# Use a subshell to avoid polluting current shell if config has bad syntax
source "$CONFIG_FILE"

# Parse all arguments (overrides loaded defaults)
while [[ "$#" -gt 0 ]]; do
    case $1 in
        -f|--config) CONFIG_FILE="$2"; shift ;;
        -p|--project) PROJECT_ID="$2"; shift ;;
        -s|--service) SERVICE_NAME="$2"; shift ;;
        -n|--name) SITE_NAME="$2"; shift ;;
        -g|--ga-id) GA_TRACKING_ID="$2"; shift ;;
        -c|--contact) CONTACT_US_URL="$2"; shift ;;
        -giq|--giq-projects) GIQ_PROJECTS="$2"; shift ;;
        -rsb|--results-store-bucket) RESULTS_STORE_BUCKET="$2"; shift ;;
        -b|--gcs-buckets) GCS_BUCKETS="$2"; shift ;;
        -u|--public-url) PUBLIC_URL="$2"; shift ;;
        -k|--commit) COMMIT_SHA="$2"; shift ;;
        --instance) PRISM_INSTANCE="$2"; shift ;;
        --brand) PRISM_BRAND="$2"; shift ;;
        --pinned-reports) PRISM_PINNED_REPORTS="$2"; shift ;;
        --github-admin-org) PRISM_GITHUB_ADMIN_ORG="$2"; shift ;;
        --no-allow-unauthenticated) ALLOW_UNAUTHENTICATED="false" ;;
        --allow-unauthenticated) ALLOW_UNAUTHENTICATED="true" ;;
        -h|--help) usage ;;
        *) echo "Unknown parameter passed: $1"; usage ;;
    esac
    shift
done

# Auto-detect commit SHA from git if not explicitly passed
if [ -z "$COMMIT_SHA" ]; then
    COMMIT_SHA=$(git rev-parse HEAD || echo "")
fi

# Auto-detect git describe tag if available (captures -dirty)
GIT_DESCRIBE=$(git describe --always --dirty 2>/dev/null || echo "")

# Which Prism this is: refuse values the app would silently ignore.
case "$PRISM_INSTANCE" in
    internal|public) ;;
    *) echo "Error: --instance must be 'internal' or 'public' (got '$PRISM_INSTANCE')." >&2; exit 1 ;;
esac
case "$PRISM_BRAND" in
    llm-d|prism) ;;
    *) echo "Error: --brand must be 'llm-d' or 'prism' (got '$PRISM_BRAND')." >&2; exit 1 ;;
esac
# A GitHub org name (it travels inside --update-env-vars, which splits on commas).
if [ -n "$PRISM_GITHUB_ADMIN_ORG" ] && ! [[ "$PRISM_GITHUB_ADMIN_ORG" =~ ^[A-Za-z0-9-]+$ ]]; then
    echo "Error: --github-admin-org must be a GitHub organization name (got '$PRISM_GITHUB_ADMIN_ORG')." >&2
    exit 1
fi
# gcloud --update-env-vars splits on commas, so pinned ids travel space-separated.
PRISM_PINNED_REPORTS="${PRISM_PINNED_REPORTS//,/ }"

# Auto-detect API Key from .env.local if not set
if [ -z "$GOOGLE_API_KEY" ] && [ -f ".env.local" ]; then
    echo "Attempting to extract API Key from .env.local..."
    # Extract value, handling potential quotes
    DETECTED_KEY=$(grep "REACT_APP_GOOGLE_API_KEY" .env.local | cut -d '=' -f2 | tr -d '"' | tr -d "'" | tr -d ' ')
    if [ ! -z "$DETECTED_KEY" ]; then
        echo "Found API Key in .env.local"
        GOOGLE_API_KEY=$DETECTED_KEY
    fi
fi

# Save current config
echo "Saving configuration to $CONFIG_FILE..."
cat > "$CONFIG_FILE" <<EOL
PROJECT_ID="$PROJECT_ID"
SERVICE_NAME="$SERVICE_NAME"
SITE_NAME="$SITE_NAME"
GA_TRACKING_ID="$GA_TRACKING_ID"
REGION="$REGION"
CONTACT_US_URL="$CONTACT_US_URL"
GIQ_PROJECTS="${GIQ_PROJECTS:-$PROJECT_ID}"
RESULTS_STORE_BUCKET="${RESULTS_STORE_BUCKET:-llm-d-benchmarks}"
GCS_BUCKETS="${GCS_BUCKETS:-$RESULTS_STORE_BUCKET}"
MIN_INSTANCES="$MIN_INSTANCES"
MAX_INSTANCES="$MAX_INSTANCES"
CONCURRENCY="$CONCURRENCY"
GITHUB_CLIENT_ID="$GITHUB_CLIENT_ID"
PUBLIC_URL="$PUBLIC_URL"
ALLOW_UNAUTHENTICATED="$ALLOW_UNAUTHENTICATED"
PRISM_INSTANCE="$PRISM_INSTANCE"
PRISM_BRAND="$PRISM_BRAND"
PRISM_PINNED_REPORTS="$PRISM_PINNED_REPORTS"
PRISM_GITHUB_ADMIN_ORG="$PRISM_GITHUB_ADMIN_ORG"
EOL

IMAGE_NAME="gcr.io/$PROJECT_ID/$SERVICE_NAME"

echo "Deploying to Project: $PROJECT_ID with Name: '$SITE_NAME' and GA: '$GA_TRACKING_ID'"

# Enable required APIs (skipped in CI; enable manually or grant the SA serviceusage.serviceUsageAdmin)
if [ "${CI}" != "true" ]; then
  echo "Enabling required APIs..."
  gcloud services enable cloudbuild.googleapis.com containerregistry.googleapis.com run.googleapis.com --project $PROJECT_ID
else
  echo "Skipping API enablement in CI environment"
fi

# Deploy to Cloud Run from source
echo "Deploying to Cloud Run from source..."

ENV_VAR_LIST=(
  "NODE_ENV=production"
  "GOOGLE_CLOUD_PROJECT=$PROJECT_ID"
  "DEFAULT_PROJECTS=${GIQ_PROJECTS:-$PROJECT_ID}"
  "RESULTS_STORE_BUCKET=$RESULTS_STORE_BUCKET"
  "DEFAULT_BUCKETS=${GCS_BUCKETS:-$RESULTS_STORE_BUCKET}"
  "SITE_NAME=$SITE_NAME"
  "GA_TRACKING_ID=$GA_TRACKING_ID"
  "CONTACT_US_URL=$CONTACT_US_URL"
  "GOOGLE_API_KEY=$GOOGLE_API_KEY"
  "PUBLIC_URL=$PUBLIC_URL"
  "GIT_COMMIT=${GIT_DESCRIBE:-$COMMIT_SHA}"
  "PRISM_INSTANCE=$PRISM_INSTANCE"
  "PRISM_BRAND=$PRISM_BRAND"
  "PRISM_PINNED_REPORTS=$PRISM_PINNED_REPORTS"
  "PRISM_GITHUB_ADMIN_ORG=$PRISM_GITHUB_ADMIN_ORG"
)

# Forward OAuth and optional CLI auth env vars ONLY when non-empty so routine deploys
# never overwrite existing Cloud Run secrets or incident-response kill-switches.
for auth_var in \
  GITHUB_CLIENT_ID \
  GITHUB_CLIENT_SECRET \
  PRISM_CLI_TOKEN_SECRET \
  PRISM_CLI_TOKEN_TTL_SECONDS \
  PRISM_CLI_ADMIN_TOKEN_TTL_SECONDS \
  PRISM_CLI_DEVICE_FLOW_ENABLED \
  PRISM_CLI_TOKEN_MIN_IAT; do
  if [ -n "${!auth_var:-}" ]; then
    ENV_VAR_LIST+=("${auth_var}=${!auth_var}")
  fi
done

# Use a non-comma gcloud delimiter so commas in secrets or project/bucket lists never split or truncate values.
ENV_DELIM="||"
ENV_VARS=""
for entry in "${ENV_VAR_LIST[@]}"; do
  if [[ "$entry" == *"$ENV_DELIM"* ]]; then
    echo "Error: Environment variable entry cannot contain delimiter '$ENV_DELIM'." >&2
    exit 1
  fi
  if [ -n "$ENV_VARS" ]; then
    ENV_VARS="${ENV_VARS}${ENV_DELIM}${entry}"
  else
    ENV_VARS="${entry}"
  fi
done

DEPLOY_ARGS=(
  run deploy "$SERVICE_NAME"
  --source .
  --platform managed
  --region "$REGION"
  --port 8080
  --project "$PROJECT_ID"
  --update-env-vars "^${ENV_DELIM}^${ENV_VARS}"
)

if [ "$ALLOW_UNAUTHENTICATED" = "false" ]; then
  DEPLOY_ARGS+=(--no-allow-unauthenticated)
else
  DEPLOY_ARGS+=(--allow-unauthenticated)
fi

[ -n "$MIN_INSTANCES" ] && DEPLOY_ARGS+=(--min-instances "$MIN_INSTANCES")
[ -n "$MAX_INSTANCES" ] && DEPLOY_ARGS+=(--max-instances "$MAX_INSTANCES")
[ -n "$CONCURRENCY" ] && DEPLOY_ARGS+=(--concurrency "$CONCURRENCY")
[ -n "$COMMIT_SHA" ] && DEPLOY_ARGS+=(--update-labels "git-commit=$COMMIT_SHA")

gcloud "${DEPLOY_ARGS[@]}"

# Tip: To configure default data sources, verify functionality using --update-env-vars:
# --update-env-vars DEFAULT_PROJECTS="my-project",DEFAULT_BUCKETS="gs://my-bucket"


echo "Deployment complete!"
