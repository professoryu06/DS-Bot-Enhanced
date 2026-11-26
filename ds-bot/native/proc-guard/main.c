/*
 * dsbot-proc-guard.exe - Windows process-tree guard for DS Bot.
 *
 * The Host starts this program instead of the agent CLI. It creates the target
 * inside an anonymous Job Object that kills the whole tree when the job handle
 * closes, so nothing the target starts can outlive the Host: not a SIGKILL of
 * the Host (the control pipe breaks), and not a SIGKILL of this program (the
 * kernel closes the job handle). The job allows no breakaway, so a descendant
 * cannot detach itself either.
 *
 * Protocol: newline-delimited JSON over a named pipe this program *connects*
 * to (the Host listens). The Host's first frame authenticates the connection,
 * the second one describes what to start; afterwards the Host may ask for a
 * graceful stop or an immediate kill.
 *
 *   this -> Host  {"type":"hello","token":"..."}
 *   Host -> this  {"type":"launch","file":"...","args":[],"cwd":"...","verbatim":false}
 *   this -> Host  {"type":"started","pid":1234}
 *   this -> Host  {"type":"error","stage":"create_process","win32Error":2}
 *   Host -> this  {"type":"stop","graceMs":5000}
 *   Host -> this  {"type":"kill"}
 *   this -> Host  {"type":"exited","exitCode":0,"reason":"normal"}
 *
 * This program never reads stdin and never writes stdout or stderr: the three
 * standard handles belong to the target, byte for byte. Nothing is inherited
 * except those handles, so neither the job handle nor the control pipe leaks
 * into the tree.
 */

#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0601
#endif
#if _WIN32_WINNT < 0x0600
#error "dsbot-proc-guard needs STARTUPINFOEXW and proc-thread attributes (Windows Vista or newer)"
#endif
#ifndef WINVER
#define WINVER _WIN32_WINNT
#endif

#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <string.h>
#include <wchar.h>

#define GUARD_MAX_MESSAGE (2u * 1024u * 1024u)
#define GUARD_CONNECT_TIMEOUT_MS 5000u
#define GUARD_LAUNCH_TIMEOUT_MS 30000u
#define GUARD_KILL_WAIT_MS 2000u
#define GUARD_MAX_JSON_DEPTH 32

static void *guard_alloc(size_t bytes)
{
    return HeapAlloc(GetProcessHeap(), 0, bytes == 0 ? 1 : bytes);
}

/* Every heap block allocated via guard_alloc() is wiped across its full
   allocated size (via HeapSize, independent of embedded NULs) before freeing,
   covering error returns, replaced keys, and grown buffers alike. */
static void guard_free(void *block)
{
    if (block != NULL) {
        HANDLE heap = GetProcessHeap();
        SIZE_T size = HeapSize(heap, 0, block);
        if (size != (SIZE_T)-1 && size > 0) {
            SecureZeroMemory(block, size);
        }
        HeapFree(heap, 0, block);
    }
}

/* ---------------------------------------------------------------- JSON in */

typedef struct {
    char *type;
    char *token;
    char *file;
    char *cwd;
    char **args;
    size_t argc;
    size_t args_cap;
    BOOL verbatim;
    BOOL has_grace;
    long long grace_ms;
} Message;

static void message_reset(Message *message)
{
    size_t i;
    guard_free(message->type);
    guard_free(message->token);
    guard_free(message->file);
    guard_free(message->cwd);
    for (i = 0; i < message->argc; i++) {
        guard_free(message->args[i]);
    }
    guard_free(message->args);
    memset(message, 0, sizeof(*message));
}

static void skip_ws(const char **cursor, const char *end)
{
    while (*cursor < end) {
        char c = **cursor;
        if (c != ' ' && c != '\t' && c != '\n' && c != '\r') {
            return;
        }
        *cursor += 1;
    }
}

static int hex_value(char c)
{
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}

static size_t utf8_encode(unsigned long point, char *out)
{
    if (point < 0x80u) {
        out[0] = (char)point;
        return 1;
    }
    if (point < 0x800u) {
        out[0] = (char)(0xC0u | (point >> 6));
        out[1] = (char)(0x80u | (point & 0x3Fu));
        return 2;
    }
    if (point < 0x10000u) {
        out[0] = (char)(0xE0u | (point >> 12));
        out[1] = (char)(0x80u | ((point >> 6) & 0x3Fu));
        out[2] = (char)(0x80u | (point & 0x3Fu));
        return 3;
    }
    out[0] = (char)(0xF0u | (point >> 18));
    out[1] = (char)(0x80u | ((point >> 12) & 0x3Fu));
    out[2] = (char)(0x80u | ((point >> 6) & 0x3Fu));
    out[3] = (char)(0x80u | (point & 0x3Fu));
    return 4;
}

