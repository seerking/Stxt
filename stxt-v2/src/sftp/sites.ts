// SFTP 工作区拆分模块：站点库侧栏、站点表单保存/删除、设置页 vault 与已知主机管理。
// 由 sftpPanel.ts 机械拆分而来（纯重构，逻辑原样）；跨模块调用经 ctx.actions 晚绑定。
import { sftpApi } from "../sftpClient";
import { formatError, showToast } from "../toast";
import { SiteSummary } from "../sftpTypes";
import { SftpContext } from "./context";

export function createSites(ctx: SftpContext) {
  async function refreshSettingsSection(): Promise<void> {
    if (!ctx.cb.isTauriRuntime()) {
      ctx.setVaultStatusEl.textContent = "仅桌面端可用";
      return;
    }
    await refreshVaultAndSites();
    if (!ctx.vaultStatus.initialized) {
      ctx.setVaultStatusEl.textContent = "尚未创建主密码库（可临时快速连接，保存站点时创建）";
      ctx.btnSetVaultUnlock.textContent = "创建主密码";
      ctx.btnSetVaultUnlock.classList.remove("hidden");
      ctx.btnSetVaultLock.classList.add("hidden");
      ctx.btnSetVaultChpwd.disabled = true;
      ctx.btnSetVaultReset.disabled = true;
    } else if (!ctx.vaultStatus.unlocked) {
      ctx.setVaultStatusEl.textContent = "已加密锁定（需输入主密码解锁）";
      ctx.btnSetVaultUnlock.textContent = "解锁密码库";
      ctx.btnSetVaultUnlock.classList.remove("hidden");
      ctx.btnSetVaultLock.classList.add("hidden");
      ctx.btnSetVaultChpwd.disabled = false;
      ctx.btnSetVaultReset.disabled = false;
    } else {
      ctx.setVaultStatusEl.textContent = `已解锁（共保存 ${ctx.vaultStatus.site_count} 个加密站点）`;
      ctx.btnSetVaultUnlock.classList.add("hidden");
      ctx.btnSetVaultLock.classList.remove("hidden");
      ctx.btnSetVaultChpwd.disabled = false;
      ctx.btnSetVaultReset.disabled = false;
    }

    await renderKnownHostsSettings();
  }

  async function renderKnownHostsSettings(): Promise<void> {
    ctx.knownHostsListEl.innerHTML = "";
    try {
      const hosts = await sftpApi.listKnownHosts();
      if (hosts.length === 0) {
        const empty = document.createElement("div");
        empty.className = "sftp-muted-note";
        empty.textContent = "暂无已信任的 SSH 主机记录";
        ctx.knownHostsListEl.appendChild(empty);
        return;
      }
      for (const h of hosts) {
        const row = document.createElement("div");
        row.className = "sftp-known-host-item";
        const info = document.createElement("div");
        info.className = "sftp-known-host-meta";
        const hostLine = document.createElement("div");
        hostLine.className = "sftp-known-host-addr";
        hostLine.textContent = `${h.host}:${h.port} (${h.algorithm})`;
        const fpLine = document.createElement("div");
        fpLine.className = "sftp-known-host-fp";
        fpLine.textContent = h.fingerprint;
        info.append(hostLine, fpLine);

        const rmBtn = document.createElement("button");
        rmBtn.className = "tool-btn";
        rmBtn.type = "button";
        rmBtn.textContent = "移除";
        rmBtn.onclick = async () => {
          try {
            await sftpApi.removeKnownHost(h.host_key_id);
            await renderKnownHostsSettings();
            showToast(`已移除主机指纹：${h.host_key_id}`, "info", 2000);
          } catch (e) {
            showToast(`移除失败：${formatError(e)}`, "error");
          }
        };
        row.append(info, rmBtn);
        ctx.knownHostsListEl.appendChild(row);
      }
    } catch {
      // ignore
    }
  }

  async function refreshVaultAndSites(): Promise<void> {
    try {
      ctx.vaultStatus = await sftpApi.vaultStatus();
      if (ctx.vaultStatus.unlocked) {
        ctx.sites = await sftpApi.listSites();
      } else {
        ctx.sites = [];
      }
    } catch {
      ctx.vaultStatus = { initialized: false, unlocked: false, site_count: 0 };
      ctx.sites = [];
    }
    window.dispatchEvent(new CustomEvent("stxt:sites-updated"));
  }

  function renderSiteSidebar(): void {
    ctx.siteListEl.innerHTML = "";
    if (!ctx.vaultStatus.initialized) {
      ctx.vaultBannerEl.classList.remove("hidden");
      ctx.vaultBannerTextEl.textContent = "未设置主密码（右侧可直接快速连接）";
      ctx.btnBannerUnlock.textContent = "创建站点加密库";
      return;
    }
    if (!ctx.vaultStatus.unlocked) {
      ctx.vaultBannerEl.classList.remove("hidden");
      ctx.vaultBannerTextEl.textContent = "站点密码库已加密锁定";
      ctx.btnBannerUnlock.textContent = "解锁查看站点";
      return;
    }
    ctx.vaultBannerEl.classList.add("hidden");

    if (ctx.sites.length === 0) {
      const empty = document.createElement("div");
      empty.className = "sftp-muted-note";
      empty.textContent = "尚未保存站点，填写右侧信息后点击「保存到站点库」";
      ctx.siteListEl.appendChild(empty);
      return;
    }

    // 更新分组 datalist
    const groupSet = new Set<string>();
    for (const s of ctx.sites) {
      if (s.group && s.group.trim()) groupSet.add(s.group.trim());
    }
    ctx.groupDatalist.innerHTML = "";
    for (const g of Array.from(groupSet).sort()) {
      const opt = document.createElement("option");
      opt.value = g;
      ctx.groupDatalist.appendChild(opt);
    }

    const grouped = new Map<string, SiteSummary[]>();
    for (const s of ctx.sites) {
      const g = (s.group || "").trim() || "默认分组";
      const list = grouped.get(g) ?? [];
      list.push(s);
      grouped.set(g, list);
    }
    const groupNames = Array.from(grouped.keys()).sort((a, b) => {
      if (a === "默认分组") return 1;
      if (b === "默认分组") return -1;
      return a.localeCompare(b);
    });

    for (const gName of groupNames) {
      const groupWrap = document.createElement("div");
      groupWrap.className = "sftp-site-group";
      const header = document.createElement("button");
      header.type = "button";
      header.className = "sftp-site-group-header";
      header.style.cssText =
        "width:100%;display:flex;align-items:center;justify-content:space-between;padding:4px 8px;font-size:11px;font-weight:600;opacity:0.75;background:transparent;border:none;color:inherit;cursor:pointer;text-align:left;";
      const itemsBox = document.createElement("div");
      itemsBox.className = "sftp-site-group-items";
      const sitesInGroup = grouped.get(gName) || [];
      header.textContent = `▾ ${gName} (${sitesInGroup.length})`;
      let collapsed = false;
      header.onclick = () => {
        collapsed = !collapsed;
        itemsBox.classList.toggle("hidden", collapsed);
        header.textContent = `${collapsed ? "▸" : "▾"} ${gName} (${sitesInGroup.length})`;
      };

      for (const s of sitesInGroup) {
        const item = document.createElement("button");
        item.className = `sftp-site-item${ctx.editingSiteId === s.id ? " active" : ""}`;
        item.type = "button";
        const title = document.createElement("div");
        title.className = "sftp-site-item-name";
        title.textContent = s.name;
        const sub = document.createElement("div");
        sub.className = "sftp-site-item-sub";
        const authBadge = s.has_private_key ? " [密钥]" : s.has_password ? " [密码]" : "";
        sub.textContent = `${s.username}@${s.host}:${s.port}${authBadge}`;
        item.append(title, sub);
        item.onclick = () => selectSiteIntoForm(s);
        item.ondblclick = () => {
          selectSiteIntoForm(s);
          void ctx.actions.handleConnectFromModal();
        };
        itemsBox.appendChild(item);
      }
      groupWrap.append(header, itemsBox);
      ctx.siteListEl.appendChild(groupWrap);
    }
  }

  function selectSiteIntoForm(site: SiteSummary): void {
    ctx.editingSiteId = site.id;
    ctx.formModeTitle.textContent = `已选站点：${site.name}`;
    ctx.inName.value = site.name;
    ctx.inGroup.value = site.group || "";
    ctx.inHost.value = site.host;
    ctx.inPort.value = String(site.port);
    ctx.inUser.value = site.username;
    ctx.inPass.value = "";
    ctx.inPass.placeholder = site.has_password ? "已加密保存（留空沿用原密码）" : "未保存密码，连接时输入";
    ctx.inPassLabel.textContent = site.has_password ? "密码（已加密保存）" : "密码";
    ctx.inKey.value = "";
    ctx.inKey.placeholder = site.has_private_key
      ? "已加密保存私钥（留空沿用原私钥）"
      : "粘贴私钥内容（-----BEGIN OPENSSH PRIVATE KEY-----）";
    ctx.inKeyLabel.textContent = site.has_private_key ? "SSH 私钥（已加密保存）" : "SSH 私钥（可选，PEM / OpenSSH）";
    ctx.inPassphrase.value = "";
    ctx.inPassphrase.placeholder = site.has_passphrase ? "已加密保存（留空沿用原口令）" : "若私钥已加密则填写口令";
    ctx.inPassphraseLabel.textContent = site.has_passphrase ? "私钥口令（已加密保存）" : "私钥口令（Passphrase，可选）";
    ctx.inLocalDir.value = site.default_local_dir;
    ctx.inRemoteDir.value = site.default_remote_dir;
    ctx.btnDeleteSite.classList.remove("hidden");
    ctx.connectErrorEl.classList.add("hidden");
    renderSiteSidebar();
  }

  function resetSiteForm(quickMode: boolean): void {
    ctx.editingSiteId = null;
    ctx.formModeTitle.textContent = quickMode ? "快速连接（无需主密码）" : "新建 SFTP 站点";
    ctx.inName.value = "";
    ctx.inGroup.value = "";
    ctx.inHost.value = "";
    ctx.inPort.value = "22";
    ctx.inUser.value = "";
    ctx.inPass.value = "";
    ctx.inPass.placeholder = "输入登录密码";
    ctx.inPassLabel.textContent = "密码";
    ctx.inKey.value = "";
    ctx.inKey.placeholder = "粘贴私钥内容（-----BEGIN OPENSSH PRIVATE KEY-----）";
    ctx.inKeyLabel.textContent = "SSH 私钥（可选，PEM / OpenSSH）";
    ctx.inPassphrase.value = "";
    ctx.inPassphrase.placeholder = "若私钥已加密则填写口令";
    ctx.inPassphraseLabel.textContent = "私钥口令（Passphrase，可选）";
    ctx.inLocalDir.value = "";
    ctx.inRemoteDir.value = "";
    ctx.btnDeleteSite.classList.add("hidden");
    ctx.connectErrorEl.classList.add("hidden");
    renderSiteSidebar();
    ctx.inHost.focus();
  }

  async function ensureVaultUnlockedForSave(): Promise<boolean> {
    await refreshVaultAndSites();
    if (ctx.vaultStatus.unlocked) return true;
    const mode = ctx.vaultStatus.initialized ? "unlock" : "init";
    const ok = await ctx.actions.openVaultModal(mode);
    if (ok) {
      await refreshVaultAndSites();
      renderSiteSidebar();
    }
    return ok;
  }

  async function handleSaveSite(): Promise<void> {
    ctx.connectErrorEl.classList.add("hidden");
    const host = ctx.inHost.value.trim();
    const username = ctx.inUser.value.trim();
    const port = Number(ctx.inPort.value) || 22;
    if (!host || !username) {
      ctx.actions.showConnectError("请先填写主机地址和用户名");
      return;
    }
    const unlocked = await ensureVaultUnlockedForSave();
    if (!unlocked) return;

    const rawPass = ctx.inPass.value;
    const passwordPayload = ctx.editingSiteId
      ? rawPass.length > 0 ? rawPass : null
      : rawPass;
    const rawKey = ctx.inKey.value.trim();
    const keyPayload = ctx.editingSiteId
      ? rawKey.length > 0 ? rawKey : null
      : rawKey;
    const rawPassphrase = ctx.inPassphrase.value;
    const passphrasePayload = ctx.editingSiteId
      ? rawPassphrase.length > 0 ? rawPassphrase : null
      : rawPassphrase;

    try {
      const saved = await sftpApi.saveSite({
        id: ctx.editingSiteId,
        name: ctx.inName.value.trim() || `${username}@${host}`,
        group: ctx.inGroup.value.trim(),
        host,
        port,
        username,
        password: passwordPayload,
        private_key: keyPayload,
        passphrase: passphrasePayload,
        default_local_dir: ctx.inLocalDir.value.trim(),
        default_remote_dir: ctx.inRemoteDir.value.trim(),
      });
      await refreshVaultAndSites();
      selectSiteIntoForm(saved);
      showToast(`已加密保存站点：${saved.name}`, "success", 2200);
    } catch (e) {
      ctx.actions.showConnectError(formatError(e));
    }
  }

  async function handleDeleteSite(): Promise<void> {
    if (!ctx.editingSiteId) return;
    const ok = await ctx.actions.confirmAction("删除站点", "确定从站点密码库中删除该服务器配置？", "删除");
    if (!ok) return;
    try {
      await sftpApi.deleteSite(ctx.editingSiteId);
      await refreshVaultAndSites();
      resetSiteForm(false);
      showToast("已删除站点", "info", 1800);
    } catch (e) {
      ctx.actions.showConnectError(formatError(e));
    }
  }

  return { refreshSettingsSection, renderKnownHostsSettings, refreshVaultAndSites, renderSiteSidebar, selectSiteIntoForm, resetSiteForm, ensureVaultUnlockedForSave, handleSaveSite, handleDeleteSite };
}
