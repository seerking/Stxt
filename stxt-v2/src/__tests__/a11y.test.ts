// @vitest-environment jsdom
// 无障碍增强层单测：aria-label 同步、dialog 语义、焦点陷阱、菜单方向键。
import { beforeEach, describe, expect, it } from "vitest";
import { initA11y, labelFormControls, labelIconButtons } from "../app/a11y";

beforeEach(() => {
  document.body.innerHTML = "";
});

describe("labelIconButtons / labelFormControls", () => {
  it("图标按钮 title 同步 aria-label，svg 隐藏；有文本按钮不覆盖", () => {
    document.body.innerHTML = `
      <button id="a" title="保存 (Ctrl+S)"><svg></svg></button>
      <button id="b" title="提示">确定</button>
      <button id="c" aria-label="已有" title="标题"><svg></svg></button>`;
    labelIconButtons();
    expect(document.getElementById("a")!.getAttribute("aria-label")).toBe("保存 (Ctrl+S)");
    expect(document.querySelector("#a svg")!.getAttribute("aria-hidden")).toBe("true");
    expect(document.getElementById("b")!.getAttribute("aria-label")).toBeNull();
    expect(document.getElementById("c")!.getAttribute("aria-label")).toBe("已有");
  });

  it("表单控件用 placeholder 补 aria-label，已有 label 关联不重复", () => {
    document.body.innerHTML = `
      <input id="a" placeholder="输入行号..." />
      <label for="b">主机</label><input id="b" placeholder="host" />
      <label>端口<input id="c" /></label>`;
    labelFormControls();
    expect(document.getElementById("a")!.getAttribute("aria-label")).toBe("输入行号...");
    expect(document.getElementById("b")!.getAttribute("aria-label")).toBeNull();
    expect(document.getElementById("c")!.getAttribute("aria-label")).toBeNull();
  });
});

describe("initA11y 弹窗与菜单", () => {
  it("弹窗补 dialog 语义，Tab 焦点在弹窗内循环", () => {
    document.body.innerHTML = `
      <button id="outside">外</button>
      <div class="modal-backdrop" id="m">
        <div class="modal-card">
          <div class="modal-header"><span>设置</span></div>
          <button id="first">一</button><button id="last">二</button>
        </div>
      </div>`;
    initA11y();
    const card = document.querySelector(".modal-card")!;
    expect(card.getAttribute("role")).toBe("dialog");
    expect(card.getAttribute("aria-modal")).toBe("true");
    expect(card.getAttribute("aria-label")).toBe("设置");
    const last = document.getElementById("last")!;
    last.focus();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
    expect(document.activeElement?.id).toBe("first");
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true })
    );
    expect(document.activeElement?.id).toBe("last");
  });

  it("菜单项 menuitem 语义与方向键移动焦点", () => {
    document.body.innerHTML = `
      <div class="menubar-item"><button class="menubar-trigger">文件</button>
        <div class="dropdown-menu menubar-dropdown" role="menu">
          <button class="dropdown-item" id="i1">新建</button>
          <button class="dropdown-item" id="i2">打开</button>
        </div>
      </div>`;
    initA11y();
    expect(document.getElementById("i1")!.getAttribute("role")).toBe("menuitem");
    expect(document.querySelector(".menubar-trigger")!.getAttribute("aria-haspopup")).toBe("menu");
    document.getElementById("i1")!.focus();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    expect(document.activeElement?.id).toBe("i2");
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    expect(document.activeElement?.id).toBe("i1");
  });

  it("设置导航 tab 语义与 aria-selected", () => {
    document.body.innerHTML = `
      <aside class="settings-nav" role="tablist">
        <button class="settings-nav-btn active">常规</button>
        <button class="settings-nav-btn">编辑器</button>
      </aside><span id="status-path">x</span>`;
    initA11y();
    const btns = document.querySelectorAll(".settings-nav-btn");
    expect(btns[0].getAttribute("role")).toBe("tab");
    expect(btns[0].getAttribute("aria-selected")).toBe("true");
    expect(btns[1].getAttribute("aria-selected")).toBe("false");
    expect(document.getElementById("status-path")!.getAttribute("aria-live")).toBe("polite");
  });
});
