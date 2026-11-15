/*
 * peer-serve: approach (b), one long-running process that receives each accepted socket from Node.
 *
 * Node can pass an fd to another process only through child_process's IPC channel (subprocess.send(msg, socket)),
 * which is documented for Node children only. This speaks the undocumented wire protocol of that channel
 * (serialization 'json'): newline-delimited JSON on the socketpair named by NODE_CHANNEL_FD, the fd attached with
 * SCM_RIGHTS to the write that carries {"cmd":"NODE_HANDLE","type":"net.Socket","msg":{...},"key":...}, and a
 * {"cmd":"NODE_HANDLE_ACK"} reply required before Node sends the next handle. Because the socket came from a
 * net.Server, Node also polls this "worker" with NODE_SOCKET_NOTIFY_CLOSE / NODE_SOCKET_GET_COUNT on server.close()
 * and server.getConnections(); unanswered, server.close() would never call back.
 *
 * Reply per handle: {"id":<msg.id>,"result":<peercore JSON>}. Markers: --marker SPEC (repeatable).
 */
#include "peercore.h"

#include <errno.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

#define MAX_FDS 64

static int ch = -1;
static int fdq[MAX_FDS];
static int fdq_n = 0;

static int write_all(const char *s, size_t n) {
    while (n) {
        ssize_t w = write(ch, s, n);
        if (w < 0) {
            if (errno == EINTR || errno == EAGAIN) continue;
            return -1;
        }
        s += w;
        n -= (size_t)w;
    }
    return 0;
}

/* The string value of "key": in a flat message, or NULL. Our messages never contain escaped quotes. */
static int json_str(const char *line, const char *key, char *out, size_t cap) {
    char pat[64];
    snprintf(pat, sizeof pat, "\"%s\":\"", key);
    const char *p = strstr(line, pat);
    if (!p) return 0;
    p += strlen(pat);
    const char *q = strchr(p, '"');
    if (!q || (size_t)(q - p) >= cap) return 0;
    memcpy(out, p, (size_t)(q - p));
    out[q - p] = 0;
    return 1;
}

static long json_num_after(const char *line, const char *anchor, const char *key) {
    const char *a = anchor ? strstr(line, anchor) : line;
    if (!a) return -1;
    char pat[64];
    snprintf(pat, sizeof pat, "\"%s\":", key);
    const char *p = strstr(a, pat);
    if (!p) return -1;
    return strtol(p + strlen(pat), NULL, 10);
}

static void handle_line(const char *line, const pc_chain_opts *o) {
    char cmd[64] = "", key[512] = "";
    json_str(line, "cmd", cmd, sizeof cmd);
    if (strcmp(cmd, "NODE_HANDLE") == 0) {
        int fd = -1;
        if (fdq_n > 0) {
            fd = fdq[0];
            memmove(fdq, fdq + 1, sizeof(int) * (size_t)(fdq_n - 1));
            fdq_n--;
        }
        const char *ack = "{\"cmd\":\"NODE_HANDLE_ACK\"}\n";
        write_all(ack, strlen(ack));
        long id = json_num_after(line, "\"msg\":", "id");
        pc_buf b;
        pc_buf_init(&b);
        pc_putf(&b, "{\"id\":%ld,\"result\":", id);
        if (fd < 0) pc_put(&b, "{\"type\":\"error\",\"code\":\"no_fd\"}");
        else pc_peer_json(&b, fd, o);
        pc_put(&b, "}\n");
        if (fd >= 0) close(fd);
        if (!b.oom) write_all(b.buf, b.len);
        pc_buf_free(&b);
    } else if (strcmp(cmd, "NODE_SOCKET_NOTIFY_CLOSE") == 0 && json_str(line, "key", key, sizeof key)) {
        pc_buf b;
        pc_buf_init(&b);
        pc_put(&b, "{\"cmd\":\"NODE_SOCKET_ALL_CLOSED\",\"key\":");
        pc_put_jstr(&b, key, sizeof key);
        pc_put(&b, "}\n");
        write_all(b.buf, b.len);
        pc_buf_free(&b);
    } else if (strcmp(cmd, "NODE_SOCKET_GET_COUNT") == 0 && json_str(line, "key", key, sizeof key)) {
        pc_buf b;
        pc_buf_init(&b);
        pc_put(&b, "{\"cmd\":\"NODE_SOCKET_COUNT\",\"key\":");
        pc_put_jstr(&b, key, sizeof key);
        pc_put(&b, ",\"count\":0}\n");
        write_all(b.buf, b.len);
        pc_buf_free(&b);
    }
}

int main(int argc, char **argv) {
    signal(SIGPIPE, SIG_IGN);
    const char *env = getenv("NODE_CHANNEL_FD");
    if (!env) {
        fprintf(stderr, "peer-serve: no NODE_CHANNEL_FD (spawn with stdio [..., 'ipc'])\n");
        return 2;
    }
    ch = atoi(env);
    const char *specs[32];
    int nspecs = 0;
    for (int i = 1; i < argc; i++)
        if (strcmp(argv[i], "--marker") == 0 && i + 1 < argc && nspecs < 32) specs[nspecs++] = argv[++i];
    pc_markers m = {specs, nspecs};
    pc_chain_opts o = {0};
    o.with_args = 1;
    o.markers = &m;

    size_t cap = 1 << 16, len = 0;
    char *line = malloc(cap);
    for (;;) {
        char data[8192];
        char cbuf[CMSG_SPACE(sizeof(int) * 16)];
        struct iovec iov = {data, sizeof data};
        struct msghdr msg = {0};
        msg.msg_iov = &iov;
        msg.msg_iovlen = 1;
        msg.msg_control = cbuf;
        msg.msg_controllen = sizeof cbuf;
        ssize_t n = recvmsg(ch, &msg, 0);
        if (n < 0) {
            if (errno == EINTR || errno == EAGAIN) continue;
            return 1;
        }
        if (n == 0) return 0; /* the parent closed the channel */
        for (struct cmsghdr *c = CMSG_FIRSTHDR(&msg); c; c = CMSG_NXTHDR(&msg, c)) {
            if (c->cmsg_level == SOL_SOCKET && c->cmsg_type == SCM_RIGHTS) {
                int k = (int)((c->cmsg_len - CMSG_LEN(0)) / sizeof(int));
                int *fds = (int *)CMSG_DATA(c);
                for (int i = 0; i < k; i++) {
                    if (fdq_n < MAX_FDS) fdq[fdq_n++] = fds[i];
                    else close(fds[i]);
                }
            }
        }
        if (len + (size_t)n + 1 > cap) {
            if (len + (size_t)n + 1 > (1u << 24)) return 1;
            while (len + (size_t)n + 1 > cap) cap *= 2;
            line = realloc(line, cap);
            if (!line) return 1;
        }
        memcpy(line + len, data, (size_t)n);
        len += (size_t)n;
        line[len] = 0;
        char *start = line, *nl;
        while ((nl = memchr(start, '\n', len - (size_t)(start - line)))) {
            *nl = 0;
            handle_line(start, &o);
            start = nl + 1;
        }
        len -= (size_t)(start - line);
        memmove(line, start, len);
    }
}
