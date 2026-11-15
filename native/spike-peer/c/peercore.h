/*
 * peercore: kernel-verified identity of a Unix-socket peer and of its ancestry (macOS).
 * Shared by peer-exe (spawn per request), peer-serve (long-running, fds over Node's IPC channel)
 * and the N-API addon. Spike code: see ../README.md.
 */
#ifndef PEERCORE_H
#define PEERCORE_H

#include <stddef.h>
#include <stdint.h>
#include <sys/types.h>

/* ---- growable output buffer with JSON helpers ---- */
typedef struct {
    char *buf;
    size_t len, cap;
    int oom;
} pc_buf;

void pc_buf_init(pc_buf *b);
void pc_buf_free(pc_buf *b);
void pc_put(pc_buf *b, const char *s);
void pc_putf(pc_buf *b, const char *fmt, ...) __attribute__((format(printf, 2, 3)));
/* A JSON string literal (quotes included), control characters escaped, invalid UTF-8 bytes replaced by '?'. */
void pc_put_jstr(pc_buf *b, const char *s, size_t max);

/* ---- peer credentials of a connected AF_UNIX socket ---- */
typedef struct {
    pid_t pid;
    int pidversion;
    uid_t euid, ruid, auid;
    gid_t egid, rgid;
    int asid;
} pc_token;

/* getsockopt(SOL_LOCAL, LOCAL_PEERTOKEN). 0 or an errno. */
int pc_peer_token(int fd, pc_token *t);
/* LOCAL_PEERPID (opt 2) or LOCAL_PEEREPID (opt 3). 0 or an errno. */
int pc_peer_pid(int fd, int opt, pid_t *pid);
/* LOCAL_PEERCRED: effective uid and primary gid. 0 or an errno. */
int pc_peer_cred(int fd, uid_t *uid, gid_t *gid);
void pc_token_json(pc_buf *b, const pc_token *t);

/* ---- one process ---- */
typedef struct {
    pid_t pid, ppid;
    uid_t uid, ruid;
    uint32_t status;          /* p_stat: 1 idle, 2 run, 3 sleep, 4 stop, 5 zombie */
    int pidversion;           /* proc_uniqidentifierinfo.p_idversion (same value as the audit token's) */
    int orig_ppidversion;     /* proc_uniqidentifierinfo.p_orig_ppidversion */
    uint64_t uniqueid;        /* per-boot unique, never reused */
    uint64_t puniqueid;       /* the parent's uniqueid (see README for reparenting) */
    uint64_t start_us;        /* pbi_start_tvsec * 1e6 + pbi_start_tvusec */
    int other_uid;            /* read through the any-uid fallback (no pbi_name) */
    char comm[17];
    char name[33];
} pc_info;

/* proc_pidinfo(PROC_PIDT_BSDINFOWITHUNIQID): one syscall. 0 or an errno (ESRCH: no such process). */
int pc_proc_info(pid_t pid, pc_info *out);
/* The same identity via public API only (PROC_PIDTBSDINFO): pidversion/uniqueid left 0. */
int pc_proc_info_public(pid_t pid, pc_info *out);
/* proc_pidpath. 0 or an errno. */
int pc_proc_path(pid_t pid, char *out, size_t cap);

/* ---- arguments and environment (sysctl KERN_PROCARGS2) ---- */
typedef struct {
    const char *const *specs; /* "NAME" (present) or "NAME=VALUE" (exact); at most 32 */
    int n;
} pc_markers;

typedef struct {
    int err;                  /* 0, or the errno of the sysctl */
    int argc;
    int env_count;            /* environment strings seen (0 with err or when hidden) */
    uint32_t matched;         /* bit i set: specs[i] matched */
    char exec_path[1024];
    char argv0[256];
    char argv1[512];
} pc_args;

/*
 * Read argc, exec path, argv[0..1] and match the environment against `m`. Values never leave this function.
 * `envnames`, when not NULL, receives a JSON array of the environment variable NAMES (never values) that start with
 * one of the agent prefixes (debug/observation only).
 */
int pc_proc_args(pid_t pid, const pc_markers *m, pc_args *out, pc_buf *envnames);

/* ---- the chain from a pid up to launchd ---- */
typedef struct {
    const pc_markers *markers;
    int with_args;            /* read KERN_PROCARGS2 for markers/argv (costs one sysctl per process) */
    int debug_envnames;       /* add "envnames" (names only) to each entry */
    int max_depth;            /* default 64 */
} pc_chain_opts;

/*
 * Append `"chain":[...],"complete":bool,"reason":...` for `pid`. When expect_pidversion >= 0, the first process must
 * still have that pidversion (else reason "pid_reused"; ESRCH gives "peer_gone"). Each parent must have the uniqueid
 * its child recorded (else "link_broken"), so a pid reused mid-walk is detected. Entry "link": "peer" (first),
 * "parent" (the previous entry's fork parent, by uniqueid), "adopted" (launchd, which adopted the previous entry when
 * its real parent exited: tmux, screen, nohup; the ancestry above is gone). Returns 1 when complete (reached pid 1).
 */
int pc_chain_json(pc_buf *b, pid_t pid, int expect_pidversion, const pc_chain_opts *o);

/* The full answer: {"type":"peer","peer":{...},"chain":[...],"complete":..,"reason":..} or {"type":"error",...}. */
int pc_peer_json(pc_buf *b, int fd, const pc_chain_opts *o);

/* Monotonic microseconds. */
uint64_t pc_now_us(void);

#endif
