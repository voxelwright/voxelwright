// Preloaded into the private sway of test/lib/screen165.mjs, built by that module with gcc into a temporary folder;
// REFRESH_NS comes from its command line. A headless output is not a display, and this makes it one in three ways:
//   - it presents without saying its refresh interval, so Chrome falls back to 60 Hz: the interval is said in every
//     `wp_presentation_feedback.presented` event;
//   - its "vsync" is a whole-millisecond timer started by each commit (6 ms and whatever the commit took, so 6.2 to
//     7 ms by the machine's load): that one timer is kept on a fixed 164.9 Hz grid by a timerfd instead;
//   - it says a frame was shown when it had drawn it, 1 to 5 ms after the refresh by how busy the graphics card is, and
//     Chrome times its frames by that: a picture on every second refresh read as gaps of 9 to 16 ms (#2590). A display
//     shows a frame on its refresh, so the time said is the grid's.
#define _GNU_SOURCE
#include <dlfcn.h>
#include <stdarg.h>
#include <stdint.h>
#include <string.h>
#include <sys/timerfd.h>
#include <time.h>
#include <unistd.h>
struct wl_resource;
struct wl_event_loop;
struct wl_event_source;
typedef int (*timer_fn)(void *);
typedef int (*fd_fn)(int, uint32_t, void *);
const char *wl_resource_get_class(struct wl_resource *r);
void wl_resource_post_event_array(struct wl_resource *r, uint32_t op, void *args);
struct wl_event_source *wl_event_loop_add_fd(struct wl_event_loop *loop, int fd, uint32_t mask, fd_fn fn, void *data);
union arg { int32_t i; uint32_t u; const char *s; void *p; };

void wl_resource_post_event(struct wl_resource *r, uint32_t op, ...) {
  va_list ap; union arg a[20]; memset(a, 0, sizeof a);
  va_start(ap, op); for (int i = 0; i < 20; i++) a[i].p = va_arg(ap, void *); va_end(ap);
  // Event 1 is `presented`: the time in seconds (high and low half) and nanoseconds, then the refresh in nanoseconds, 0
  // where the output does not know it.
  if (op == 1 && !strcmp(wl_resource_get_class(r), "wp_presentation_feedback") && a[3].u == 0) {
    uint64_t t = (((uint64_t)a[0].u << 32) | a[1].u) * 1000000000u + a[2].u;
    t -= t % REFRESH_NS;
    uint64_t s = t / 1000000000u;
    a[0].u = (uint32_t)(s >> 32); a[1].u = (uint32_t)s; a[2].u = (uint32_t)(t % 1000000000u); a[3].u = REFRESH_NS;
  }
  wl_resource_post_event_array(r, op, a);
}

// Every timer sway makes, so the one armed for a frame (the headless output's, 1000000 / 164900 = 6 ms) can be run.
static struct { struct wl_event_source *source; struct wl_event_loop *loop; timer_fn fn; void *data; int fd; } timers[512];
static int made;

struct wl_event_source *wl_event_loop_add_timer(struct wl_event_loop *loop, timer_fn fn, void *data) {
  static struct wl_event_source *(*real)(struct wl_event_loop *, timer_fn, void *);
  if (!real) real = (struct wl_event_source *(*)(struct wl_event_loop *, timer_fn, void *))dlsym(RTLD_NEXT, "wl_event_loop_add_timer");
  struct wl_event_source *source = real(loop, fn, data);
  int i = 0;
  while (i < made && timers[i].source != source) i++;
  if (i < 512) {
    timers[i].source = source; timers[i].loop = loop; timers[i].fn = fn; timers[i].data = data; timers[i].fd = 0;
    if (i == made) made++;
  }
  return source;
}

static int tick(int fd, uint32_t mask, void *data) {
  (void)mask;
  uint64_t n;
  if (read(fd, &n, sizeof n) != sizeof n) return 0;
  int i = (int)(intptr_t)data;
  return timers[i].fn(timers[i].data);
}

int wl_event_source_timer_update(struct wl_event_source *source, int ms) {
  static int (*real)(struct wl_event_source *, int);
  if (!real) real = (int (*)(struct wl_event_source *, int))dlsym(RTLD_NEXT, "wl_event_source_timer_update");
  if (ms != REFRESH_NS / 1000000) return real(source, ms);
  int i = 0;
  while (i < made && timers[i].source != source) i++;
  if (i == made) return real(source, ms);
  if (!timers[i].fd) {
    timers[i].fd = timerfd_create(CLOCK_MONOTONIC, TFD_NONBLOCK | TFD_CLOEXEC);
    wl_event_loop_add_fd(timers[i].loop, timers[i].fd, 1, tick, (void *)(intptr_t)i);
  }
  struct timespec now;
  clock_gettime(CLOCK_MONOTONIC, &now);
  uint64_t t = (uint64_t)now.tv_sec * 1000000000u + (uint64_t)now.tv_nsec;
  uint64_t next = (t / REFRESH_NS + 1) * REFRESH_NS;
  struct itimerspec at = { .it_value = { .tv_sec = next / 1000000000u, .tv_nsec = next % 1000000000u } };
  timerfd_settime(timers[i].fd, TFD_TIMER_ABSTIME, &at, NULL);
  return real(source, 0);
}
