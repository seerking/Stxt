// 无障碍增强层：只补语义与键盘可达性，不改变行为与视觉。
// 静态 index.html 大量图标按钮只有 title、弹窗无 dialog 语义、菜单无
// menuitem/方向键、表单控件多靠 placeholder；在此统一运行时补齐，
// 避免 index.html 体积膨胀（首屏 gzip 预算）。
// 动态渲染的标签页语义在 tabs.ts renderTabs 内直接设置。

const FOCUSABLE =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function visibleFocusables(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
    (el) => !el.closest(".hidden")
  );
}

/** 图标按钮：title 同步为 aria-label；装饰 svg 对读屏隐藏。 */
export function labelIconButtons(root: ParentNode = document): void {
  root.querySelectorAll<HTMLButtonElement>("button").forEach((btn) => {
    const text = (btn.textContent ?? "").trim();
    if (!btn.getAttribute("aria-label") && btn.title && !/[\p{L}\p{N}]/u.test(text)) {
      btn.setAttribute("aria-label", btn.title);
    }
    btn.querySelectorAll("svg").forEach((svg) => svg.setAttribute("aria-hidden", "true"));
  });
}

/** 表单控件：无 label 关联时用 placeholder/title/邻近文本补 aria-label。 */
export function labelFormControls(root: ParentNode = document): void {
  root
    .querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(
      "input, select, textarea"
    )
    .forEach((el) => {
      if (el.getAttribute("aria-label") || el.getAttribute("aria-labelledby")) return;
      if (el.id && document.querySelector(`label[for="${el.id}"]`)) return;
      if (el.closest("label")) return;
      const hint =
        el.title ||
        (el as HTMLInputElement).placeholder ||
        el.closest(".setting-row, .sftp-form-row, .form-row")
          ?.querySelector(".setting-label, label, .form-label")
          ?.textContent?.trim() ||
        "";
      if (hint) el.setAttribute("aria-label", hint.replace(/[:：]\s*$/, ""));
    });
}

/** 菜单：menuitem 语义、trigger 的 haspopup/expanded 同步、方向键导航。 */
function initMenusA11y(): void {
  document.querySelectorAll<HTMLElement>('[role="menu"]').forEach((menu) => {
    menu.querySelectorAll<HTMLElement>(".dropdown-item, .sftp-context-item").forEach((item) => {
      if (!item.getAttribute("role")) item.setAttribute("role", "menuitem");
    });
  });
  document.querySelectorAll<HTMLElement>(".menubar-item").forEach((item) => {
    const trigger = item.querySelector<HTMLButtonElement>(".menubar-trigger");
    if (!trigger) return;
    trigger.setAttribute("aria-haspopup", "menu");
    const sync = () =>
      trigger.setAttribute("aria-expanded", item.classList.contains("open") ? "true" : "false");
    sync();
    new MutationObserver(sync).observe(item, { attributes: true, attributeFilter: ["class"] });
  });
  // 方向键在已打开菜单内移动焦点（菜单项本身是 button，Enter/Space 原生可用）
  document.addEventListener("keydown", menuKeydownHandler);
}

function menuKeydownHandler(e: KeyboardEvent): void {
    {
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
    const active = document.activeElement as HTMLElement | null;
    const menu = active?.closest<HTMLElement>('[role="menu"]');
    if (!menu || menu.classList.contains("hidden")) return;
    const items = visibleFocusables(menu).filter(
      (el) => el.getAttribute("role") === "menuitem" || el.tagName === "BUTTON"
    );
    if (items.length === 0) return;
    e.preventDefault();
    const idx = items.indexOf(active as HTMLElement);
    const next =
      e.key === "Home"
        ? 0
        : e.key === "End"
          ? items.length - 1
          : (idx + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
    items[next].focus();
    }
}

/** 弹窗：dialog 语义、焦点陷阱、关闭后恢复焦点。 */
function initModalsA11y(): void {
  let lastFocused: HTMLElement | null = null;
  document.querySelectorAll<HTMLElement>(".modal-backdrop").forEach((backdrop) => {
    const card = backdrop.querySelector<HTMLElement>(".modal-card");
    if (card) {
      card.setAttribute("role", "dialog");
      card.setAttribute("aria-modal", "true");
      const title = card.querySelector(".modal-header span")?.textContent?.trim();
      if (title && !card.getAttribute("aria-label")) card.setAttribute("aria-label", title);
    }
    new MutationObserver(() => {
      const open = !backdrop.classList.contains("hidden");
      if (open) {
        if (document.activeElement instanceof HTMLElement) lastFocused = document.activeElement;
        // 已有代码主动聚焦输入框时不抢焦点；否则聚焦首个可聚焦元素
        if (!backdrop.contains(document.activeElement)) {
          visibleFocusables(backdrop)[0]?.focus();
        }
      } else if (lastFocused && document.contains(lastFocused)) {
        lastFocused.focus();
        lastFocused = null;
      }
    }).observe(backdrop, { attributes: true, attributeFilter: ["class"] });
  });
  // Tab 焦点陷阱：仅当有弹窗打开且焦点在弹窗内/被移出时循环
  document.addEventListener("keydown", modalTrapHandler);
}

function modalTrapHandler(e: KeyboardEvent): void {
    {
    if (e.key !== "Tab") return;
    const open = document.querySelector<HTMLElement>(".modal-backdrop:not(.hidden)");
    if (!open) return;
    const items = visibleFocusables(open);
    if (items.length === 0) return;
    const first = items[0];
    const last = items[items.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    } else if (!open.contains(document.activeElement)) {
      e.preventDefault();
      first.focus();
    }
    }
}

/** 设置导航 tab 语义与 aria-selected 同步；状态区 live region。 */
function initMiscA11y(): void {
  document.querySelectorAll<HTMLButtonElement>(".settings-nav-btn").forEach((btn) => {
    btn.setAttribute("role", "tab");
    const sync = () =>
      btn.setAttribute("aria-selected", btn.classList.contains("active") ? "true" : "false");
    sync();
    new MutationObserver(sync).observe(btn, { attributes: true, attributeFilter: ["class"] });
  });
  const statusPath = document.getElementById("status-path");
  statusPath?.setAttribute("aria-live", "polite");
  document
    .querySelectorAll<HTMLElement>(".update-status, #font-import-status, #sys-action-status")
    .forEach((el) => el.setAttribute("aria-live", "polite"));
  const lightboxImg = document.getElementById("lightbox-img");
  if (lightboxImg && !lightboxImg.getAttribute("alt")) {
    lightboxImg.setAttribute("alt", "图片预览");
  }
  document.querySelectorAll("img:not([alt])").forEach((img) => img.setAttribute("alt", ""));
}

export function initA11y(): void {
  labelIconButtons();
  labelFormControls();
  initMenusA11y();
  initModalsA11y();
  initMiscA11y();
}