/* A strict JSON string; escapes are decoded, never truncated. */
static BOOL json_string(const char **cursor, const char *end, char **out)
{
    const char *p = *cursor;
    const char *scan;
    char *buffer;
    size_t cap;
    size_t used = 0;

    if (p >= end || *p != '"') {
        return FALSE;
    }
    p += 1;
    scan = p;
    while (scan < end && *scan != '"') {
        if (*scan == '\\') {
            scan += 1;
            if (scan >= end) {
                return FALSE;
            }
        }
        scan += 1;
    }
    if (scan >= end) {
        return FALSE;
    }
    /* Decoded UTF-8 is always <= raw JSON literal length, avoiding O(n^2)
       allocation across arrays of many short arguments. */
    cap = (size_t)(scan - p) + 1;
    buffer = (char *)guard_alloc(cap);
    if (buffer == NULL) {
        return FALSE;
    }
    for (;;) {
        unsigned char c;
        if (p >= end) {
            guard_free(buffer);
            return FALSE;
        }
        c = (unsigned char)*p;
        if (c == '"') {
            p += 1;
            break;
        }
        if (c < 0x20u) {
            guard_free(buffer);
            return FALSE;
        }
        if (c != '\\') {
            buffer[used++] = (char)c;
            p += 1;
            continue;
        }
        p += 1;
        if (p >= end) {
            guard_free(buffer);
            return FALSE;
        }
        switch (*p) {
        case '"': buffer[used++] = '"'; p += 1; break;
        case '\\': buffer[used++] = '\\'; p += 1; break;
        case '/': buffer[used++] = '/'; p += 1; break;
        case 'b': buffer[used++] = '\b'; p += 1; break;
        case 'f': buffer[used++] = '\f'; p += 1; break;
        case 'n': buffer[used++] = '\n'; p += 1; break;
        case 'r': buffer[used++] = '\r'; p += 1; break;
        case 't': buffer[used++] = '\t'; p += 1; break;
        case 'u': {
            unsigned long point = 0;
            int digit;
            p += 1;
            for (digit = 0; digit < 4; digit++) {
                int value;
                if (p >= end) {
                    guard_free(buffer);
                    return FALSE;
                }
                value = hex_value(*p);
                if (value < 0) {
                    guard_free(buffer);
                    return FALSE;
                }
                point = (point << 4) | (unsigned long)value;
                p += 1;
            }
            if (point >= 0xD800u && point <= 0xDBFFu) {
                unsigned long low = 0;
                if ((size_t)(end - p) < 6 || p[0] != '\\' || p[1] != 'u') {
                    guard_free(buffer);
                    return FALSE;
                }
                p += 2;
                for (digit = 0; digit < 4; digit++) {
                    int value = hex_value(*p);
                    if (value < 0) {
                        guard_free(buffer);
                        return FALSE;
                    }
                    low = (low << 4) | (unsigned long)value;
                    p += 1;
                }
                if (low < 0xDC00u || low > 0xDFFFu) {
                    guard_free(buffer);
                    return FALSE;
                }
                point = 0x10000u + ((point - 0xD800u) << 10) + (low - 0xDC00u);
            } else if (point >= 0xDC00u && point <= 0xDFFFu) {
                /* A lone low surrogate names no character. */
                guard_free(buffer);
                return FALSE;
            }
            if (point == 0) {
                /* A NUL inside a path or an argument would cut it short. */
                guard_free(buffer);
                return FALSE;
            }
            used += utf8_encode(point, buffer + used);
            break;
        }
        default:
            guard_free(buffer);
            return FALSE;
        }
    }
    buffer[used] = '\0';
    *out = buffer;
    *cursor = p;
    return TRUE;
}

static BOOL json_skip_value(const char **cursor, const char *end, int depth);

static BOOL json_skip_number(const char **cursor, const char *end)
{
    const char *p = *cursor;
    const char *start = p;
    if (p < end && *p == '-') {
        p += 1;
    }
    if (p >= end || *p < '0' || *p > '9') {
        return FALSE;
    }
    if (*p == '0' && p + 1 < end && p[1] >= '0' && p[1] <= '9') {
        return FALSE;
    }
    while (p < end && *p >= '0' && *p <= '9') {
        p += 1;
    }
    if (p < end && *p == '.') {
        p += 1;
        if (p >= end || *p < '0' || *p > '9') {
            return FALSE;
        }
        while (p < end && *p >= '0' && *p <= '9') {
            p += 1;
        }
    }
    if (p < end && (*p == 'e' || *p == 'E')) {
        p += 1;
        if (p < end && (*p == '+' || *p == '-')) {
            p += 1;
        }
        if (p >= end || *p < '0' || *p > '9') {
            return FALSE;
        }
        while (p < end && *p >= '0' && *p <= '9') {
            p += 1;
        }
    }
    if (p == start) {
        return FALSE;
    }
    *cursor = p;
    return TRUE;
}

static BOOL json_literal(const char **cursor, const char *end, const char *text)
{
    size_t length = strlen(text);
    if ((size_t)(end - *cursor) < length || memcmp(*cursor, text, length) != 0) {
        return FALSE;
    }
    *cursor += length;
    return TRUE;
}

static BOOL json_skip_value(const char **cursor, const char *end, int depth)
{
    char *scratch = NULL;
    const char *p = *cursor;

    if (depth > GUARD_MAX_JSON_DEPTH) {
        return FALSE;
    }
    skip_ws(&p, end);
    if (p >= end) {
        return FALSE;
    }
    switch (*p) {
    case '"':
        if (!json_string(&p, end, &scratch)) {
            return FALSE;
        }
        guard_free(scratch);
        *cursor = p;
        return TRUE;
    case '{':
    case '[': {
        char close = (*p == '{') ? '}' : ']';
        p += 1;
        skip_ws(&p, end);
        if (p < end && *p == close) {
            p += 1;
            *cursor = p;
            return TRUE;
        }
        for (;;) {
            skip_ws(&p, end);
            if (close == '}') {
                if (!json_string(&p, end, &scratch)) {
                    return FALSE;
                }
                guard_free(scratch);
                scratch = NULL;
                skip_ws(&p, end);
                if (p >= end || *p != ':') {
                    return FALSE;
                }
                p += 1;
            }
            if (!json_skip_value(&p, end, depth + 1)) {
                return FALSE;
            }
            skip_ws(&p, end);
            if (p >= end) {
                return FALSE;
            }
            if (*p == ',') {
                p += 1;
                continue;
            }
            if (*p == close) {
                p += 1;
                *cursor = p;
                return TRUE;
            }
            return FALSE;
        }
    }
    case 't':
        if (!json_literal(&p, end, "true")) {
            return FALSE;
        }
        *cursor = p;
        return TRUE;
    case 'f':
        if (!json_literal(&p, end, "false")) {
            return FALSE;
        }
        *cursor = p;
        return TRUE;
    case 'n':
        if (!json_literal(&p, end, "null")) {
            return FALSE;
        }
        *cursor = p;
        return TRUE;
    default:
        if (!json_skip_number(&p, end)) {
            return FALSE;
        }
        *cursor = p;
        return TRUE;
    }
}

