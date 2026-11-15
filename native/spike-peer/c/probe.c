/*
 * probe: experiments behind the README's claims. Each subcommand prints JSON lines on stdout.
 *
 *   probe self                          own audit token (task_info) + uniqid info
 *   probe exec-check                    does exec change pid / pidversion / uniqueid / start time?
 *   probe orphan                        what a reparented (double-forked) process looks like
 *   probe tfp PID                       task_for_pid / task_name_for_pid on PID (no entitlement: expect refusal)
 *   probe connect SOCK MODE             MODE: hold | exit | fork-exit (exits on a stdin line) | fork-write
 *   probe pidcycle PID MAX_S            fork until a child gets PID; it then holds PID until stdin closes
 *   probe zombie                        a child that exited and is not reaped until stdin closes
 */
#include "peercore.h"

#include <errno.h>
#include <libproc.h>
#include <mach/mach.h>
#include <poll.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <unistd.h>

static void self_json(const char *label) {
    audit_token_t tok;
    mach_msg_type_number_t count = TASK_AUDIT_TOKEN_COUNT;
    kern_return_t kr = task_info(mach_task_self(), TASK_AUDIT_TOKEN, (task_info_t)&tok, &count);
    pc_info in;
    int e = pc_proc_info(getpid(), &in);
    printf("{\"label\":\"%s\",\"pid\":%d,\"kr\":%d,\"token_pidversion\":%d,\"info_errno\":%d,\"pidversion\":%d,"
           "\"uniqueid\":%llu,\"puniqueid\":%llu,\"start\":%llu,\"ppid\":%d}\n",
           label, getpid(), kr, kr == KERN_SUCCESS ? (int)tok.val[7] : -1, e, in.pidversion,
           (unsigned long long)in.uniqueid, (unsigned long long)in.puniqueid, (unsigned long long)in.start_us, in.ppid);
    fflush(stdout);
}

/* Until stdin reaches EOF. Node's stdio pipes may be non-blocking: poll, and retry on EAGAIN. */
static int wait_stdin_eof(void) {
    char buf[64];
    for (;;) {
        struct pollfd p = {0, POLLIN, 0};
        if (poll(&p, 1, -1) < 0 && errno != EINTR) return 0;
        ssize_t n = read(0, buf, sizeof buf);
        if (n == 0) return 0;
        if (n < 0 && errno != EAGAIN && errno != EINTR) return 0;
    }
}

/* Until one read on stdin returns (a line or EOF). */
static void wait_stdin_any(void) {
    char buf[64];
    for (;;) {
        struct pollfd p = {0, POLLIN, 0};
        if (poll(&p, 1, -1) < 0 && errno != EINTR) return;
        ssize_t n = read(0, buf, sizeof buf);
        if (n >= 0 || (errno != EAGAIN && errno != EINTR)) return;
    }
}

static int connect_to(const char *path) {
    int fd = socket(AF_UNIX, SOCK_STREAM, 0);
    if (fd < 0) return -1;
    struct sockaddr_un sa;
    memset(&sa, 0, sizeof sa);
    sa.sun_family = AF_UNIX;
    if (strlen(path) >= sizeof sa.sun_path) return -1;
    strcpy(sa.sun_path, path);
    if (connect(fd, (struct sockaddr *)&sa, sizeof sa) != 0) return -1;
    return fd;
}

