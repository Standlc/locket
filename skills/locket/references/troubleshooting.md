# When a locket command fails

Once the program starts, `locket run` returns the program's own exit code. A code below comes from Locket only if the output also has an `error:` line from Locket.

| Exit code | Meaning | What to do |
| --- | --- | --- |
| 1, `cannot reach the agent (EPERM)` | Your sandbox blocked the connection. | Ask to run the same command outside the sandbox. Don't restart or repair Locket. |
| 2 | The command, environment or name is not valid. | Check the names with `locket env ls` and `locket ls`. For a refused name, see below. |
| 3 | No project or environment is selected. | Run from the intended checkout and pass `--env`. If the project is not in Locket, ask the user to add it. |
| 4 | The user denied the request or did not answer in time. | Don't ask again until the user says so. |
| 5 | Locket cannot ask for approval here, for example over SSH. | If `locket request` failed, use `locket run` without a token, which asks for each run. Otherwise tell the user. |
| 6 | `--strict` found a name with no value in this environment. | Ask the user to add it in Locket. |
| 7 | The token expired, ended or belongs to another session. | Tell the user, then request a new one if the work still needs it. |
| 8 | The token does not cover this run. The user may have approved fewer names. | Use only the approved names, or ask the user. |

For anything else, show the user the message.

## Refused names

Locket does not inject names that change how programs load code, such as `NODE_OPTIONS` or `PATH`. The error suggests `locket get`, `locket rm` and `locket mv` commands. Leave those to the user, because they print or change stored secrets. Meanwhile, leave the name out of `--only` if the program can run without it.
