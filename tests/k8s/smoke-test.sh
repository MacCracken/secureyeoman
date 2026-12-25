#!/usr/bin/env bash
#
# Kubernetes smoke test for SecureYeoman
# Deploys the Helm chart to a local kind/k3d cluster and validates health.
#
# Prerequisites: kind (or k3d), kubectl, helm
#
# Usage: bash tests/k8s/smoke-test.sh [helm install arguments]
#   e.g. bash tests/k8s/smoke-test.sh --set image.core.tag=0.5.5
#
# An existing cluster named $CLUSTER_NAME is used and left as it was; otherwise
# one is created for the test and deleted afterwards. $NAMESPACE must not exist.
#
set -euo pipefail

CLUSTER_NAME="${CLUSTER_NAME:-secureyeoman-test}"
NAMESPACE="${NAMESPACE:-secureyeoman-test}"
CHART_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)/deploy/helm/secureyeoman"
RELEASE_NAME="secureyeoman-smoke"
# The chart uses the release name as prefix because it contains the chart name
CORE="deployment/${RELEASE_NAME}-core"
TIMEOUT="${TIMEOUT:-300s}"

CREATED_CLUSTER=false
CREATED_NAMESPACE=false

# Name the cluster in every call: the current context may be another one.
kc() { kubectl --context "$CONTEXT" --namespace "$NAMESPACE" "$@"; }
hm() { helm --kube-context "$CONTEXT" --namespace "$NAMESPACE" "$@"; }

cleanup() {
  echo "Cleaning up..."
  if [ "$CREATED_CLUSTER" = "true" ]; then
    delete_cluster || true
  elif [ "$CREATED_NAMESPACE" = "true" ]; then
    hm uninstall "$RELEASE_NAME" 2>/dev/null || true
    kc delete namespace "$NAMESPACE" --wait=false || true
  fi
}

echo "=== SecureYeoman Kubernetes Smoke Test ==="

# A failure to list the clusters ends the script: an existing one that was missed
# would be deleted at the end.
if command -v kind &>/dev/null; then
  CONTEXT="kind-${CLUSTER_NAME}"
  CLUSTERS="$(kind get clusters)"
  create_cluster() { kind create cluster --name "$CLUSTER_NAME" --wait 60s; }
  delete_cluster() { kind delete cluster --name "$CLUSTER_NAME"; }
elif command -v k3d &>/dev/null; then
  CONTEXT="k3d-${CLUSTER_NAME}"
  CLUSTERS="$(k3d cluster list --no-headers | awk '{ print $1 }')"
  create_cluster() { k3d cluster create "$CLUSTER_NAME" --wait; }
  delete_cluster() { k3d cluster delete "$CLUSTER_NAME"; }
else
  echo "Error: Neither kind nor k3d found. Install one to run smoke tests."
  exit 1
fi

trap cleanup EXIT

# Create cluster if it doesn't exist
if ! grep -qxF "$CLUSTER_NAME" <<< "$CLUSTERS"; then
  echo "Creating cluster: $CLUSTER_NAME"
  CREATED_CLUSTER=true
  create_cluster
fi
kc cluster-info

kc create namespace "$NAMESPACE"
CREATED_NAMESPACE=true

# Lint the chart
echo "Linting Helm chart..."
hm lint "$CHART_DIR"

# The chart expects a database from outside; its migrate hook runs before anything else.
echo "Starting PostgreSQL..."
kc run smoke-postgres --image=pgvector/pgvector:pg16 --port=5432 --expose \
  --env=POSTGRES_USER=secureyeoman --env=POSTGRES_PASSWORD=smoketest
kc wait --for=condition=Ready pod/smoke-postgres --timeout="$TIMEOUT"
# While it initialises, the image serves the Unix socket only, hence -h
for _ in $(seq 1 60); do
  kc exec smoke-postgres -- pg_isready -q -h 127.0.0.1 && break
  sleep 1
done

echo "Installing Helm chart..."
hm install "$RELEASE_NAME" "$CHART_DIR" \
  --set core.replicaCount=1 \
  --set ingress.enabled=false \
  --set database.host=smoke-postgres \
  --set secrets.postgresPassword=smoketest \
  --set secrets.adminPassword=smoke-test-admin-password \
  --wait \
  --timeout "$TIMEOUT" \
  "$@" || {
    echo "Helm install failed. Pod status:"
    kc get pods
    kc describe pods
    exit 1
  }

echo "Waiting for core deployment..."
kc rollout status "$CORE" --timeout="$TIMEOUT"

# The chart's own test requests /health through the core Service
echo "Running Helm tests..."
hm test "$RELEASE_NAME" --logs --timeout "$TIMEOUT" || {
  kc logs -l app.kubernetes.io/component=core --tail=50
  exit 1
}

echo "=== Smoke test passed! ==="
