#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

detect_lan_ip() {
  if [[ -n "${LAN_BIND_IP:-}" ]]; then
    printf '%s\n' "${LAN_BIND_IP}"
    return 0
  fi

  case "$(uname -s)" in
    Darwin)
      for interface in en0 en1; do
        address="$(ipconfig getifaddr "${interface}" 2>/dev/null || true)"
        if [[ -z "${address}" ]]; then
          address="$(ifconfig "${interface}" 2>/dev/null | awk '/[[:space:]]inet[[:space:]]/ {print $2; exit}')"
        fi
        if [[ -n "${address}" ]]; then
          printf '%s\n' "${address}"
          return 0
        fi
      done
      ;;
    Linux)
      hostname -I 2>/dev/null | awk '{print $1}'
      return 0
      ;;
  esac

  return 1
}

cd "${PROJECT_ROOT}"

if [[ "$(git branch --show-current 2>/dev/null || true)" != "dev-test" && "${LAN_ALLOW_OTHER_BRANCH:-false}" != "true" ]]; then
  echo "LAN test stack expects the dev-test branch. Set LAN_ALLOW_OTHER_BRANCH=true only for an intentional exception." >&2
  exit 1
fi

LAN_BIND_IP="$(detect_lan_ip || true)"
if [[ -z "${LAN_BIND_IP}" ]]; then
  echo "Could not detect a LAN address. Set LAN_BIND_IP explicitly, for example LAN_BIND_IP=192.168.1.42." >&2
  exit 1
fi

git_sha="$(git rev-parse --short HEAD 2>/dev/null || printf 'unknown')"
workspace_suffix=""
if [[ -n "$(git status --porcelain 2>/dev/null)" ]]; then
  workspace_suffix="-workspace"
fi

export LAN_BIND_IP
export LAN_SITE_URL="${LAN_SITE_URL:-http://${LAN_BIND_IP}:3000}"
export LAN_DASHBOARD_URL="${LAN_DASHBOARD_URL:-http://${LAN_BIND_IP}:3001}"
export LAN_REPRESENTATIVE_URL="${LAN_REPRESENTATIVE_URL:-http://${LAN_BIND_IP}:3002}"
export DELEGATE_APP_IMAGE="${DELEGATE_APP_IMAGE:-delegate-app:dev-test-${git_sha}${workspace_suffix}}"
export DELEGATE_WORKER_IMAGE="${DELEGATE_WORKER_IMAGE:-delegate-conversation-worker:dev-test-${git_sha}${workspace_suffix}}"
export DELEGATE_OPENVIKING_IMAGE="${DELEGATE_OPENVIKING_IMAGE:-delegate-openviking:dev-test-${git_sha}${workspace_suffix}}"
export COMPOSE_PROJECT_NAME="${COMPOSE_PROJECT_NAME:-delegate-dev-test}"

compose_env_args=(--env-file .env)
if [[ -f .env.wechat.local ]]; then
  compose_env_args+=(--env-file .env.wechat.local)
fi
if [[ -f .local/logto/delegate-auth.env ]]; then
  compose_env_args+=(--env-file .local/logto/delegate-auth.env)
fi
if [[ -f .local/lan-test.env ]]; then
  set -a
  source .local/lan-test.env
  set +a
  compose_env_args+=(--env-file .local/lan-test.env)
fi

for required_secret in DELEGATE_AUTH_SESSION_SECRET REP_PUBLIC_CHAT_SESSION_SECRET; do
  secret_value="${!required_secret:-}"
  if [[ -z "${secret_value}" || "${secret_value}" == *change-me* || "${secret_value}" == "delegate-local-auth-session-secret-change-me" || "${secret_value}" == "delegate-local-public-chat-session-secret-change-me" ]]; then
    echo "${required_secret} must be a non-default random secret for the LAN test stack. Put it in .local/lan-test.env." >&2
    exit 1
  fi
done

echo "LAN test branch: $(git branch --show-current)" >&2
echo "LAN test commit: ${git_sha}" >&2
echo "LAN test project: ${COMPOSE_PROJECT_NAME}" >&2
echo "Site: ${LAN_SITE_URL}" >&2
echo "Dashboard: ${LAN_DASHBOARD_URL}" >&2
echo "Reps: ${LAN_REPRESENTATIVE_URL}" >&2

exec docker compose \
  "${compose_env_args[@]}" \
  -p "${COMPOSE_PROJECT_NAME}" \
  -f compose.yml \
  -f compose.local.yml \
  -f compose.lan.yml \
  "$@"
