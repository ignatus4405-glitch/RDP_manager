#include "app-idle-hook-filter.h"
#include <cassert>
int main() {
  assert(idleKeyAccepted(HC_ACTION, WM_KEYDOWN, 0, true));
  assert(idleKeyAccepted(HC_ACTION, WM_SYSKEYDOWN, 0, true));
  assert(!idleKeyAccepted(HC_ACTION, WM_KEYUP, 0, true));
  assert(!idleKeyAccepted(HC_ACTION, WM_KEYDOWN, LLKHF_INJECTED, true));
  assert(!idleKeyAccepted(HC_ACTION, WM_KEYDOWN, 0, false));
  assert(!idleKeyAccepted(-1, WM_KEYDOWN, 0, true));
  assert(idleMouseAccepted(HC_ACTION, WM_MOUSEMOVE, 0, true, true));
  assert(idleMouseAccepted(HC_ACTION, WM_MOUSEWHEEL, 0, true, true));
  assert(!idleMouseAccepted(HC_ACTION, WM_LBUTTONUP, 0, true, true));
  assert(!idleMouseAccepted(HC_ACTION, WM_MOUSEMOVE, LLMHF_INJECTED, true, true));
  assert(!idleMouseAccepted(HC_ACTION, WM_MOUSEMOVE, 0, false, true));
  assert(!idleMouseAccepted(HC_ACTION, WM_MOUSEMOVE, 0, true, false));
  return 0;
}
