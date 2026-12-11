export const usage = `Usage: ./scripts/yaat-service.sh <command> [options]

Deploy & recovery:
  deploy-deferred --when-idle --timeout <s>  Safe idle cutover (panel default)
  deploy --force [--verify]                  Immediate cutover (cancels waiting / recovers)
  rollback [--force]                         Swap current <-> previous release
  deploy-status [id] / deploy-cancel [id]    Inspect latest/active job or cancel waiting

Service lifecycle:
  install | install-deps | init-config | uninstall
  start | stop | restart | status | health [--wait <s>] | doctor | logs [-n N]

Options (all operator commands accept --json for machine output):
  --base-dir <dir>   --port <port>   --host <host>   --label <name>
  --dry-run   --verify   --force   --offline   --no-build   --no-start   --no-auth
  --wait <s>   --timeout <s>   -n <lines>   --no-follow   --json   -h|--help
`;
