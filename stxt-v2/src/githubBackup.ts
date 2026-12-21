import { invoke } from "@tauri-apps/api/core";

const TOKEN_STORAGE_KEY = "stxt.github.token";
const USER_STORAGE_KEY = "stxt.github.user";

export interface GitHubUserProfile {
  login: string;
  name?: string | null;
  avatar_url?: string | null;
}

export function getSavedGitHubToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function getSavedGitHubUser(): GitHubUserProfile | null {
  try {
    const raw = localStorage.getItem(USER_STORAGE_KEY);
    return raw ? (JSON.parse(raw) as GitHubUserProfile) : null;
  } catch {
    return null;
  }
}

export function saveGitHubUser(user: GitHubUserProfile | null): void {
  try {
    if (user) {
      localStorage.setItem(USER_STORAGE_KEY, JSON.stringify(user));
    } else {
      localStorage.removeItem(USER_STORAGE_KEY);
    }
  } catch {
    // ignore storage errors
  }
}

export function saveGitHubToken(token: string | null): void {
  try {
    if (token) {
      localStorage.setItem(TOKEN_STORAGE_KEY, token);
    } else {
      localStorage.removeItem(TOKEN_STORAGE_KEY);
      localStorage.removeItem(USER_STORAGE_KEY);
    }
  } catch {
    // ignore storage errors
  }
}

export async function fetchGitHubUser(token: string): Promise<GitHubUserProfile> {
  const data = await invoke<GitHubUserProfile>("github_fetch_user", { token });
  const profile: GitHubUserProfile = {
    login: data.login,
    name: data.name ?? null,
    avatar_url: data.avatar_url ?? null,
  };
  saveGitHubUser(profile);
  return profile;
}

export interface GitHubDeviceStartResult {
  device_code: string;
  user_code: string;
  verification_uri: string;
  expires_in: number;
  interval: number;
}

export type GitHubDevicePollResult =
  | { status: "ok"; access_token: string }
  | { status: "pending"; interval?: number | null }
  | { status: "slow_down"; interval?: number | null }
  | { status: "expired" }
  | { status: "denied" };

export async function startGitHubDeviceFlow(
  clientId?: string,
): Promise<GitHubDeviceStartResult> {
  return invoke<GitHubDeviceStartResult>("github_device_start", {
    clientId: clientId?.trim() || null,
  });
}

export async function pollGitHubDeviceFlow(
  deviceCode: string,
  clientId?: string,
): Promise<GitHubDevicePollResult> {
  return invoke<GitHubDevicePollResult>("github_device_poll", {
    deviceCode,
    clientId: clientId?.trim() || null,
  });
}

export async function checkGistBackup(
  token: string,
): Promise<{ gistId: string; updatedAt: string } | null> {
  const data = await invoke<{ gist_id: string; updated_at: string } | null>(
    "github_gist_check",
    { token },
  );
  if (!data) return null;
  return { gistId: data.gist_id, updatedAt: data.updated_at };
}

export async function backupVaultToGist(
  token: string,
  encryptedVaultJson: string,
): Promise<{ gistId: string; updatedAt: string; deletedCount: number }> {
  const data = await invoke<{
    gist_id: string;
    updated_at: string;
    deleted_count?: number;
  }>("github_gist_backup", { token, content: encryptedVaultJson });
  return {
    gistId: data.gist_id,
    updatedAt: data.updated_at,
    deletedCount: data.deleted_count ?? 0,
  };
}

export async function restoreVaultFromGist(token: string): Promise<string> {
  return invoke<string>("github_gist_restore", { token });
}

export async function deleteGistBackup(token: string): Promise<number> {
  return invoke<number>("github_gist_delete", { token });
}
