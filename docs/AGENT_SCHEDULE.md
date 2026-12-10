# Agent schedule tool

Agent access to scheduled messages is off by default. Opt in via `[workspace].agent_schedule = true` in the instance's `config.toml` (see [config.example.toml](../config.example.toml)).

An opted-in Pi session can use `schedule_message`; a new Codex thread exposes it as `panel.schedule_message`. Codex threads only get tool declarations at creation, so resuming an older thread does not add the tool. If you disable the setting, even previously advertised calls are refused once YAAT loads the change. The setting adds no system prompt instructions.

The tool manages one-time messages in the caller's own workspace. It does not accept a workspace, agent, or author override. YAAT records new messages as agent-created. Calls are refused if the workspace is archived, no longer accepts writes, or the service is fenced for handoff.

| `action`   | Additional arguments | Result                                                                          |
| ---------- | -------------------- | ------------------------------------------------------------------------------- |
| `list`     | None                 | List the workspace's scheduled messages with IDs.                               |
| `create`   | `text`, `runAt`      | Schedule nonblank message text for a future Unix timestamp in **milliseconds**. |
| `cancel`   | `id`                 | Cancel a pending schedule.                                                      |
| `send_now` | `id`                 | Send a missed item once the target is idle and normal queued inputs have run.   |
| `dismiss`  | `id`                 | Remove a missed item without sending it.                                        |

Use IDs from `list`. Responses are text. A successful schedule or send-now request does not mean the target agent has read the message. Invalid input does not change schedules.
