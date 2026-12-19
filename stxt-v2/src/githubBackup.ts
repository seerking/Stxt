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

export async function backupVaultToGist(
  token: string,
  encryptedVaultJson: string,
): Promise<{ gistId: string; updatedAt: string }> {
  const data = await invoke<{ gist_id: string; updated_at: string }>(
    "github_gist_backup",
    { token, content: encryptedVaultJson },
  );
  return { gistId: data.gist_id, updatedAt: data.updated_at };
}

export async function restoreVaultFromGist(token: string): Promise<string> {
  return invoke<string>("github_gist_restore", { token });
}
