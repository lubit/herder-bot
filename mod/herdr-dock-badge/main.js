import { View, div } from "gpui-kit";
import { agents, checking, setBadge, window } from "herdr";

export default class DockBadge extends View {
  init(_props, cx) {
    this.enabled = !checking() && window()?.platform === "macos";
    if (!this.enabled) return;

    // Live agent changes trigger render, but macOS can stop drawing covered or minimized windows.
    cx.timer.every(1000, () => {
      if (window()?.visible === false) this.refresh();
    });
  }

  refresh() {
    const count = agents().filter(a => a.status === "done" || a.status === "blocked").length;
    const label = count > 0 ? `+${count}` : null;
    if (label === this.badge) return;
    setBadge(label);
    this.badge = label;
  }

  render() {
    if (this.enabled) this.refresh();
    return div().size_full();
  }

  close() {
    if (this.badge) setBadge(null);
  }
}
