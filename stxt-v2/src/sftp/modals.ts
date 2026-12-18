// SFTP 工作区拆分模块：vault / host key / chmod / input-confirm modal 的打开、提交与收尾。
// 由 sftpPanel.ts 机械拆分而来（纯重构，逻辑原样）；跨模块调用经 ctx.actions 晚绑定。
import { sftpApi } from "../sftpClient";
import { formatError, showToast } from "../toast";
import { HostKeyChallenge, RemoteEntry, SftpTabState, formatOctalMode, modeToRwxString, parseOctalMode } from "../sftpTypes";
import { SftpContext } from "./context";

export function createModals(ctx: SftpContext) {
  function isAnyModalOpen(): boolean {
    return (
      !ctx.connectModal.classList.contains("hidden") ||
      !ctx.vaultModal.classList.contains("hidden") ||
      !ctx.hostKeyModal.classList.contains("hidden") ||
      !ctx.chmodModal.classList.contains("hidden") ||
      !ctx.conflictModal.classList.contains("hidden") ||
      !ctx.inputModal.classList.contains("hidden")
    );
  }

  function closeTransientModals(): void {
    ctx.actions.hideContextMenu();
    if (!ctx.conflictModal.classList.contains("hidden")) {
      // Esc 关闭冲突弹窗 = 安全默认「跳过」，不覆盖目标文件
      void ctx.actions.resolveCurrentConflict("skip");
      return;
    }
    if (!ctx.inputModal.classList.contains("hidden")) {
      finishInputModal(null);
      return;
    }
    if (!ctx.chmodModal.classList.contains("hidden")) {
      ctx.chmodModal.classList.add("hidden");
      return;
    }
    if (!ctx.hostKeyModal.classList.contains("hidden")) {
      finishHostKeyModal(null);
      return;
    }
    if (!ctx.vaultModal.classList.contains("hidden")) {
      finishVaultModal(false);
      return;
    }
    if (!ctx.connectModal.classList.contains("hidden")) {
      ctx.connectModal.classList.add("hidden");
    }
  }

  function openVaultModal(mode: "init" | "unlock" | "change"): Promise<boolean> {
    ctx.vaultModalMode = mode;
    ctx.vaultOldPass.value = "";
    ctx.vaultPass.value = "";
    ctx.vaultPass2.value = "";
    ctx.vaultErrorEl.classList.add("hidden");

    if (mode === "init") {
      ctx.vaultModalTitle.textContent = "创建便携主密码";
      ctx.vaultModalDesc.textContent =
        "主密码将用于加密 data/sftp-vault.json 中的所有 SFTP 站点和密码，拷贝便携目录到其他电脑后输入同一主密码即可解锁。";
      ctx.vaultOldPass.classList.add("hidden");
      ctx.vaultPass.placeholder = "设置主密码（至少 4 位）...";
      ctx.vaultPass2.classList.remove("hidden");
    } else if (mode === "unlock") {
      ctx.vaultModalTitle.textContent = "解锁 SFTP 站点密码库";
      ctx.vaultModalDesc.textContent = "请输入主密码以解密便携目录中的站点配置。";
      ctx.vaultOldPass.classList.add("hidden");
      ctx.vaultPass.placeholder = "输入主密码...";
      ctx.vaultPass2.classList.add("hidden");
    } else {
      ctx.vaultModalTitle.textContent = "修改 SFTP 主密码";
      ctx.vaultModalDesc.textContent = "验证当前主密码后，将使用新主密码重新加密全部已保存站点。";
      ctx.vaultOldPass.classList.remove("hidden");
      ctx.vaultPass.placeholder = "输入新主密码（至少 4 位）...";
      ctx.vaultPass2.classList.remove("hidden");
    }

    ctx.vaultModal.classList.remove("hidden");
    (mode === "change" ? ctx.vaultOldPass : ctx.vaultPass).focus();

    return new Promise((resolve) => {
      ctx.vaultModalResolve = resolve;
    });
  }

  async function submitVaultModal(): Promise<void> {
    ctx.vaultErrorEl.classList.add("hidden");
    const pw = ctx.vaultPass.value;
    const pw2 = ctx.vaultPass2.value;
    const oldPw = ctx.vaultOldPass.value;

    try {
      if (ctx.vaultModalMode === "init") {
        if (pw.length < 4) throw new Error("主密码长度至少为 4 位");
        if (pw !== pw2) throw new Error("两次输入的主密码不一致");
        await sftpApi.vaultInit(pw);
        showToast("已创建并解锁主密码库", "success", 2000);
      } else if (ctx.vaultModalMode === "unlock") {
        if (!pw) throw new Error("请输入主密码");
        await sftpApi.vaultUnlock(pw);
        showToast("站点密码库已解锁", "success", 1800);
      } else {
        if (!oldPw) throw new Error("请输入当前主密码");
        if (pw.length < 4) throw new Error("新主密码长度至少为 4 位");
        if (pw !== pw2) throw new Error("两次输入的新主密码不一致");
        await sftpApi.vaultChangePassword(oldPw, pw);
        showToast("主密码已更新并重新加密站点库", "success", 2400);
      }
      finishVaultModal(true);
    } catch (e) {
      ctx.vaultErrorEl.textContent = formatError(e);
      ctx.vaultErrorEl.classList.remove("hidden");
    }
  }

  function finishVaultModal(ok: boolean): void {
    ctx.vaultModal.classList.add("hidden");
    const fn = ctx.vaultModalResolve;
    ctx.vaultModalResolve = null;
    fn?.(ok);
  }

  function openHostKeyModal(challenge: HostKeyChallenge): Promise<string | null> {
    const isChanged = challenge.status === "changed";
    ctx.hostKeyTitle.textContent = isChanged
      ? "⚠ 安全警告：SSH 主机指纹已变更！"
      : "首次连接：确认 SSH 主机指纹";
    ctx.hostKeyDesc.textContent = isChanged
      ? `服务器 ${challenge.host}:${challenge.port} 返回的主机密钥与之前信任的记录不一致！这可能是服务器重装系统，也可能是中间人攻击。请仔细核对后再决定是否更新信任：`
      : `首次连接到 ${challenge.host}:${challenge.port}，请核对服务器公钥指纹。确认后将保存到 data/sftp-known-hosts.json：`;

    let details = `主机：${challenge.host}:${challenge.port}\n算法：${challenge.algorithm}\n指纹：${challenge.fingerprint}`;
    if (isChanged && challenge.old_fingerprint) {
      details =
        `主机：${challenge.host}:${challenge.port}\n` +
        `原记录 (${challenge.old_algorithm || "unknown"})：\n  ${challenge.old_fingerprint}\n` +
        `新指纹 (${challenge.algorithm})：\n  ${challenge.fingerprint}`;
    }
    ctx.hostKeyBox.textContent = details;
    ctx.hostKeyBox.classList.toggle("danger", isChanged);
    ctx.btnHostKeyTrust.textContent = isChanged ? "确认风险并更新指纹" : "信任并继续连接";
    ctx.btnHostKeyTrust.classList.toggle("danger", isChanged);
    ctx.btnHostKeyTrust.classList.toggle("primary", !isChanged);
    ctx.btnHostKeyTrust.dataset.fp = challenge.fingerprint;

    ctx.hostKeyModal.classList.remove("hidden");
    return new Promise((resolve) => {
      ctx.pendingHostKeyResolve = resolve;
    });
  }

  function finishHostKeyModal(fp: string | null): void {
    ctx.hostKeyModal.classList.add("hidden");
    const fn = ctx.pendingHostKeyResolve;
    ctx.pendingHostKeyResolve = null;
    fn?.(fp);
  }

  function openChmodModal(st: SftpTabState, entry: RemoteEntry): void {
    ctx.chmodTarget = { sessionId: st.sessionId, path: entry.path, isDir: entry.is_dir };
    ctx.chmodTargetEl.textContent = `${entry.is_dir ? "目录" : "文件"}：${entry.path}`;
    const mode = entry.permissions & 0o777;
    ctx.chmodOctalInput.value = formatOctalMode(mode);
    ctx.chmodRwxEl.textContent = modeToRwxString(mode);
    for (const box of ctx.chmodBoxes) {
      const bit = Number(box.dataset.chmodBit);
      box.checked = (mode & bit) !== 0;
    }
    ctx.chmodRecChk.checked = false;
    ctx.chmodRecWrap.classList.toggle("hidden", !entry.is_dir);
    ctx.chmodModal.classList.remove("hidden");
  }

  function syncChmodFromBoxes(): void {
    let mode = 0;
    for (const box of ctx.chmodBoxes) {
      if (box.checked) mode |= Number(box.dataset.chmodBit);
    }
    ctx.chmodOctalInput.value = formatOctalMode(mode);
    ctx.chmodRwxEl.textContent = modeToRwxString(mode);
  }

  function syncChmodFromOctal(): void {
    const parsed = parseOctalMode(ctx.chmodOctalInput.value);
    if (parsed === null) return;
    for (const box of ctx.chmodBoxes) {
      box.checked = (parsed & Number(box.dataset.chmodBit)) !== 0;
    }
    ctx.chmodRwxEl.textContent = modeToRwxString(parsed);
  }

  async function applyChmod(): Promise<void> {
    if (!ctx.chmodTarget) return;
    const mode = parseOctalMode(ctx.chmodOctalInput.value);
    if (mode === null) {
      showToast("请输入合法的 3~4 位八进制权限值（如 755 或 644）", "warn");
      return;
    }
    const { sessionId, path, isDir } = ctx.chmodTarget;
    const recursive = isDir && ctx.chmodRecChk.checked;
    ctx.chmodModal.classList.add("hidden");
    try {
      await sftpApi.chmod(sessionId, path, mode, recursive);
      const st = ctx.allStates.get(sessionId);
      if (st) await ctx.actions.loadRemoteDir(st, st.remoteDir, true);
      showToast(`已更新权限为 ${formatOctalMode(mode)}${recursive ? "（含子项）" : ""}`, "success", 2000);
    } catch (e) {
      showToast(`修改权限失败：${formatError(e)}`, "error");
    }
  }

  function promptInput(title: string, placeholder: string, initial: string): Promise<string | null> {
    ctx.inputModalConfirmOnly = false;
    ctx.inputTitle.textContent = title;
    ctx.inputDesc.classList.add("hidden");
    ctx.inputField.classList.remove("hidden");
    ctx.inputField.placeholder = placeholder;
    ctx.inputField.value = initial;
    ctx.btnInputOk.textContent = "确定";
    ctx.btnInputOk.classList.remove("danger");
    ctx.btnInputOk.classList.add("primary");
    ctx.inputModal.classList.remove("hidden");
    ctx.inputField.focus();
    ctx.inputField.select();
    return new Promise((resolve) => {
      ctx.inputModalResolve = resolve;
    });
  }

  function confirmAction(title: string, message: string, okLabel: string): Promise<boolean> {
    ctx.inputModalConfirmOnly = true;
    ctx.inputTitle.textContent = title;
    ctx.inputDesc.textContent = message;
    ctx.inputDesc.classList.remove("hidden");
    ctx.inputField.classList.add("hidden");
    ctx.btnInputOk.textContent = okLabel;
    ctx.btnInputOk.classList.add("danger");
    ctx.btnInputOk.classList.remove("primary");
    ctx.inputModal.classList.remove("hidden");
    return new Promise((resolve) => {
      ctx.inputModalResolve = (val) => resolve(val !== null);
    });
  }

  function finishInputModal(val: string | null): void {
    ctx.inputModal.classList.add("hidden");
    const fn = ctx.inputModalResolve;
    ctx.inputModalResolve = null;
    fn?.(val);
  }

  return { isAnyModalOpen, closeTransientModals, openVaultModal, submitVaultModal, finishVaultModal, openHostKeyModal, finishHostKeyModal, openChmodModal, syncChmodFromBoxes, syncChmodFromOctal, applyChmod, promptInput, confirmAction, finishInputModal };
}
