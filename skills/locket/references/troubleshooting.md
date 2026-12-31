# When a locket command fails

Once the program starts, `locket run` returns the program's own exit code. A code below comes from Locket only if the output also has an `error:` line from Locket.

| Exit code | Meaning | What to do |
| --- | --- | --- |
| 1, `no entry named …` | The project or environment has no secret with this name. | Check the spelling with `locket ls`. If it is missing, ask the user to add it in Locket. |
| 2 | The command or environment is not valid, or Locket refuses the name. | Check `locket env ls`. If a name such as `NODE_OPTIONS` is refused, leave it out of `--only` and tell the user. Don't run the `locket get`, `rm` or `mv` commands the error suggests. |
| 3 | No project or environment is selected. | Run from the intended checkout and pass `--env`. If the project is not in Locket, ask the user to add it. |
| 4 | The user denied the request or did not answer in time. | Don't ask again until the user says so. If the message gives another reason, show it to the user. |
| 5 | Locket could not ask for approval, for example over SSH or behind another request. | If another request was waiting, run it again. If the message says to run without a token, use `locket run` alone. Otherwise show the user the message. |
| 6 | `--strict` found a name with no value in this environment. | Ask the user to add it in Locket. |
| 7 | The token no longer works. | If it was revoked or Locket was locked, wait until the user says to continue. Otherwise tell the user, and request a new one if you still need it. |
| 8 | The token does not cover this run. The user may have approved fewer names. | Use only the approved names, or ask the user. |

For anything else, show the user the message.