static BOOL json_integer(const char **cursor, const char *end, long long *out)
{
    const char *p = *cursor;
    BOOL negative = FALSE;
    long long value = 0;

    skip_ws(&p, end);
    if (p < end && *p == '-') {
        negative = TRUE;
        p += 1;
    }
    if (p >= end || *p < '0' || *p > '9') {
        return FALSE;
    }
    while (p < end && *p >= '0' && *p <= '9') {
        if (value > 100000000LL) {
            return FALSE;
        }
        value = value * 10 + (*p - '0');
        p += 1;
    }
    if (p < end && (*p == '.' || *p == 'e' || *p == 'E')) {
        return FALSE;
    }
    skip_ws(&p, end);
    *out = negative ? -value : value;
    *cursor = p;
    return TRUE;
}

static BOOL json_string_array(const char **cursor, const char *end, Message *message)
{
    const char *p = *cursor;

    if (p >= end || *p != '[') {
        return FALSE;
    }
    p += 1;
    skip_ws(&p, end);
    if (p < end && *p == ']') {
        *cursor = p + 1;
        return TRUE;
    }
    for (;;) {
        char *item = NULL;
        skip_ws(&p, end);
        if (!json_string(&p, end, &item)) {
            return FALSE;
        }
        if (message->argc == message->args_cap) {
            size_t cap = message->args_cap == 0 ? 8 : message->args_cap * 2;
            char **grown = (char **)guard_alloc(cap * sizeof(char *));
            if (grown == NULL) {
                guard_free(item);
                return FALSE;
            }
            if (message->args != NULL) {
                memcpy(grown, message->args, message->argc * sizeof(char *));
                guard_free(message->args);
            }
            message->args = grown;
            message->args_cap = cap;
        }
        message->args[message->argc++] = item;
        skip_ws(&p, end);
        if (p >= end) {
            return FALSE;
        }
        if (*p == ',') {
            p += 1;
            continue;
        }
        if (*p == ']') {
            *cursor = p + 1;
            return TRUE;
        }
        return FALSE;
    }
}

static BOOL json_verbatim(const char **cursor, const char *end, Message *message)
{
    const char *p = *cursor;

    skip_ws(&p, end);
    if (json_literal(&p, end, "true")) {
        message->verbatim = TRUE;
    } else if (json_literal(&p, end, "false")) {
        message->verbatim = FALSE;
    } else {
        return FALSE;
    }
    skip_ws(&p, end);
    *cursor = p;
    return TRUE;
}

/* One JSON object; unknown keys are validated and dropped. */
static BOOL parse_message(const char *text, size_t length, Message *message)
{
    const char *p = text;
    const char *end = text + length;
    char *key = NULL;

    memset(message, 0, sizeof(*message));
    skip_ws(&p, end);
    if (p >= end || *p != '{') {
        return FALSE;
    }
    p += 1;
    skip_ws(&p, end);
    if (p < end && *p == '}') {
        /* No type, nothing to do. */
        return FALSE;
    }
    for (;;) {
        skip_ws(&p, end);
        if (!json_string(&p, end, &key)) {
            message_reset(message);
            return FALSE;
        }
        skip_ws(&p, end);
        if (p >= end || *p != ':') {
            guard_free(key);
            message_reset(message);
            return FALSE;
        }
        p += 1;
        skip_ws(&p, end);
        if (strcmp(key, "type") == 0 || strcmp(key, "token") == 0 || strcmp(key, "file") == 0
            || strcmp(key, "cwd") == 0) {
            char *value = NULL;
            char **slot = strcmp(key, "type") == 0 ? &message->type
                : strcmp(key, "token") == 0 ? &message->token
                : strcmp(key, "file") == 0 ? &message->file : &message->cwd;
            if (!json_string(&p, end, &value)) {
                guard_free(key);
                message_reset(message);
                return FALSE;
            }
            guard_free(*slot);
            *slot = value;
        } else if (strcmp(key, "args") == 0) {
            if (!json_string_array(&p, end, message)) {
                guard_free(key);
                message_reset(message);
                return FALSE;
            }
        } else if (strcmp(key, "verbatim") == 0) {
            if (!json_verbatim(&p, end, message)) {
                guard_free(key);
                message_reset(message);
                return FALSE;
            }
        } else if (strcmp(key, "graceMs") == 0) {
            if (!json_integer(&p, end, &message->grace_ms)) {
                guard_free(key);
                message_reset(message);
                return FALSE;
            }
            message->has_grace = TRUE;
        } else {
            if (!json_skip_value(&p, end, 0)) {
                guard_free(key);
                message_reset(message);
                return FALSE;
            }
        }
        guard_free(key);
        key = NULL;
        skip_ws(&p, end);
        if (p >= end) {
            message_reset(message);
            return FALSE;
        }
        if (*p == ',') {
            p += 1;
            continue;
        }
        if (*p == '}') {
            p += 1;
            break;
        }
        message_reset(message);
        return FALSE;
    }
    skip_ws(&p, end);
    if (p != end || message->type == NULL) {
        message_reset(message);
        return FALSE;
    }
    return TRUE;
}

/* ------------------------------------------------------------- stop state */

typedef struct {
    BOOL stopping;
    BOOL killed;
    ULONGLONG deadline;
} StopState;

/* A frame from the Host while the target runs: stop(graceMs) or kill.
   Returns FALSE on malformed JSON so the caller fails closed. */
static BOOL apply_command(const char *text, size_t length, StopState *state)
{
    Message command;
    BOOL ok;

    memset(&command, 0, sizeof(command));
    ok = parse_message(text, length, &command);
    if (ok) {
        if (strcmp(command.type, "kill") == 0) {
            state->killed = TRUE;
        } else if (strcmp(command.type, "stop") == 0) {
            long long grace = command.has_grace ? command.grace_ms : 0;
            ULONGLONG deadline;
            if (grace < 0) {
                grace = 0;
            }
            deadline = GetTickCount64() + (ULONGLONG)grace;
            if (!state->stopping || deadline < state->deadline) {
                state->stopping = TRUE;
                state->deadline = deadline;
            }
            if (grace <= 0) {
                state->killed = TRUE;
            }
        }
    }
    message_reset(&command);
    return ok;
}

