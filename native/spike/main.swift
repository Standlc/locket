import Foundation

// load-secrets day-one native spike. Plain CLI, no bundle. See README.md.

let usageText = """
usage: spike <subcommand> [args]

  info                               process / signing / tty info (non-interactive)
  se-available                       SecureEnclave.isAvailable (non-interactive)
  la-available                       LAContext.canEvaluatePolicy + biometryType (non-interactive)
  se-create <blobfile> [--presence]  create SE key, write dataRepresentation 0600 (non-interactive)
  se-wrap <blobfile> <outfile>       ECIES-encrypt test string to the SE public key (non-interactive)
  se-unwrap <blobfile> <ctfile>      decrypt with the SE private key (INTERACTIVE: system auth sheet)
  ecies-selftest                     same ECIES code with a software key, no SE (non-interactive)
  kc-write <account>                 data-protection keychain item with .userPresence ACL (non-interactive)
  kc-write-plain <account>           same item without access control (non-interactive)
  kc-read <account>                  read it back (INTERACTIVE if the ACL item exists)
  kc-delete <account>                delete it (non-interactive)
  notify <seconds> [--self-test]     print lock/sleep notifications for N seconds, then exit 0
  notify-post <name>                 post a distributed notification (used by --self-test)
"""

func usage() -> Never {
    errOut(usageText)
    exit(2)
}

func need(_ args: [String], _ n: Int, _ what: String) {
    if args.count < n {
        errOut("missing argument: \(what)")
        usage()
    }
}

let argv = Array(CommandLine.arguments.dropFirst())
guard let cmd = argv.first else { usage() }
let rest = Array(argv.dropFirst())
let positional = rest.filter { !$0.hasPrefix("--") }

do {
    switch cmd {
    case "info":
        printProcessInfo()
    case "se-available":
        SE.available()
    case "la-available":
        LA.available()
    case "se-create":
        need(positional, 1, "<blobfile>")
        try SE.create(blobPath: positional[0], presence: rest.contains("--presence"))
    case "se-wrap":
        need(positional, 2, "<blobfile> <outfile>")
        try SE.wrap(blobPath: positional[0], outPath: positional[1])
    case "se-unwrap":
        need(positional, 2, "<blobfile> <ctfile>")
        try SE.unwrap(blobPath: positional[0], ctPath: positional[1])
    case "ecies-selftest":
        try SE.eciesSelfTest()
    case "kc-write":
        need(positional, 1, "<account>")
        exit(KC.write(account: positional[0], presence: true))
    case "kc-write-plain":
        need(positional, 1, "<account>")
        exit(KC.write(account: positional[0], presence: false))
    case "kc-read":
        need(positional, 1, "<account>")
        exit(KC.read(account: positional[0]))
    case "kc-delete":
        need(positional, 1, "<account>")
        exit(KC.delete(account: positional[0]))
    case "notify":
        need(positional, 1, "<seconds>")
        guard let secs = Double(positional[0]), secs >= 0 else { errOut("bad seconds"); usage() }
        Notify.run(seconds: secs, selfTest: rest.contains("--self-test"))
    case "notify-post":
        need(positional, 1, "<name>")
        Notify.post(name: positional[0])
    case "-h", "--help", "help":
        out(usageText)
    default:
        errOut("unknown subcommand: \(cmd)")
        usage()
    }
} catch {
    errOut("error: \(describeError(error))")
    exit(1)
}
exit(0)
