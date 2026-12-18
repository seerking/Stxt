export type ToastLevel = "info" | "success" | "warn" | "error";

let containerEl: HTMLElement | null = null;

function ensureContainer(): HTMLElement {
  if (containerEl && document.body.contains(containerEl)) {
    return containerEl;
  }
  const existing = document.getElementById("toast-container");
  if (existing) {
    containerEl = existing;
    return existing;
  }
  const el = document.createElement("div");
  el.id = "toast-container";
  el.className = "toast-container";
  document.body.appendChild(el);
  containerEl = el;
  return el;
}

export function showToast(
  message: string,
  level: ToastLevel = "info",
  durationMs = level === "error" ? 5000 : 2800
): void {
  const container = ensureContainer();
  const item = document.createElement("div");
  item.className = `toast-item toast-${level}`;
  item.setAttribute("role", level === "error" ? "alert" : "status");
  item.textContent = message;

  const close = () => {
    item.classList.add("toast-leaving");
    window.setTimeout(() => item.remove(), 180);
  };
  item.onclick = close;

  container.appendChild(item);
  // 限制同时最多显示 4 条，防止错误风暴铺满屏幕
  while (container.children.length > 4) {
    container.firstElementChild?.remove();
  }
  window.setTimeout(close, durationMs);
}

export function formatError(err: unknown): string {
  if (typeof err === "string") return err;
  // 结构化错误（ipc/errors AppError）：只展示后端文案，不带 code
  if (
    err !== null &&
    typeof err === "object" &&
    "code" in err &&
    "message" in err &&
    typeof (err as { message: unknown }).message === "string"
  ) {
    return (err as { message: string }).message;
  }
  if (err instanceof Error) return err.message;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}