/* --------------------------------------------------------------- wide text */
static WCHAR *wide_from_utf8(const char *text)
{
    int size;
    WCHAR *wide;

    if (text == NULL) {
        return NULL;
    }
    size = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, text, -1, NULL, 0);
    if (size <= 0) {
        return NULL;
    }
    wide = (WCHAR *)guard_alloc((size_t)size * sizeof(WCHAR));
    if (wide == NULL) {
        return NULL;
    }
    if (MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, text, -1, wide, size) != size) {
        guard_free(wide);
        return NULL;
    }
    return wide;
}

typedef struct {
    WCHAR *text;
    size_t length;
    size_t cap;
} WideText;

/* For the token: the greeting is JSON, so it travels as UTF-8. */
static char *utf8_from_wide(const WCHAR *text)
{
    int size;
    char *narrow;

    size = WideCharToMultiByte(CP_UTF8, 0, text, -1, NULL, 0, NULL, NULL);
    if (size <= 0) {
        return NULL;
    }
    narrow = (char *)guard_alloc((size_t)size);
    if (narrow == NULL) {
        return NULL;
    }
    if (WideCharToMultiByte(CP_UTF8, 0, text, -1, narrow, size, NULL, NULL) != size) {
        guard_free(narrow);
        return NULL;
    }
    return narrow;
}
static BOOL wide_reserve(WideText *target, size_t extra)
{
    size_t cap;
    WCHAR *grown;

    if (target->length + extra + 1 <= target->cap) {
        return TRUE;
    }
    cap = target->cap == 0 ? 256 : target->cap;
    while (cap < target->length + extra + 1) {
        cap *= 2;
    }
    grown = (WCHAR *)guard_alloc(cap * sizeof(WCHAR));
    if (grown == NULL) {
        return FALSE;
    }
    if (target->text != NULL) {
        if (target->length > 0) {
            memcpy(grown, target->text, target->length * sizeof(WCHAR));
        }
        guard_free(target->text);
    }
    target->text = grown;
    target->cap = cap;
    return TRUE;
}

static BOOL wide_append(WideText *target, const WCHAR *text, size_t count)
{
    if (!wide_reserve(target, count)) {
        return FALSE;
    }
    memcpy(target->text + target->length, text, count * sizeof(WCHAR));
    target->length += count;
    return TRUE;
}

static BOOL wide_push(WideText *target, WCHAR c)
{
    return wide_append(target, &c, 1);
}

static BOOL needs_quotes(const WCHAR *arg)
{
    const WCHAR *p;
    if (arg[0] == L'\0') {
        return TRUE;
    }
    for (p = arg; *p != L'\0'; p++) {
        if (*p == L' ' || *p == L'\t' || *p == L'\n' || *p == L'\v' || *p == L'"') {
            return TRUE;
        }
    }
    return FALSE;
}

/* The escaping CommandLineToArgvW undoes, so the target parses what we meant. */
static BOOL append_quoted(WideText *target, const WCHAR *arg)
{
    const WCHAR *p;

    if (!wide_push(target, L'"')) {
        return FALSE;
    }
    for (p = arg; *p != L'\0'; p++) {
        size_t backslashes = 0;
        while (*p == L'\\') {
            backslashes += 1;
            p += 1;
        }
        if (*p == L'\0') {
            size_t i;
            for (i = 0; i < backslashes * 2; i++) {
                if (!wide_push(target, L'\\')) {
                    return FALSE;
                }
            }
            break;
        }
        if (*p == L'"') {
            size_t i;
            for (i = 0; i < backslashes * 2 + 1; i++) {
                if (!wide_push(target, L'\\')) {
                    return FALSE;
                }
            }
            if (!wide_push(target, L'"')) {
                return FALSE;
            }
            continue;
        }
        while (backslashes > 0) {
            if (!wide_push(target, L'\\')) {
                return FALSE;
            }
            backslashes -= 1;
        }
        if (!wide_push(target, *p)) {
            return FALSE;
        }
    }
    return wide_push(target, L'"');
}

static BOOL append_argument(WideText *target, const WCHAR *arg, BOOL verbatim)
{
    if (!verbatim) {
        return needs_quotes(arg) ? append_quoted(target, arg) : wide_append(target, arg, wcslen(arg));
    }
    return wide_append(target, arg, wcslen(arg));
}

/* "file" "arg0" "arg1" ... exactly as the target's CRT takes it apart.
   `file` (argv[0]) is always quoted when needed; when `verbatim` is TRUE,
   `args` are joined verbatim to match Node/libuv's windowsVerbatimArguments. */
static WCHAR *build_command_line(const WCHAR *file, WCHAR *const *args, size_t argc, BOOL verbatim)
{
    WideText line;
    size_t i;

    memset(&line, 0, sizeof(line));
    if (!append_argument(&line, file, FALSE)) {
        guard_free(line.text);
        return NULL;
    }
    for (i = 0; i < argc; i++) {
        if (!wide_push(&line, L' ') || !append_argument(&line, args[i], verbatim)) {
            guard_free(line.text);
            return NULL;
        }
    }
    if (!wide_push(&line, L'\0')) {
        guard_free(line.text);
        return NULL;
    }
    return line.text;
}

/* ----------------------------------------------------------------- control */

typedef struct {
    HANDLE pipe;
    HANDLE write_event;
    BOOL broken;
} Channel;

static BOOL channel_send(Channel *channel, const char *text, size_t length)
{
    OVERLAPPED overlapped;
    DWORD written = 0;

    if (channel->broken || channel->pipe == INVALID_HANDLE_VALUE) {
        return FALSE;
    }
    memset(&overlapped, 0, sizeof(overlapped));
    overlapped.hEvent = channel->write_event;
    /* A finished write leaves its event set; without this reset the next wait
       on it would return before the next write had finished. */
    ResetEvent(channel->write_event);
    if (!WriteFile(channel->pipe, text, (DWORD)length, &written, &overlapped)) {
        DWORD error = GetLastError();
        if (error != ERROR_IO_PENDING) {
            channel->broken = TRUE;
            return FALSE;
        }
        if (WaitForSingleObject(channel->write_event, GUARD_KILL_WAIT_MS) != WAIT_OBJECT_0) {
            DWORD ignored = 0;
            CancelIoEx(channel->pipe, &overlapped);
            GetOverlappedResult(channel->pipe, &overlapped, &ignored, TRUE);
            channel->broken = TRUE;
            return FALSE;
        }
        if (!GetOverlappedResult(channel->pipe, &overlapped, &written, FALSE)) {
            channel->broken = TRUE;
            return FALSE;
        }
    }
    if (written != (DWORD)length) {
        channel->broken = TRUE;
        return FALSE;
    }
    return TRUE;
}