int main(int argc, char **argv) {
    if (argc < 2) {
        fprintf(stderr, "usage: probe self|exec-check|orphan|tfp|connect|pidcycle|zombie ...\n");
        return 2;
    }
    const char *cmd = argv[1];
    signal(SIGPIPE, SIG_IGN);

    if (strcmp(cmd, "self") == 0) {
        self_json("self");
        return 0;
    }

    if (strcmp(cmd, "exec-check") == 0) {
        self_json("before_exec");
        execl(argv[0], argv[0], "self", (char *)NULL);
        perror("exec");
        return 1;
    }

    if (strcmp(cmd, "orphan") == 0) {
        /* A: forks G, prints its own identity, exits. G waits until A is gone, then reports. */
        int p[2];
        if (pipe(p) != 0) return 1;
        pid_t a = fork();
        if (a == 0) {
            self_json("middle");
            pid_t g = fork();
            if (g == 0) {
                close(p[0]);
                while (getppid() != 1) usleep(1000);
                pc_info in, parent;
                pc_proc_info(getpid(), &in);
                pc_proc_info(1, &parent);
                printf("{\"label\":\"orphan\",\"pid\":%d,\"ppid\":%d,\"puniqueid\":%llu,\"orig_ppidversion\":%d,"
                       "\"launchd_uniqueid\":%llu,\"launchd_pidversion\":%d}\n",
                       getpid(), in.ppid, (unsigned long long)in.puniqueid, in.orig_ppidversion,
                       (unsigned long long)parent.uniqueid, parent.pidversion);
                fflush(stdout);
                pc_buf b;
                pc_buf_init(&b);
                pc_put(&b, "{\"label\":\"orphan_chain\",");
                pc_chain_json(&b, getpid(), -1, NULL);
                pc_put(&b, "}\n");
                fwrite(b.buf, 1, b.len, stdout);
                fflush(stdout);
                write(p[1], "x", 1);
                _exit(0);
            }
            _exit(0);
        }
        close(p[1]);
        waitpid(a, NULL, 0);
        char c;
        read(p[0], &c, 1); /* G reported */
        return 0;
    }

    if (strcmp(cmd, "tfp") == 0 && argc >= 3) {
        pid_t pid = atoi(argv[2]);
        mach_port_t t = MACH_PORT_NULL;
        kern_return_t kr = task_for_pid(mach_task_self(), pid, &t);
        if (kr == KERN_SUCCESS) mach_port_deallocate(mach_task_self(), t);
        mach_port_t n = MACH_PORT_NULL;
        kern_return_t kn = task_name_for_pid(mach_task_self(), pid, &n);
        if (kn == KERN_SUCCESS) mach_port_deallocate(mach_task_self(), n);
        printf("{\"label\":\"tfp\",\"pid\":%d,\"task_for_pid\":%d,\"task_for_pid_msg\":\"%s\",\"task_name_for_pid\":%d}\n", pid, kr,
               mach_error_string(kr), kn);
        return 0;
    }

    if (strcmp(cmd, "connect") == 0 && argc >= 4) {
        const char *mode = argv[3];
        int fd = connect_to(argv[2]);
        if (fd < 0) {
            printf("{\"label\":\"connect\",\"errno\":%d}\n", errno);
            return 1;
        }
        char line[128];
        int n = snprintf(line, sizeof line, "{\"pid\":%d}\n", getpid());
        if (strcmp(mode, "hold") == 0) {
            write(fd, line, (size_t)n);
            printf("{\"label\":\"connected\",\"pid\":%d}\n", getpid());
            fflush(stdout);
            wait_stdin_eof();
            return 0;
        }
        if (strcmp(mode, "exit") == 0) {
            write(fd, line, (size_t)n);
            printf("{\"label\":\"connected\",\"pid\":%d}\n", getpid());
            fflush(stdout);
            return 0; /* the socket closes with us */
        }
        if (strcmp(mode, "fork-exit") == 0 || strcmp(mode, "fork-write") == 0) {
            int writes = strcmp(mode, "fork-write") == 0;
            if (!writes) write(fd, line, (size_t)n); /* we write, then leave the fd to a silent child */
            pid_t self = getpid();
            pid_t h = fork();
            if (h == 0) {
                /* H keeps the connection open; with fork-write it writes once its parent is gone. */
                while (getppid() == self) usleep(1000);
                if (writes) {
                    char l2[128];
                    int n2 = snprintf(l2, sizeof l2, "{\"pid\":%d,\"note\":\"written by the child\"}\n", getpid());
                    write(fd, l2, (size_t)n2);
                }
                printf("{\"label\":\"holder\",\"pid\":%d}\n", getpid());
                fflush(stdout);
                /* Node closes a child's stdin when that child exits, so the holder waits for a signal instead
                   (the harness kills it by pid; a 300 s alarm is the backstop). */
                alarm(300);
                for (;;) pause();
            }
            printf("{\"label\":\"connected\",\"pid\":%d,\"holder\":%d}\n", getpid(), h);
            fflush(stdout);
            if (!writes) wait_stdin_any(); /* fork-exit: exit when told to (or at once on EOF); H keeps the fd */
            return 0;
        }
        return 2;
    }

    if (strcmp(cmd, "pidcycle") == 0 && argc >= 4) {
        pid_t target = atoi(argv[2]);
        int max_s = atoi(argv[3]);
        uint64_t t0 = pc_now_us();
        long forks = 0;
        for (;;) {
            if ((pc_now_us() - t0) / 1000000 >= (uint64_t)max_s) {
                printf("{\"label\":\"pidcycle\",\"hit\":false,\"forks\":%ld,\"ms\":%llu}\n", forks,
                       (unsigned long long)((pc_now_us() - t0) / 1000));
                return 0;
            }
            pid_t c = fork();
            if (c < 0) {
                usleep(1000);
                continue;
            }
            if (c == 0) {
                if (getpid() == target) {
                    wait_stdin_eof();
                }
                _exit(0);
            }
            forks++;
            if (c == target) {
                printf("{\"label\":\"pidcycle\",\"hit\":true,\"pid\":%d,\"forks\":%ld,\"ms\":%llu}\n", c, forks,
                       (unsigned long long)((pc_now_us() - t0) / 1000));
                fflush(stdout);
                wait_stdin_eof();
                kill(c, SIGKILL);
                waitpid(c, NULL, 0);
                return 0;
            }
            waitpid(c, NULL, 0);
        }
    }

    if (strcmp(cmd, "zombie") == 0) {
        pid_t c = fork();
        if (c == 0) _exit(7);
        usleep(50000);
        printf("{\"label\":\"zombie\",\"pid\":%d}\n", c);
        fflush(stdout);
        wait_stdin_eof();
        waitpid(c, NULL, 0);
        return 0;
    }

    fprintf(stderr, "probe: bad arguments\n");
    return 2;
}
