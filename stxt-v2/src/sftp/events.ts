// SFTP 工作区拆分模块：全部 DOM 事件绑定（按钮、键盘、排序、modal 按钮、设置页按钮）。
// 由 sftpPanel.ts 机械拆分而来（纯重构，逻辑原样）；跨模块调用经 ctx.actions 晚绑定。
import { sftpApi } from "../sftpClient";
import { formatError, showToast } from "../toast";
import { SortField } from "../sftpTypes";
import { SftpContext } from "./context";

export function createEvents(ctx: SftpContext) {
  function bindEvents(): void {
    document.addEventListener("click", () => ctx.actions.hideContextMenu());

    ctx.btnSites.onclick = () => void ctx.actions.openConnectModal();
    ctx.btnReconnect.onclick = () => void ctx.actions.reconnectActive();
    ctx.btnDisconnect.onclick = () => void ctx.actions.disconnectActive();
    ctx.btnUpload.onclick = () => void ctx.actions.uploadSelected();
    ctx.btnDownload.onclick = () => void ctx.actions.downloadSelected();

    ctx.chkSync.onchange = () => {
      if (!ctx.activeState) return;
      ctx.activeState.syncBrowsing = ctx.chkSync.checked;
      showToast(
        ctx.activeState.syncBrowsing ? "已开启左右同步浏览" : "已关闭同步浏览",
        "info",
        1800
      );
    };

    ctx.chkHidden.onchange = () => {
      const st = ctx.activeState;
      if (!st) return;
      st.showHidden = ctx.chkHidden.checked;
      void ctx.actions.loadLocalDir(st, st.localDir, true);
      if (st.connected) {
        void ctx.actions.loadRemoteDir(st, st.remoteDir, true);
      }
    };

    ctx.btnToggleQueue.onclick = () => {
      ctx.drawerCollapsed = !ctx.drawerCollapsed;
      ctx.drawer.classList.toggle("collapsed", ctx.drawerCollapsed);
      ctx.btnCollapseDrawer.textContent = ctx.drawerCollapsed ? "▴" : "▾";
    };
    ctx.btnCollapseDrawer.onclick = () => ctx.btnToggleQueue.click();

    ctx.btnTabQueue.onclick = () => ctx.actions.setDrawerTab("queue");
    ctx.btnTabLogs.onclick = () => ctx.actions.setDrawerTab("logs");

    document.getElementById("btn-sftp-clear-finished")!.onclick = async () => {
      try {
        const remaining = await sftpApi.clearFinishedTransfers();
        ctx.transfers.clear();
        for (const t of remaining) ctx.transfers.set(t.id, t);
        ctx.actions.renderQueue();
      } catch (e) {
        showToast(`清理队列失败：${formatError(e)}`, "error");
      }
    };

    // Local pane controls
    ctx.localRootsSel.onchange = () => {
      const st = ctx.activeState;
      if (st && ctx.localRootsSel.value) {
        void ctx.actions.loadLocalDir(st, ctx.localRootsSel.value);
      }
    };
    document.getElementById("btn-sftp-local-up")!.onclick = () => void ctx.actions.navigateLocalUp();
    document.getElementById("btn-sftp-local-refresh")!.onclick = () => {
      if (ctx.activeState) void ctx.actions.loadLocalDir(ctx.activeState, ctx.activeState.localDir);
    };
    document.getElementById("btn-sftp-local-mkdir")!.onclick = () => void ctx.actions.promptLocalCreateDir();
    ctx.localPathInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && ctx.activeState) {
        e.preventDefault();
        void ctx.actions.loadLocalDir(ctx.activeState, ctx.localPathInput.value.trim());
      }
    });
    ctx.localFilterInput.oninput = () => {
      if (!ctx.activeState) return;
      ctx.activeState.localFilter = ctx.localFilterInput.value;
      ctx.actions.renderLocalPane();
    };

    // Remote pane controls
    document.getElementById("btn-sftp-remote-home")!.onclick = () => {
      const st = ctx.activeState;
      if (st?.connected) void ctx.actions.loadRemoteDir(st, st.remoteHomeDir || "/");
    };
    document.getElementById("btn-sftp-remote-up")!.onclick = () => void ctx.actions.navigateRemoteUp();
    document.getElementById("btn-sftp-remote-refresh")!.onclick = () => {
      const st = ctx.activeState;
      if (st?.connected) void ctx.actions.loadRemoteDir(st, st.remoteDir);
    };
    document.getElementById("btn-sftp-remote-newfile")!.onclick = () => void ctx.actions.promptRemoteCreateFile();
    document.getElementById("btn-sftp-remote-mkdir")!.onclick = () => void ctx.actions.promptRemoteCreateDir();
    ctx.remotePathInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && ctx.activeState?.connected) {
        e.preventDefault();
        void ctx.actions.loadRemoteDir(ctx.activeState, ctx.remotePathInput.value.trim());
      }
    });
    ctx.remoteFilterInput.oninput = () => {
      if (!ctx.activeState) return;
      ctx.activeState.remoteFilter = ctx.remoteFilterInput.value;
      ctx.actions.renderRemotePane();
    };

    // Column sorting
    for (const th of Array.from(document.querySelectorAll<HTMLButtonElement>(".sftp-th[data-sort-pane]"))) {
      th.onclick = () => {
        const st = ctx.activeState;
        if (!st) return;
        const pane = th.dataset.sortPane as "local" | "remote";
        const field = th.dataset.sortField as SortField;
        if (pane === "local") {
          if (st.localSortField === field) {
            st.localSortDir = st.localSortDir === "asc" ? "desc" : "asc";
          } else {
            st.localSortField = field;
            st.localSortDir = "asc";
          }
          ctx.actions.renderLocalPane();
        } else {
          if (st.remoteSortField === field) {
            st.remoteSortDir = st.remoteSortDir === "asc" ? "desc" : "asc";
          } else {
            st.remoteSortField = field;
            st.remoteSortDir = "asc";
          }
          ctx.actions.renderRemotePane();
        }
      };
    }

    // Internal drag-and-drop between Local <-> Remote columns
    ctx.actions.bindDragDrop(ctx.localCol, "local");
    ctx.actions.bindDragDrop(ctx.remoteCol, "remote");

    // Empty-area context menu
    ctx.localListEl.addEventListener("contextmenu", (e) => {
      if (!(e.target as HTMLElement).closest(".sftp-row")) {
        e.preventDefault();
        ctx.actions.showLocalContextMenu(e.clientX, e.clientY, null);
      }
    });
    ctx.remoteListEl.addEventListener("contextmenu", (e) => {
      if (!(e.target as HTMLElement).closest(".sftp-row")) {
        e.preventDefault();
        ctx.actions.showRemoteContextMenu(e.clientX, e.clientY, null);
      }
    });

    // Keyboard shortcuts inside lists (Delete / F2 / F5)
    ctx.localListEl.addEventListener("keydown", (e) => {
      if (e.key === "F5" && ctx.activeState) {
        e.preventDefault();
        void ctx.actions.loadLocalDir(ctx.activeState, ctx.activeState.localDir);
      } else if (e.key === "Delete") {
        e.preventDefault();
        void ctx.actions.confirmLocalDelete();
      } else if (e.key === "F2") {
        e.preventDefault();
        void ctx.actions.promptLocalRename();
      }
    });
    ctx.remoteListEl.addEventListener("keydown", (e) => {
      if (e.key === "F5" && ctx.activeState?.connected) {
        e.preventDefault();
        void ctx.actions.loadRemoteDir(ctx.activeState, ctx.activeState.remoteDir);
      } else if (e.key === "Delete") {
        e.preventDefault();
        void ctx.actions.confirmRemoteDelete();
      } else if (e.key === "F2") {
        e.preventDefault();
        void ctx.actions.promptRemoteRename();
      }
    });

    // Resizable vertical divider
    ctx.actions.bindDividerResize();

    // Connect modal buttons
    document.getElementById("btn-sftp-connect-close")!.onclick = () =>
      ctx.connectModal.classList.add("hidden");
    document.getElementById("btn-sftp-connect-cancel")!.onclick = () =>
      ctx.connectModal.classList.add("hidden");
    ctx.connectModal.onclick = (e) => {
      if (e.target === ctx.connectModal) ctx.connectModal.classList.add("hidden");
    };
    document.getElementById("btn-sftp-new-site")!.onclick = () => ctx.actions.resetSiteForm(false);
    document.getElementById("btn-sftp-quick-mode")!.onclick = () => ctx.actions.resetSiteForm(true);
    ctx.btnBannerUnlock.onclick = async () => {
      const ok = await ctx.actions.openVaultModal(ctx.vaultStatus.initialized ? "unlock" : "init");
      if (ok) {
        await ctx.actions.refreshVaultAndSites();
        ctx.actions.renderSiteSidebar();
      }
    };
    document.getElementById("btn-sftp-save-site")!.onclick = () => void ctx.actions.handleSaveSite();
    ctx.btnDeleteSite.onclick = () => void ctx.actions.handleDeleteSite();
    ctx.btnConnectGo.onclick = () => void ctx.actions.handleConnectFromModal();
    const btnMainSsh = document.getElementById("btn-ssh-terminal");
    if (btnMainSsh) {
      btnMainSsh.onclick = () => void ctx.actions.openConnectModal();
    }
    const btnTopbarSsh = document.getElementById("btn-sftp-open-ssh");
    if (btnTopbarSsh) {
      btnTopbarSsh.onclick = () => void ctx.actions.openConnectModal();
    }
    const btnConnectSsh = document.getElementById("btn-sftp-connect-ssh");
    if (btnConnectSsh) {
      btnConnectSsh.onclick = async () => {
        const host = ctx.inHost.value.trim();
        const username = ctx.inUser.value.trim();
        const port = Number(ctx.inPort.value) || 22;
        if (!ctx.editingSiteId && (!host || !username)) {
          ctx.actions.showConnectError("请先填写主机地址和用户名");
          return;
        }
        ctx.connectModal.classList.add("hidden");
        const { mountSshTerminal } = await import("../sshTerminal");
        const overlay = document.createElement("div");
        overlay.className = "modal-backdrop";
        overlay.style.zIndex = "9999";
        overlay.innerHTML = `
          <div class="modal" style="width:86vw;max-width:1100px;height:78vh;display:flex;flex-direction:column;padding:0;overflow:hidden;">
            <div style="display:flex;align-items:center;justify-content:space-between;padding:8px 12px;border-bottom:1px solid var(--border-color,#2a2f3a);">
              <span id="ssh-term-title" style="font-size:13px;font-weight:600;">SSH 终端: ${username || ""}@${host || ""}</span>
              <button id="ssh-term-close" class="tool-btn" type="button">关闭终端</button>
            </div>
            <div id="ssh-term-body" style="flex:1;min-height:0;background:#111318;padding:6px;"></div>
          </div>
        `;
        document.body.appendChild(overlay);
        const bodyEl = overlay.querySelector("#ssh-term-body") as HTMLElement;
        const closeBtn = overlay.querySelector("#ssh-term-close") as HTMLButtonElement;
        const instance = await mountSshTerminal(bodyEl, {
          site_id: ctx.editingSiteId,
          host: host || undefined,
          port,
          username: username || undefined,
          password: ctx.inPass.value || undefined,
          private_key: ctx.inKey.value.trim() || undefined,
          passphrase: ctx.inPassphrase.value || undefined,
        });
        closeBtn.onclick = () => {
          instance.dispose();
          overlay.remove();
        };
      };
    }
    ctx.inPass.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        void ctx.actions.handleConnectFromModal();
      }
    });

    // Vault modal
    document.getElementById("btn-sftp-vault-close")!.onclick = () => ctx.actions.finishVaultModal(false);
    document.getElementById("btn-sftp-vault-cancel")!.onclick = () => ctx.actions.finishVaultModal(false);
    document.getElementById("btn-sftp-vault-confirm")!.onclick = () => void ctx.actions.submitVaultModal();
    ctx.vaultModal.onclick = (e) => {
      if (e.target === ctx.vaultModal) ctx.actions.finishVaultModal(false);
    };
    const onVaultEnter = (e: KeyboardEvent) => {
      if (e.key === "Enter") {
        e.preventDefault();
        void ctx.actions.submitVaultModal();
      }
    };
    ctx.vaultPass.addEventListener("keydown", onVaultEnter);
    ctx.vaultPass2.addEventListener("keydown", onVaultEnter);

    // Host key TOFU modal
    document.getElementById("btn-sftp-hostkey-close")!.onclick = () => ctx.actions.finishHostKeyModal(null);
    document.getElementById("btn-sftp-hostkey-reject")!.onclick = () => ctx.actions.finishHostKeyModal(null);
    ctx.btnHostKeyTrust.onclick = () => {
      const fp = ctx.btnHostKeyTrust.dataset.fp || null;
      ctx.actions.finishHostKeyModal(fp);
    };

    // Chmod modal
    document.getElementById("btn-sftp-chmod-close")!.onclick = () =>
      ctx.chmodModal.classList.add("hidden");
    document.getElementById("btn-sftp-chmod-cancel")!.onclick = () =>
      ctx.chmodModal.classList.add("hidden");
    ctx.chmodModal.onclick = (e) => {
      if (e.target === ctx.chmodModal) ctx.chmodModal.classList.add("hidden");
    };
    for (const box of ctx.chmodBoxes) {
      box.onchange = () => ctx.actions.syncChmodFromBoxes();
    }
    ctx.chmodOctalInput.oninput = () => ctx.actions.syncChmodFromOctal();
    document.getElementById("btn-sftp-chmod-apply")!.onclick = () => void ctx.actions.applyChmod();

    // Transfer conflict modal
    document.getElementById("btn-sftp-conflict-skip")!.onclick = () =>
      void ctx.actions.resolveCurrentConflict("skip");
    document.getElementById("btn-sftp-conflict-rename")!.onclick = () =>
      void ctx.actions.resolveCurrentConflict("rename");
    document.getElementById("btn-sftp-conflict-overwrite")!.onclick = () =>
      void ctx.actions.resolveCurrentConflict("overwrite");

    // Input / Confirm modal
    document.getElementById("btn-sftp-input-close")!.onclick = () => ctx.actions.finishInputModal(null);
    document.getElementById("btn-sftp-input-cancel")!.onclick = () => ctx.actions.finishInputModal(null);
    ctx.btnInputOk.onclick = () =>
      ctx.actions.finishInputModal(ctx.inputModalConfirmOnly ? "OK" : ctx.inputField.value.trim());
    ctx.inputField.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        ctx.actions.finishInputModal(ctx.inputField.value.trim());
      }
    });
    ctx.inputModal.onclick = (e) => {
      if (e.target === ctx.inputModal) ctx.actions.finishInputModal(null);
    };

    // Settings panel SFTP security buttons
    ctx.btnSetVaultUnlock.onclick = async () => {
      const ok = await ctx.actions.openVaultModal(ctx.vaultStatus.initialized ? "unlock" : "init");
      if (ok) {
        await ctx.actions.refreshSettingsSection();
      }
    };
    ctx.btnSetVaultLock.onclick = async () => {
      await sftpApi.vaultLock();
      ctx.sites = [];
      await ctx.actions.refreshSettingsSection();
      showToast("已锁定 SFTP 站点密码库", "info", 2000);
    };
    ctx.btnSetVaultChpwd.onclick = async () => {
      const ok = await ctx.actions.openVaultModal("change");
      if (ok) {
        await ctx.actions.refreshSettingsSection();
      }
    };
    ctx.btnSetVaultReset.onclick = async () => {
      const ok = await ctx.actions.confirmAction(
        "重置站点密码库",
        "重置将永久清空 data/sftp-vault.json 中已保存的全部 SFTP 站点和密码，是否继续？",
        "确认重置"
      );
      if (!ok) return;
      try {
        await sftpApi.vaultReset();
        ctx.sites = [];
        await ctx.actions.refreshSettingsSection();
        showToast("已重置 SFTP 站点密码库", "warn", 2600);
      } catch (e) {
        showToast(`重置失败：${formatError(e)}`, "error");
      }
    };
    document.getElementById("btn-set-sftp-clear-hosts")!.onclick = async () => {
      const ok = await ctx.actions.confirmAction(
        "清空已信任主机指纹",
        "清空后，下次连接服务器时需要重新确认 SSH 主机指纹，确定继续？",
        "清空"
      );
      if (!ok) return;
      try {
        await sftpApi.clearKnownHosts();
        await ctx.actions.renderKnownHostsSettings();
        showToast("已清空已知 SSH 主机指纹", "info", 2000);
      } catch (e) {
        showToast(`清空失败：${formatError(e)}`, "error");
      }
    };
  }

  return { bindEvents };
}