static char *append_text(char *buffer, size_t cap, size_t *used, const char *text)
{
    size_t length = strlen(text);
    if (*used + length >= cap) {
        length = cap - 1 - *used;
    }
    memcpy(buffer + *used, text, length);
    *used += length;
    return buffer;
}

static char *append_number(char *buffer, size_t cap, size_t *used, unsigned long long value)
{
    char digits[24];
    size_t count = 0;

    if (value == 0) {
        digits[count++] = '0';
    }
    while (value > 0) {
        digits[count++] = (char)('0' + (int)(value % 10u));
        value /= 10u;
    }
    while (count > 0 && *used + 1 < cap) {
        buffer[(*used)++] = digits[--count];
    }
    return buffer;
}

static void channel_started(Channel *channel, DWORD pid)
{
    char line[128];
    size_t used = 0;

    append_text(line, sizeof(line), &used, "{\"type\":\"started\",\"pid\":");
    append_number(line, sizeof(line), &used, (unsigned long long)pid);
    append_text(line, sizeof(line), &used, "}\n");
    channel_send(channel, line, used);
}

static void channel_error(Channel *channel, const char *stage, DWORD error)
{
    char line[160];
    size_t used = 0;

    append_text(line, sizeof(line), &used, "{\"type\":\"error\",\"stage\":\"");
    append_text(line, sizeof(line), &used, stage);
    append_text(line, sizeof(line), &used, "\",\"win32Error\":");
    append_number(line, sizeof(line), &used, (unsigned long long)error);
    append_text(line, sizeof(line), &used, "}\n");
    channel_send(channel, line, used);
}

static void channel_exited(Channel *channel, DWORD code, const char *reason)
{
    char line[160];
    size_t used = 0;

    append_text(line, sizeof(line), &used, "{\"type\":\"exited\",\"exitCode\":");
    append_number(line, sizeof(line), &used, (unsigned long long)code);
    append_text(line, sizeof(line), &used, ",\"reason\":\"");
    append_text(line, sizeof(line), &used, reason);
    append_text(line, sizeof(line), &used, "\"}\n");
    channel_send(channel, line, used);
}

/* ------------------------------------------------------------------ reader */

typedef struct {
    HANDLE pipe;
    HANDLE event;
    char *buffer;
    size_t cap;
    size_t used;
    OVERLAPPED overlapped;
    BOOL pending;
    BOOL closed;
} Reader;

static BOOL reader_arm(Reader *reader)
{
    DWORD got = 0;

    if (reader->closed) {
        return FALSE;
    }
    if (reader->pending) {
        return TRUE;
    }
    if (reader->used >= reader->cap) {
        /* A frame larger than the limit never ends: refuse instead of growing. */
        reader->closed = TRUE;
        return FALSE;
    }
    memset(&reader->overlapped, 0, sizeof(reader->overlapped));
    reader->overlapped.hEvent = reader->event;
    ResetEvent(reader->event);
    if (ReadFile(reader->pipe, reader->buffer + reader->used, (DWORD)(reader->cap - reader->used), &got,
                 &reader->overlapped)) {
        reader->pending = TRUE;
        return TRUE;
    }
    if (GetLastError() == ERROR_IO_PENDING) {
        reader->pending = TRUE;
        return TRUE;
    }
    reader->closed = TRUE;
    return FALSE;
}

/* TRUE when new bytes arrived; *eof says the pipe is gone. */
static BOOL reader_finish(Reader *reader, BOOL *eof)
{
    DWORD got = 0;

    *eof = FALSE;
    if (reader->closed) {
        *eof = TRUE;
        return FALSE;
    }
    if (!reader->pending) {
        return TRUE;
    }
    reader->pending = FALSE;
    if (!GetOverlappedResult(reader->pipe, &reader->overlapped, &got, FALSE)) {
        reader->closed = TRUE;
        *eof = TRUE;
        return FALSE;
    }
    if (got == 0) {
        reader->closed = TRUE;
        *eof = TRUE;
        return FALSE;
    }
    reader->used += got;
    return TRUE;
}

/* Copy one complete line into an owned buffer before shifting the tail down,
   so coalesced frames in a single ReadFile chunk never overwrite the returned
   frame. Consumed bytes in reader->buffer are securely zeroed so launch
   arguments/prompts do not linger in memory. Caller frees *line with
   guard_free(). */
static BOOL reader_line(Reader *reader, char **line, size_t *length)
{
    char *newline = (char *)memchr(reader->buffer, '\n', reader->used);
    char *copy;
    size_t size;
    size_t consumed;
    size_t rest;

    if (newline == NULL) {
        return FALSE;
    }
    size = (size_t)(newline - reader->buffer);
    if (size > 0 && reader->buffer[size - 1] == '\r') {
        size -= 1;
    }
    copy = (char *)guard_alloc(size + 1);
    if (copy == NULL) {
        reader->closed = TRUE;
        return FALSE;
    }
    if (size > 0) {
        memcpy(copy, reader->buffer, size);
    }
    copy[size] = '\0';
    consumed = (size_t)(newline - reader->buffer) + 1;
    rest = reader->used - consumed;
    if (rest > 0) {
        memmove(reader->buffer, newline + 1, rest);
    }
    SecureZeroMemory(reader->buffer + rest, consumed);
    reader->used = rest;
    *line = copy;
    *length = size;
    return TRUE;
}

static BOOL valid_token(const char *token)
{
    size_t i;

    if (token == NULL || token[0] == '\0') {
        return FALSE;
    }
    for (i = 0; token[i] != '\0'; i++) {
        char c = token[i];
        BOOL ok = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'z')
            || (c >= 'A' && c <= 'Z') || c == '-' || c == '_';
        if (!ok) {
            return FALSE;
        }
    }
    return i <= 512;
}

