// Preloaded into the private sway of test/lib/screen165.mjs. A headless output presents without saying its refresh
// interval, so Chrome falls back to 60 Hz: this says it in every `wp_presentation_feedback.presented` event.
// Built by that module with gcc into a temporary folder. REFRESH_NS comes from its command line.
#define _GNU_SOURCE
#include <stdarg.h>
#include <stdint.h>
#include <string.h>
struct wl_resource;
const char *wl_resource_get_class(struct wl_resource *r);
void wl_resource_post_event_array(struct wl_resource *r, uint32_t op, void *args);
union arg { int32_t i; uint32_t u; const char *s; void *p; };
void wl_resource_post_event(struct wl_resource *r, uint32_t op, ...) {
  va_list ap; union arg a[20]; memset(a, 0, sizeof a);
  va_start(ap, op); for (int i = 0; i < 20; i++) a[i].p = va_arg(ap, void *); va_end(ap);
  // Event 1 is `presented`; its fourth argument is the refresh in nanoseconds, 0 where the output does not know it.
  if (op == 1 && !strcmp(wl_resource_get_class(r), "wp_presentation_feedback") && a[3].u == 0) a[3].u = REFRESH_NS;
  wl_resource_post_event_array(r, op, a);
}
