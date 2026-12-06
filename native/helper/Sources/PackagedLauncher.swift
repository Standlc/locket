import Darwin
import Foundation

// Updated with launch signals blocked, read only by the async-signal-safe signal handler.
nonisolated(unsafe) private var supervisedPID: pid_t = 0

private func forwardLaunchSignal(_ sig: Int32) {
    let saved = errno
    let child = supervisedPID
    // A terminal interrupts its entire foreground group. Node and this supervisor share that group.
    if child > 0 && !(sig == SIGINT && (tcgetpgrp(0) == getpgrp() || tcgetpgrp(1) == getpgrp())) {
        _ = kill(child, sig)
    }
    errno = saved
}

/// A packaged Node peer is trusted only while this signed, fixed-entrypoint launcher is its direct
/// parent. Use posix_spawn to retain the terminal's process group and inherit only approved descriptors.
enum PackagedLauncher {
    private static func fail(_ message: String) -> Never {
        FileHandle.standardError.write(Data(("locket: " + message + "\n").utf8))
        exit(1)
    }

    /// Node uses unnamed Unix stream socketpairs for ordinary child_process pipes. Keep these, but
    /// never lend the child's audit token to an inherited endpoint of a named Locket connection.
    private static func unnamedUnixAddress(_ fd: Int32, peer: Bool) -> Bool {
        var address = sockaddr_storage()
        var size = socklen_t(MemoryLayout.size(ofValue: address))
        let result = withUnsafeMutablePointer(to: &address) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                peer ? getpeername(fd, $0, &size) : getsockname(fd, $0, &size)
            }
        }
        guard result == 0, address.ss_family == sa_family_t(AF_UNIX), size >= 2,
              size <= MemoryLayout.size(ofValue: address) else { return false }
        return withUnsafeBytes(of: address) { $0[2..<Int(size)].allSatisfy { $0 == 0 } }
    }

    private static func inheritStdio(_ fd: Int32, cli: Bool, actions: inout posix_spawn_file_actions_t?) {
        var st = stat()
        if fstat(fd, &st) != 0 {
            guard errno == EBADF,
                  posix_spawn_file_actions_addopen(&actions, fd, "/dev/null", fd == 0 ? O_RDONLY : O_WRONLY, 0) == 0
            else { fail("unable to configure standard streams") }
            return
        }
        if (st.st_mode & S_IFMT) == S_IFSOCK {
            var kind: Int32 = 0
            var size = socklen_t(MemoryLayout.size(ofValue: kind))
            guard cli, getsockopt(fd, SOL_SOCKET, SO_TYPE, &kind, &size) == 0, kind == SOCK_STREAM,
                  unnamedUnixAddress(fd, peer: false), unnamedUnixAddress(fd, peer: true)
            else { fail("use a terminal, file or pipe for standard input and output") }
        }
        guard posix_spawn_file_actions_addinherit_np(&actions, fd) == 0 else { fail("unable to inherit standard streams") }
    }

    private static func strings(_ values: [String]) -> [UnsafeMutablePointer<CChar>?] {
        values.map { value in
            guard let copy = strdup(value) else { fail("insufficient memory to start Locket") }
            return copy
        } + [nil]
    }

    static func run(cli: Bool, arguments: [String]) -> Never {
        guard cli || arguments.isEmpty, let path = PeerIdentity.path(getpid()),
              let helper = LauncherCheck.realPath(path), case .release(let bundle) = Installation.of(helper: helper)
        else { fail("start Locket from its installed app bundle") }
        if let team = CodeSigning.team {
            guard CodeSigning.bundleValid(bundle, team: team) else { fail("the installed Locket bundle failed signature verification") }
        }
        let node = Installation.node(bundle)
        let entry = cli ? Installation.cliEntry(bundle) : Installation.agentEntry(bundle)
        guard LauncherCheck.realPath(node) == node, LauncherCheck.realPath(entry) == entry
        else { fail("the bundled runtime or entrypoint is missing") }

        let env = ProcessInfo.processInfo.environment.filter { name, _ in
            let bytes = Array(name.utf8)[...]
            if !cli { return EnvironmentRules.allowedAgentName(bytes) }
            return EnvironmentRules.problem(bytes, trailing: false, rule: .cliRelease) == nil
        }
        if !cli && env["LOCKET_HOME"]?.hasPrefix("/") != true { fail("the agent needs an absolute vault directory") }

        var actions: posix_spawn_file_actions_t?
        var attributes: posix_spawnattr_t?
        guard posix_spawn_file_actions_init(&actions) == 0, posix_spawnattr_init(&attributes) == 0
        else { fail("unable to initialize the bundled runtime") }
        for fd: Int32 in 0...2 { inheritStdio(fd, cli: cli, actions: &actions) }
        var argv = strings([node, "--disable-sigusr1", entry] + arguments)
        var envp = strings(env.map { $0.key + "=" + $0.value })

        let signals = [SIGTERM, SIGHUP, SIGQUIT, SIGINT]
        var mask = sigset_t(0), original = sigset_t(0)
        for sig in signals { sigaddset(&mask, sig) }
        guard sigprocmask(SIG_BLOCK, &mask, &original) == 0,
              posix_spawnattr_setsigmask(&attributes, &original) == 0,
              posix_spawnattr_setflags(&attributes, Int16(POSIX_SPAWN_CLOEXEC_DEFAULT | POSIX_SPAWN_SETSIGMASK)) == 0
        else { fail("unable to configure the bundled runtime") }
        var child: pid_t = 0
        let result = posix_spawn(&child, node, &actions, &attributes, &argv, &envp)
        argv.forEach { free($0) }
        envp.forEach { free($0) }
        posix_spawn_file_actions_destroy(&actions)
        posix_spawnattr_destroy(&attributes)
        guard result == 0 else { fail("unable to start the bundled runtime") }
        supervisedPID = child
        for sig in signals { signal(sig, forwardLaunchSignal) }
        sigprocmask(SIG_SETMASK, &original, nil)

        var status: Int32 = 0
        while waitpid(child, &status, 0) < 0 {
            if errno != EINTR { fail("unable to wait for the bundled runtime") }
        }
        supervisedPID = 0
        let sig = status & 0x7f
        exit(sig == 0 ? (status >> 8) & 0xff : 128 + sig)
    }
}