/* ---------------------------------------------------------------- launcher */

static HANDLE connect_control_pipe(const WCHAR *name)
{
    ULONGLONG started = GetTickCount64();

    for (;;) {
        HANDLE pipe = CreateFileW(name, GENERIC_READ | GENERIC_WRITE, 0, NULL, OPEN_EXISTING,
                                  FILE_FLAG_OVERLAPPED, NULL);
        DWORD error;
        if (pipe != INVALID_HANDLE_VALUE) {
            return pipe;
        }
        error = GetLastError();
        if (error != ERROR_FILE_NOT_FOUND && error != ERROR_PIPE_BUSY) {
            return INVALID_HANDLE_VALUE;
        }
        if (GetTickCount64() - started >= GUARD_CONNECT_TIMEOUT_MS) {
            return INVALID_HANDLE_VALUE;
        }
        Sleep(5);
    }
}

static void terminate_tree(HANDLE job, HANDLE process)
{
    if (job != NULL) {
        TerminateJobObject(job, 1);
    }
    if (process != NULL) {
        WaitForSingleObject(process, GUARD_KILL_WAIT_MS);
    }
}

int wmain(int argc, wchar_t **argv)
{
    const WCHAR *pipe_name = NULL;
    WCHAR token[512];
    DWORD token_length;
    char *token_utf8 = NULL;
    HANDLE pipe = INVALID_HANDLE_VALUE;
    HANDLE write_event = NULL;
    HANDLE read_event = NULL;
    Channel channel;
    Reader reader;
    Message launch;
    Message reply;
    PROCESS_INFORMATION process;
    STARTUPINFOEXW startup;
    LPPROC_THREAD_ATTRIBUTE_LIST attributes = NULL;
    SIZE_T attributes_size = 0;
    HANDLE job = NULL;
    HANDLE std_handles[3];
    HANDLE resolved_std[3];
    DWORD std_ids[3];
    size_t std_count = 0;
    size_t std_index;
    BOOL inherit = FALSE;
    WCHAR *file_wide = NULL;
    WCHAR *cwd_wide = NULL;
    WCHAR **args_wide = NULL;
    size_t args_count = 0;
    size_t i;
    WCHAR *command_line = NULL;
    StopState state;
    BOOL exit_reported = FALSE;
    BOOL killed = FALSE;
    BOOL lost = FALSE;
    DWORD exit_code = 1;
    int status = 1;

    memset(&channel, 0, sizeof(channel));
    memset(&reader, 0, sizeof(reader));
    memset(&launch, 0, sizeof(launch));
    memset(&process, 0, sizeof(process));
    memset(&startup, 0, sizeof(startup));
    startup.StartupInfo.cb = sizeof(startup);

    for (i = 1; (int)i < argc; i++) {
        if (wcscmp(argv[i], L"--pipe") == 0 && (int)i + 1 < argc) {
            pipe_name = argv[++i];
        } else {
            return 2;
        }
    }
    if (pipe_name == NULL) {
        return 2;
    }

    token_length = GetEnvironmentVariableW(L"DSBOT_GUARD_TOKEN", token, 512);
    if (token_length == 0 || token_length >= 512) {
        return 3;
    }
    /* The target must never see the token: not in its environment, and (see
       below) not in its command line either. */
    SetEnvironmentVariableW(L"DSBOT_GUARD_TOKEN", NULL);
    token_utf8 = utf8_from_wide(token);
    SecureZeroMemory(token, sizeof(token));
    if (token_utf8 == NULL || !valid_token(token_utf8)) {
        if (token_utf8 != NULL) {
            SecureZeroMemory(token_utf8, strlen(token_utf8));
            guard_free(token_utf8);
        }
        return 3;
    }

    pipe = connect_control_pipe(pipe_name);
    if (pipe == INVALID_HANDLE_VALUE) {
        SecureZeroMemory(token_utf8, strlen(token_utf8));
        guard_free(token_utf8);
        return 4;
    }
    /* The job and the pipe stay ours alone. */
    SetHandleInformation(pipe, HANDLE_FLAG_INHERIT, 0);
    write_event = CreateEventW(NULL, TRUE, FALSE, NULL);
    read_event = CreateEventW(NULL, TRUE, FALSE, NULL);
    if (write_event == NULL || read_event == NULL) {
        SecureZeroMemory(token_utf8, strlen(token_utf8));
        guard_free(token_utf8);
        status = 5;
        goto cleanup;
    }
    channel.pipe = pipe;
    channel.write_event = write_event;

    {
        char greeting[1024];
        size_t used = 0;
        BOOL sent;
        append_text(greeting, sizeof(greeting), &used, "{\"type\":\"hello\",\"token\":\"");
        append_text(greeting, sizeof(greeting), &used, token_utf8);
        append_text(greeting, sizeof(greeting), &used, "\"}\n");
        sent = channel_send(&channel, greeting, used);
        SecureZeroMemory(greeting, sizeof(greeting));
        SecureZeroMemory(token_utf8, strlen(token_utf8));
        guard_free(token_utf8);
        token_utf8 = NULL;
        if (!sent) {
            status = 6;
            goto cleanup;
        }
    }

    reader.pipe = pipe;
    reader.event = read_event;
    reader.cap = GUARD_MAX_MESSAGE;
    reader.buffer = (char *)guard_alloc(reader.cap);
    if (reader.buffer == NULL) {
        status = 7;
        goto cleanup;
    }

    /* The Host sends launch as soon as it has authenticated us. */
    {
        ULONGLONG started = GetTickCount64();
        BOOL have_launch = FALSE;
        BOOL aborted = FALSE;
        while (!have_launch && !aborted) {
            char *line = NULL;
            size_t length = 0;
            ULONGLONG now;
            DWORD wait;

            while (reader_line(&reader, &line, &length)) {
                memset(&reply, 0, sizeof(reply));
                if (!parse_message(line, length, &reply)) {
                    guard_free(line);
                    message_reset(&reply);
                    aborted = TRUE;
                    break;
                }
                guard_free(line);
                if (strcmp(reply.type, "launch") == 0) {
                    launch = reply;
                    have_launch = TRUE;
                    break;
                }
                message_reset(&reply);
                /* Pre-launch kill or unexpected frame: fail closed immediately. */
                aborted = TRUE;
                break;
            }
            if (have_launch || aborted) {
                break;
            }
            if (!reader_arm(&reader)) {
                break;
            }
            now = GetTickCount64();
            if (now - started >= GUARD_LAUNCH_TIMEOUT_MS) {
                break;
            }
            wait = (DWORD)(GUARD_LAUNCH_TIMEOUT_MS - (now - started));
            if (WaitForSingleObject(read_event, wait) != WAIT_OBJECT_0) {
                break;
            }
            {
                BOOL eof = FALSE;
                if (!reader_finish(&reader, &eof) && eof) {
                    break;
                }
            }
        }
        if (!have_launch) {
            status = 8;
            goto cleanup;
        }
    }

    if (launch.file == NULL) {
        status = 9;
        goto cleanup;
    }
    file_wide = wide_from_utf8(launch.file);
    if (launch.cwd != NULL) {
        cwd_wide = wide_from_utf8(launch.cwd);
    }
    if (file_wide == NULL || (launch.cwd != NULL && cwd_wide == NULL)) {
        status = 9;
        goto cleanup;
    }
    if (launch.argc > 0) {
        args_wide = (WCHAR **)guard_alloc(launch.argc * sizeof(WCHAR *));
        if (args_wide == NULL) {
            status = 9;
            goto cleanup;
        }
        for (i = 0; i < launch.argc; i++) {
            args_wide[i] = wide_from_utf8(launch.args[i]);
            if (args_wide[i] == NULL) {
                status = 9;
                goto cleanup;
            }
            args_count += 1;
        }
    }
    command_line = build_command_line(file_wide, args_wide, args_count, launch.verbatim);

    job = CreateJobObjectW(NULL, NULL);
    if (job == NULL) {
        channel_error(&channel, "create_job", GetLastError());
        status = 10;
        goto cleanup;
    }
    SetHandleInformation(job, HANDLE_FLAG_INHERIT, 0);
    {
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits;
        memset(&limits, 0, sizeof(limits));
        /* The whole point: when the last job handle closes, everything in the
           job dies. No breakaway flag, so a descendant cannot leave. */
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits, sizeof(limits))) {
            channel_error(&channel, "job_limits", GetLastError());
            status = 10;
            goto cleanup;
        }
    }
    if (command_line == NULL) {
        channel_error(&channel, "command_line", ERROR_NOT_ENOUGH_MEMORY);
        status = 10;
        goto cleanup;
    }

    /* Only the standard handles the target may see. A duplicated value in the
       attribute list makes CreateProcessW fail, so each handle joins once, and
       only handles actually in the list are wired into StartupInfo. */
    std_ids[0] = STD_INPUT_HANDLE;
    std_ids[1] = STD_OUTPUT_HANDLE;
    std_ids[2] = STD_ERROR_HANDLE;
    resolved_std[0] = INVALID_HANDLE_VALUE;
    resolved_std[1] = INVALID_HANDLE_VALUE;
    resolved_std[2] = INVALID_HANDLE_VALUE;
    for (std_index = 0; std_index < 3; std_index++) {
        HANDLE handle = GetStdHandle(std_ids[std_index]);
        size_t seen;
        BOOL duplicate = FALSE;

        if (handle == NULL || handle == INVALID_HANDLE_VALUE) {
            continue;
        }
        if (GetFileType(handle) == FILE_TYPE_UNKNOWN) {
            continue;
        }
        for (seen = 0; seen < std_count; seen++) {
            if (std_handles[seen] == handle) {
                duplicate = TRUE;
                break;
            }
        }
        if (duplicate) {
            resolved_std[std_index] = handle;
            continue;
        }
        if (!SetHandleInformation(handle, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT)) {
            continue;
        }
        std_handles[std_count++] = handle;
        resolved_std[std_index] = handle;
    }
    if (std_count > 0) {
        inherit = TRUE;
        startup.StartupInfo.dwFlags |= STARTF_USESTDHANDLES;
        startup.StartupInfo.hStdInput = resolved_std[0];
        startup.StartupInfo.hStdOutput = resolved_std[1];
        startup.StartupInfo.hStdError = resolved_std[2];
        InitializeProcThreadAttributeList(NULL, 1, 0, &attributes_size);
        attributes = (LPPROC_THREAD_ATTRIBUTE_LIST)guard_alloc(attributes_size);
        if (attributes == NULL || !InitializeProcThreadAttributeList(attributes, 1, 0, &attributes_size)
            || !UpdateProcThreadAttribute(attributes, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, std_handles,
                                          std_count * sizeof(HANDLE), NULL, NULL)) {
            channel_error(&channel, "handle_list", GetLastError());
            status = 11;
            goto cleanup;
        }
        startup.lpAttributeList = attributes;
    }

    if (!CreateProcessW(file_wide, command_line, NULL, NULL, inherit,
                        CREATE_SUSPENDED | CREATE_NO_WINDOW | EXTENDED_STARTUPINFO_PRESENT, NULL,
                        cwd_wide, &startup.StartupInfo, &process)) {
        channel_error(&channel, "create_process", GetLastError());
        status = 12;
        goto cleanup;
    }
    if (attributes != NULL) {
        DeleteProcThreadAttributeList(attributes);
        guard_free(attributes);
        attributes = NULL;
    }
    /* Wipe and release launch payload immediately so long-running guards hold
       zero argument/prompt copies in memory while the target runs. */
    for (i = 0; i < args_count; i++) {
        guard_free(args_wide[i]);
    }
    guard_free(args_wide);
    args_wide = NULL;
    args_count = 0;
    guard_free(file_wide);
    file_wide = NULL;
    guard_free(cwd_wide);
    cwd_wide = NULL;
    guard_free(command_line);
    command_line = NULL;
    message_reset(&launch);

    /* Suspended: it has started nothing yet, so binding it first is what makes
       the job cover everything it will ever create. */
    if (!AssignProcessToJobObject(job, process.hProcess)) {
        DWORD error = GetLastError();
        TerminateProcess(process.hProcess, 1);
        WaitForSingleObject(process.hProcess, GUARD_KILL_WAIT_MS);
        CloseHandle(process.hThread);
        CloseHandle(process.hProcess);
        memset(&process, 0, sizeof(process));
        channel_error(&channel, "assign_job", error);
        status = 13;
        goto cleanup;
    }
    if (ResumeThread(process.hThread) == (DWORD)-1) {
        DWORD error = GetLastError();
        terminate_tree(job, process.hProcess);
        CloseHandle(process.hThread);
        CloseHandle(process.hProcess);
        memset(&process, 0, sizeof(process));
        channel_error(&channel, "resume_thread", error);
        status = 14;
        goto cleanup;
    }
    CloseHandle(process.hThread);
    process.hThread = NULL;

    /* Give the handles away: holding our copies would keep the Host waiting for
       an EOF that never comes. */
    for (std_index = 0; std_index < std_count; std_index++) {
        CloseHandle(std_handles[std_index]);
    }
    channel_started(&channel, process.dwProcessId);

    memset(&state, 0, sizeof(state));
    if (channel.broken) {
        lost = TRUE;
    }
    while (!lost) {
        char *line = NULL;
        size_t length = 0;
        DWORD wait;
        HANDLE handles[2];
        DWORD count = 0;
        DWORD ready;

        /* Anything that arrived together with the previous chunk counts too. */
        while (!state.killed && reader_line(&reader, &line, &length)) {
            BOOL ok = apply_command(line, length, &state);
            guard_free(line);
            if (!ok) {
                /* Malformed control frame: fail closed. */
                state.killed = TRUE;
                break;
            }
        }
        if (state.killed) {
            killed = TRUE;
            break;
        }
        if (state.stopping) {
            ULONGLONG now = GetTickCount64();
            if (now >= state.deadline) {
                killed = TRUE;
                break;
            }
            wait = (DWORD)(state.deadline - now);
        } else {
            wait = INFINITE;
        }
        handles[count++] = process.hProcess;
        if (!reader.closed) {
            if (!reader_arm(&reader)) {
                lost = TRUE;
                break;
            }
            handles[count++] = read_event;
        }
        ready = WaitForMultipleObjects(count, handles, FALSE, wait);
        if (ready == WAIT_OBJECT_0) {
            break;
        }
        if (count == 2 && ready == WAIT_OBJECT_0 + 1) {
            BOOL eof = FALSE;
            (void)reader_finish(&reader, &eof);
            if (eof) {
                /* The Host died: no one is left to own this tree. */
                lost = TRUE;
                break;
            }
            continue;
        }
        if (ready == WAIT_TIMEOUT) {
            killed = TRUE;
            break;
        }
        lost = TRUE;
        break;
    }

    if (lost) {
        /* Fail closed: the Host cannot say anything more, so nothing may live on. */
        terminate_tree(job, process.hProcess);
        CloseHandle(job);
        job = NULL;
        CloseHandle(process.hProcess);
        process.hProcess = NULL;
        status = 1;
        goto cleanup;
    }
    if (killed) {
        terminate_tree(job, process.hProcess);
        GetExitCodeProcess(process.hProcess, &exit_code);
        channel_exited(&channel, exit_code, "killed");
        exit_reported = TRUE;
        CloseHandle(job);
        job = NULL;
        CloseHandle(process.hProcess);
        process.hProcess = NULL;
        status = 1;
        goto cleanup;
    }
    if (WaitForSingleObject(process.hProcess, 0) == WAIT_OBJECT_0) {
        GetExitCodeProcess(process.hProcess, &exit_code);
        /* Leftover descendants go with it before we tell the Host we are done. */
        TerminateJobObject(job, 1);
        channel_exited(&channel, exit_code, state.stopping ? "graceful" : "normal");
        exit_reported = TRUE;
        CloseHandle(job);
        job = NULL;
        CloseHandle(process.hProcess);
        process.hProcess = NULL;
        status = (int)exit_code;
        goto cleanup;
    }

