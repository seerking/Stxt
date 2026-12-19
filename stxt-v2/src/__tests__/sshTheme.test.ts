// SSH 终端主题跟随主界面：auto 解析与浅色主题完整性。
import { describe, expect, it } from "vitest";
import { resolveSshTheme, SSH_THEMES } from "../sshTerminal";

describe("resolveSshTheme", () => {
  it("auto 跟随主界面明暗", () => {
    expect(resolveSshTheme("auto", false)).toBe("solarized-light");
    expect(resolveSshTheme("auto", true)).toBe("tokyo-night");
  });
  it("手动主题固定，不受界面明暗影响", () => {
    expect(resolveSshTheme("dracula", false)).toBe("dracula");
    expect(resolveSshTheme("solarized-light", true)).toBe("solarized-light");
  });
  it("浅色主题 ANSI 16 色与光标/选区齐全", () => {
    const t = SSH_THEMES["solarized-light"].theme;
    for (const k of ["background","foreground","cursor","cursorAccent","selectionBackground",
      "black","red","green","yellow","blue","magenta","cyan","white",
      "brightBlack","brightRed","brightGreen","brightYellow","brightBlue","brightMagenta","brightCyan","brightWhite"] as const) {
      expect(t[k], k).toBeTruthy();
    }
  });
});
