#!/usr/bin/env bash
# Locate the operator runtime, without requiring installed npm dependencies.
set -euo pipefail
repo="$(cd "$(dirname "$0")/.." && pwd -P)"
source "$repo/scripts/ops/runtime-paths.sh"
runtime_init_path

fail_no_node() {
  local cmd=$1 msg=$2; shift 2
  for a in "$@"; do
    if [ "$a" = --json ]; then
      printf '{"ok":false,%s"error":"%s"}\n' "${cmd:+\"command\":\"$cmd\",}" "$msg"
      exit 1
    fi
  done
  [ -n "$cmd" ] && echo "error: $msg" >&2 || runtime_require_node
  exit 1
}

command_name= base=${AGENT_TEAM_BASE_DIR:-$HOME/.yaat} label=
# Read only the inputs needed to locate a runtime or the emergency OS target.
scan() {
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --base-dir|--label|--repo-dir|--port|--host|--plist-dir|--unit-dir|--model|--effort|--username|--password|--timeout|--wait|-n)
        [ "$#" -ge 2 ] || return 0
        case "$1" in --base-dir) base=$2;; --label) label=$2;; esac
        shift 2 ;;
      -*) shift ;;
      *)
        if [ -z "$command_name" ]; then
          command_name=$1
        fi
        shift ;;
    esac
  done
}
scan "$@"
case "$base" in '~') base=$HOME;; '~/'*) base="$HOME/${base#\~/}";; esac

# Prefer an operable pinned Node when the machine has no ambient Node. The
# typed CLI still checks required pins separately and install can re-pin.
node=$(runtime_select_bin node runtime_node_supported "${YAAT_NODE_BIN:-}") || node=
if [ -z "$node" ]; then node=$(runtime_find node runtime_node_supported) || node=; fi
if [ -z "$node" ] && [ "$command_name" != install ]; then
  node=$(runtime_load_pins "$base" 2>/dev/null && runtime_select_node && printf '%s' "$YAAT_NODE_BIN") || node=
fi
if [ -n "$node" ]; then
  NODE_OPTIONS= NODE_V8_COVERAGE= NODE_DISABLE_COMPILE_CACHE=1 \
    exec "$node" --disable-warning=MODULE_TYPELESS_PACKAGE_JSON "$repo/scripts/ops/yaat-service.ts" "$@"
fi

# Emergency recovery when Node is missing. Accept only target selectors,
# --dry-run, and --json, and call only the manager's stop/status path.
case "$command_name" in
  stop|status) ;;
  *) fail_no_node "" "Node.js >= 26 is required" "$@" ;;
esac
dry_run=0 json=0 seen=0 explicit_label=0 port=${AGENT_TEAM_PORT:-9800}
while [ "$#" -gt 0 ]; do
  case "$1" in
    --base-dir|--port|--host|--label|--plist-dir|--unit-dir)
      [ "$#" -ge 2 ] || { echo "error: option $1 requires an argument" >&2; exit 1; }
      [[ ! $2 =~ [[:cntrl:]] ]] || { echo "error: $1 must not contain control characters" >&2; exit 1; }
      case "$1" in --label) explicit_label=1;; --port) port=$2;; esac
      shift 2 ;;
    --dry-run) dry_run=1; shift ;;
    --json) json=1; shift ;;
    stop|status) [ "$seen" = 0 ] && [ "$1" = "$command_name" ] || exit 1; seen=1; shift ;;
    *) echo "error: unsupported no-Node recovery argument: $1" >&2; exit 1 ;;
  esac
done
significant_port=${port#"${port%%[!0]*}"}
[[ $significant_port =~ ^[0-9]{1,5}$ ]] && [ "$significant_port" -le 65535 ] || {
  echo "error: --port must be an integer between 1 and 65535 (got '$port')" >&2; exit 1
}
valid_label() { [[ $1 =~ ^[A-Za-z0-9._@-]+$ && $1 != -* && $1 != . && $1 != *..* ]]; }
case "${YAAT_SERVICE_OS:-$(uname -s)}" in
  Linux) default=agent-team-server; suffix=.service ;;
  Darwin) default=com.yaat.server; suffix=.plist ;;
  *) echo 'error: unsupported OS (expected Darwin or Linux)' >&2; exit 1 ;;
esac
if [ "$explicit_label" = 0 ]; then label=${YAAT_SERVICE_LABEL:-$default}; fi
valid_label "$label" && valid_label "${label%"$suffix"}" || { echo 'error: invalid --label' >&2; exit 1; }
label=${label%"$suffix"}
if [ "$suffix" = .service ]; then
  args=("${YAAT_SYSTEMCTL_BIN:-systemctl}" --user "$command_name" "$label.service")
else
  uid=${YAAT_UID:-$(id -u)}
  [[ $uid =~ ^[0-9]+$ ]] || { echo 'error: invalid GUI UID' >&2; exit 1; }
  target="gui/$uid/$label"
  ctl=${YAAT_LAUNCHCTL_BIN:-launchctl}
  if [ "$command_name" = stop ]; then
    args=("$ctl" bootout "$target")
    if [ "$dry_run" = 0 ] && ! "$ctl" print "$target" >/dev/null 2>&1; then
      [ "$json" = 1 ] && printf '{"ok":true,"command":"stop","label":"%s","loaded":false}\n' "$label" \
        || printf 'Service %s is not loaded.\n' "$target"
      exit 0
    fi
  else
    args=("$ctl" print "$target")
  fi
fi
if [ "$dry_run" = 1 ]; then
  if [ "$json" = 1 ]; then printf '{"ok":true,"command":"%s","label":"%s","dryRun":true}\n' "$command_name" "$label"
  else printf '[dry-run]'; printf ' %q' "${args[@]}"; printf '\n'; fi
  exit 0
fi
if [ "$json" = 1 ]; then
  "${args[@]}" >/dev/null 2>&1 && status=0 || status=$?
  [ "$status" = 0 ] && printf '{"ok":true,"command":"%s","label":"%s"}\n' "$command_name" "$label" \
    || printf '{"ok":false,"command":"%s","label":"%s","exitCode":%d}\n' "$command_name" "$label" "$status"
  exit "$status"
fi
exec "${args[@]}"