cleanup:
    if (!exit_reported) {
        /* Any path that ends here owns a tree that must not survive. */
        terminate_tree(job, process.hProcess);
    }
    /* Cancel and drain any pending overlapped ReadFile BEFORE closing events or
       freeing reader.buffer / unwinding reader.overlapped from the stack. */
    if (pipe != INVALID_HANDLE_VALUE) {
        if (reader.pending) {
            DWORD drained = 0;
            CancelIoEx(pipe, &reader.overlapped);
            (void)GetOverlappedResult(pipe, &reader.overlapped, &drained, TRUE);
            if (drained > 0 && drained <= reader.cap - reader.used) {
                reader.used += drained;
            }
            reader.pending = FALSE;
        }
        CloseHandle(pipe);
        pipe = INVALID_HANDLE_VALUE;
    }
    if (write_event != NULL) {
        CloseHandle(write_event);
    }
    if (read_event != NULL) {
        CloseHandle(read_event);
    }
    if (attributes != NULL) {
        DeleteProcThreadAttributeList(attributes);
        guard_free(attributes);
    }
    if (job != NULL) {
        CloseHandle(job);
    }
    if (process.hThread != NULL) {
        CloseHandle(process.hThread);
    }
    if (process.hProcess != NULL) {
        CloseHandle(process.hProcess);
    }
    if (reader.buffer != NULL) {
        /* Consumed frames were already scrubbed in reader_line(); scrub any
           unconsumed tail and release directly without faulting untouched pages
           of the 2 MiB reserve. */
        if (reader.used > 0) {
            SecureZeroMemory(reader.buffer, reader.used);
        }
        HeapFree(GetProcessHeap(), 0, reader.buffer);
    }
    for (i = 0; i < args_count; i++) {
        guard_free(args_wide[i]);
    }
    guard_free(args_wide);
    guard_free(file_wide);
    guard_free(cwd_wide);
    guard_free(command_line);
    message_reset(&launch);
    return status;
}
