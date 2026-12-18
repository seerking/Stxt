use crate::error::AppError;
use crate::sftp::session::{
    format_sftp_error, join_remote_path, normalize_remote_path, parent_remote_path, SessionPool,
};
use russh_sftp::client::error::Error as SftpError;
use russh_sftp::client::SftpSession;
use russh_sftp::protocol::{FileType, OpenFlags, StatusCode};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::SeekFrom;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter};
use tokio::fs::{self as tfs, OpenOptions};
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
use tokio::sync::{oneshot, Mutex as AsyncMutex, Semaphore};

const CHUNK_SIZE: usize = 64 * 1024;
const PROGRESS_EMIT_INTERVAL_MS: u128 = 150;
const PART_SUFFIX: &str = ".stxt-part";

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum TransferDirection {
    Upload,
    Download,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum TransferStatus {
    Queued,
    Running,
    Paused,
    WaitingConflict,
    Completed,
    Failed,
    Cancelled,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ConflictAction {
    Overwrite,
    Skip,
    Rename,
}

#[derive(Serialize, Clone, Debug)]
pub struct TransferTaskView {
    pub id: String,
    pub batch_id: String,
    pub session_id: String,
    pub direction: TransferDirection,
    pub local_path: String,
    pub remote_path: String,
    pub file_name: String,
    pub total_bytes: u64,
    pub transferred_bytes: u64,
    pub speed_bps: u64,
    pub status: TransferStatus,
    pub error: Option<String>,
    pub created_at_ms: u64,
}

#[derive(Serialize, Clone, Debug)]
pub struct ConflictPromptPayload {
    pub task_id: String,
    pub batch_id: String,
    pub direction: TransferDirection,
    pub file_name: String,
    pub source_size: u64,
    pub source_mtime_ms: u64,
    pub target_size: u64,
    pub target_mtime_ms: u64,
}

#[derive(Serialize, Clone, Debug)]
pub struct SftpLogEvent {
    pub session_id: String,
    pub level: String, // "info" | "success" | "warn" | "error"
    pub message: String,
    pub ts_ms: u64,
}

struct TaskRuntime {
    view: TransferTaskView,
    paused: Arc<AtomicBool>,
    cancelled: Arc<AtomicBool>,
    worker_gen: u64,
    conflict_approved: bool,
}

struct BatchState {
    apply_all_action: Option<ConflictAction>,
}

pub struct TransferManager {
    next_id: AtomicU64,
    max_concurrency: AtomicUsize,
    semaphore: AsyncMutex<Arc<Semaphore>>,
    tasks: AsyncMutex<Vec<Arc<AsyncMutex<TaskRuntime>>>>,
    batches: AsyncMutex<HashMap<String, BatchState>>,
    pending_conflicts: AsyncMutex<HashMap<String, oneshot::Sender<(ConflictAction, bool)>>>,
}

impl Default for TransferManager {
    fn default() -> Self {
        Self::new(3)
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn generate_renamed_filename(name: &str, index: usize) -> String {
    if let Some(dot) = name.rfind('.') {
        if dot > 0 {
            let (stem, ext) = name.split_at(dot);
            return format!("{stem} ({index}){ext}");
        }
    }
    format!("{name} ({index})")
}

pub fn emit_sftp_log(app: &AppHandle, session_id: &str, level: &str, message: impl Into<String>) {
    let _ = app.emit(
        "sftp-log",
        SftpLogEvent {
            session_id: session_id.to_string(),
            level: level.to_string(),
            message: message.into(),
            ts_ms: now_ms(),
        },
    );
}

impl TransferManager {
    pub fn new(initial_concurrency: usize) -> Self {
        let clamped = initial_concurrency.clamp(1, 8);
        Self {
            next_id: AtomicU64::new(1),
            max_concurrency: AtomicUsize::new(clamped),
            semaphore: AsyncMutex::new(Arc::new(Semaphore::new(clamped))),
            tasks: AsyncMutex::new(Vec::new()),
            batches: AsyncMutex::new(HashMap::new()),
            pending_conflicts: AsyncMutex::new(HashMap::new()),
        }
    }

    pub async fn set_max_concurrency(&self, max: usize) -> usize {
        let clamped = max.clamp(1, 8);
        self.max_concurrency.store(clamped, Ordering::Relaxed);
        let mut guard = self.semaphore.lock().await;
        *guard = Arc::new(Semaphore::new(clamped));
        clamped
    }

    pub async fn list_tasks(&self) -> Vec<TransferTaskView> {
        let list = self.tasks.lock().await.clone();
        let mut out = Vec::with_capacity(list.len());
        for cell in list {
            out.push(cell.lock().await.view.clone());
        }
        out
    }

    pub async fn clear_finished(&self) -> Vec<TransferTaskView> {
        let mut guard = self.tasks.lock().await;
        let mut kept = Vec::with_capacity(guard.len());
        for cell in guard.drain(..) {
            let st = cell.lock().await.view.status;
            if !matches!(
                st,
                TransferStatus::Completed | TransferStatus::Cancelled | TransferStatus::Failed
            ) {
                kept.push(cell);
            }
        }
        *guard = kept;
        drop(guard);
        self.list_tasks().await
    }

    async fn find_task(&self, task_id: &str) -> Option<Arc<AsyncMutex<TaskRuntime>>> {
        let list = self.tasks.lock().await.clone();
        for cell in list {
            if cell.lock().await.view.id == task_id {
                return Some(cell);
            }
        }
        None
    }

    pub async fn pause_task(&self, app: &AppHandle, task_id: &str) -> Result<(), AppError> {
        let cell = self
            .find_task(task_id)
            .await
            .ok_or_else(|| "未找到传输任务".to_string())?;
        let mut rt = cell.lock().await;
        if matches!(rt.view.status, TransferStatus::Running | TransferStatus::Queued) {
            rt.paused.store(true, Ordering::SeqCst);
            rt.view.status = TransferStatus::Paused;
            rt.view.speed_bps = 0;
            let _ = app.emit("sftp-transfer-update", rt.view.clone());
        }
        Ok(())
    }

    pub async fn resume_task(
        self: &Arc<Self>,
        app: AppHandle,
        pool: Arc<SessionPool>,
        task_id: &str,
    ) -> Result<(), AppError> {
        let cell = self
            .find_task(task_id)
            .await
            .ok_or_else(|| "未找到传输任务".to_string())?;
        let gen = {
            let mut rt = cell.lock().await;
            if rt.view.status != TransferStatus::Paused {
                return Ok(());
            }
            rt.paused.store(false, Ordering::SeqCst);
            rt.worker_gen += 1;
            rt.view.status = TransferStatus::Queued;
            rt.view.error = None;
            let _ = app.emit("sftp-transfer-update", rt.view.clone());
            rt.worker_gen
        };
        self.spawn_worker(app, pool, cell, gen);
        Ok(())
    }

    pub async fn retry_task(
        self: &Arc<Self>,
        app: AppHandle,
        pool: Arc<SessionPool>,
        task_id: &str,
    ) -> Result<(), AppError> {
        let cell = self
            .find_task(task_id)
            .await
            .ok_or_else(|| "未找到传输任务".to_string())?;
        let gen = {
            let mut rt = cell.lock().await;
            if !matches!(rt.view.status, TransferStatus::Failed | TransferStatus::Cancelled) {
                return Ok(());
            }
            rt.paused.store(false, Ordering::SeqCst);
            rt.cancelled.store(false, Ordering::SeqCst);
            rt.worker_gen += 1;
            rt.view.status = TransferStatus::Queued;
            rt.view.error = None;
            rt.view.speed_bps = 0;
            let _ = app.emit("sftp-transfer-update", rt.view.clone());
            rt.worker_gen
        };
        self.spawn_worker(app, pool, cell, gen);
        Ok(())
    }

    pub async fn cancel_task(&self, app: &AppHandle, task_id: &str) -> Result<(), AppError> {
        let cell = self
            .find_task(task_id)
            .await
            .ok_or_else(|| "未找到传输任务".to_string())?;
        // Wake any pending conflict waiter so it exits cleanly
        if let Some(tx) = self.pending_conflicts.lock().await.remove(task_id) {
            let _ = tx.send((ConflictAction::Skip, false));
        }
        let mut rt = cell.lock().await;
        rt.cancelled.store(true, Ordering::SeqCst);
        rt.paused.store(false, Ordering::SeqCst);
        rt.worker_gen += 1;
        if !matches!(rt.view.status, TransferStatus::Completed) {
            rt.view.status = TransferStatus::Cancelled;
            rt.view.speed_bps = 0;
            let _ = app.emit("sftp-transfer-update", rt.view.clone());
        }
        Ok(())
    }

    pub async fn resolve_conflict(
        &self,
        task_id: &str,
        action: ConflictAction,
        apply_to_all: bool,
    ) -> Result<(), AppError> {
        let tx = self
            .pending_conflicts
            .lock()
            .await
            .remove(task_id)
            .ok_or_else(|| "该冲突确认已失效".to_string())?;
        let _ = tx.send((action, apply_to_all));
        Ok(())
    }

    pub async fn enqueue_batch(
        self: &Arc<Self>,
        app: AppHandle,
        pool: Arc<SessionPool>,
        session_id: String,
        direction: TransferDirection,
        source_paths: Vec<String>,
        dest_dir: String,
    ) -> Result<Vec<TransferTaskView>, AppError> {
        if source_paths.is_empty() {
            return Ok(Vec::new());
        }
        let batch_id = format!("batch_{}", self.next_id.fetch_add(1, Ordering::Relaxed));
        self.batches.lock().await.insert(
            batch_id.clone(),
            BatchState {
                apply_all_action: None,
            },
        );

        let mut planned: Vec<(String, String, String, u64)> = Vec::new(); // (local, remote, fname, size)

        match direction {
            TransferDirection::Upload => {
                let remote_root = normalize_remote_path(&dest_dir);
                let mut dirs_to_create: Vec<String> = Vec::new();
                for src in &source_paths {
                    let src_path = PathBuf::from(src);
                    let meta = std::fs::metadata(&src_path)
                        .map_err(|e| format!("无法访问本地路径 {src}: {e}"))?;
                    let base_name = src_path
                        .file_name()
                        .and_then(|n| n.to_str())
                        .ok_or_else(|| format!("无效文件名: {src}"))?
                        .to_string();
                    if meta.is_dir() {
                        let remote_sub = join_remote_path(&remote_root, &base_name);
                        dirs_to_create.push(remote_sub.clone());
                        collect_local_tree(
                            &src_path,
                            &remote_sub,
                            &mut dirs_to_create,
                            &mut planned,
                        )?;
                    } else {
                        let remote_file = join_remote_path(&remote_root, &base_name);
                        planned.push((src.clone(), remote_file, base_name, meta.len()));
                    }
                }
                if !dirs_to_create.is_empty() {
                    pool.run_with_reconnect(&session_id, move |sftp| {
                        let dirs = dirs_to_create.clone();
                        async move {
                            for d in dirs {
                                ensure_remote_dir_all(&sftp, &d).await?;
                            }
                            Ok(())
                        }
                    })
                    .await?;
                }
            }
            TransferDirection::Download => {
                let local_root = PathBuf::from(&dest_dir);
                std::fs::create_dir_all(&local_root)
                    .map_err(|e| format!("创建本地目标目录失败: {e}"))?;
                let sources = source_paths.clone();
                let root_clone = local_root.clone();
                let (local_dirs, files) = pool
                    .run_with_reconnect(&session_id, move |sftp| {
                        let srcs = sources.clone();
                        let lroot = root_clone.clone();
                        async move { collect_remote_tree(&sftp, &srcs, &lroot).await }
                    })
                    .await?;
                for d in local_dirs {
                    std::fs::create_dir_all(&d)
                        .map_err(|e| format!("创建本地子目录失败: {e}"))?;
                }
                planned = files;
            }
        }

        if planned.is_empty() {
            emit_sftp_log(&app, &session_id, "info", "已创建空目录，无需传输文件");
            return Ok(Vec::new());
        }

        let mut created_views = Vec::with_capacity(planned.len());
        let mut cells = Vec::with_capacity(planned.len());
        for (local_path, remote_path, file_name, total_bytes) in planned {
            let id = format!("tx_{}", self.next_id.fetch_add(1, Ordering::Relaxed));
            let view = TransferTaskView {
                id,
                batch_id: batch_id.clone(),
                session_id: session_id.clone(),
                direction,
                local_path,
                remote_path,
                file_name,
                total_bytes,
                transferred_bytes: 0,
                speed_bps: 0,
                status: TransferStatus::Queued,
                error: None,
                created_at_ms: now_ms(),
            };
            created_views.push(view.clone());
            let cell = Arc::new(AsyncMutex::new(TaskRuntime {
                view: view.clone(),
                paused: Arc::new(AtomicBool::new(false)),
                cancelled: Arc::new(AtomicBool::new(false)),
                worker_gen: 1,
                conflict_approved: false,
            }));
            cells.push(cell);
            let _ = app.emit("sftp-transfer-update", view);
        }

        {
            let mut guard = self.tasks.lock().await;
            guard.extend(cells.iter().cloned());
        }

        emit_sftp_log(
            &app,
            &session_id,
            "info",
            format!(
                "已加入 {} 队列：{} 个文件",
                if direction == TransferDirection::Upload {
                    "上传"
                } else {
                    "下载"
                },
                created_views.len()
            ),
        );

        for cell in cells {
            self.spawn_worker(app.clone(), pool.clone(), cell, 1);
        }

        Ok(created_views)
    }

    fn spawn_worker(
        self: &Arc<Self>,
        app: AppHandle,
        pool: Arc<SessionPool>,
        cell: Arc<AsyncMutex<TaskRuntime>>,
        expected_gen: u64,
    ) {
        let mgr = self.clone();
        tauri::async_runtime::spawn(async move {
            let sem = mgr.semaphore.lock().await.clone();
            let _permit = match sem.acquire_owned().await {
                Ok(p) => p,
                Err(_) => return,
            };

            let (task_id, batch_id, session_id, direction, paused, cancelled, already_approved) = {
                let mut rt = cell.lock().await;
                if rt.worker_gen != expected_gen
                    || rt.cancelled.load(Ordering::SeqCst)
                    || rt.paused.load(Ordering::SeqCst)
                {
                    return;
                }
                rt.view.status = TransferStatus::Running;
                rt.view.error = None;
                let _ = app.emit("sftp-transfer-update", rt.view.clone());
                (
                    rt.view.id.clone(),
                    rt.view.batch_id.clone(),
                    rt.view.session_id.clone(),
                    rt.view.direction,
                    rt.paused.clone(),
                    rt.cancelled.clone(),
                    rt.conflict_approved,
                )
            };

            // Conflict resolution before starting fresh transfer
            if !already_approved {
                match mgr
                    .check_and_resolve_conflict(&app, &pool, &cell, &task_id, &batch_id)
                    .await
                {
                    Ok(true) => {
                        let mut rt = cell.lock().await;
                        rt.conflict_approved = true;
                        rt.view.status = TransferStatus::Running;
                        let _ = app.emit("sftp-transfer-update", rt.view.clone());
                    }
                    Ok(false) => {
                        // Skipped by user
                        let mut rt = cell.lock().await;
                        if rt.view.status != TransferStatus::Cancelled {
                            rt.view.status = TransferStatus::Completed;
                            rt.view.transferred_bytes = rt.view.total_bytes;
                            rt.view.speed_bps = 0;
                            rt.view.error = Some("已跳过同名文件".to_string());
                            let _ = app.emit("sftp-transfer-update", rt.view.clone());
                        }
                        return;
                    }
                    Err(e) => {
                        let mut rt = cell.lock().await;
                        rt.view.status = TransferStatus::Failed;
                        rt.view.error = Some(e.message.clone());
                        rt.view.speed_bps = 0;
                        let _ = app.emit("sftp-transfer-update", rt.view.clone());
                        emit_sftp_log(&app, &session_id, "error", format!("冲突检查失败: {e}"));
                        return;
                    }
                }
            }

            let (local_path, remote_path, file_name) = {
                let rt = cell.lock().await;
                (
                    rt.view.local_path.clone(),
                    rt.view.remote_path.clone(),
                    rt.view.file_name.clone(),
                )
            };

            let ctx = TransferContext {
                app: &app,
                pool: &pool,
                session_id: &session_id,
                cell: &cell,
                paused: &paused,
                cancelled: &cancelled,
            };
            let res = match direction {
                TransferDirection::Upload => {
                    run_resumable_upload(&ctx, &local_path, &remote_path).await
                }
                TransferDirection::Download => {
                    run_resumable_download(&ctx, &remote_path, &local_path).await
                }
            };

            match res {
                Ok(TransferOutcome::Completed) => {
                    let mut rt = cell.lock().await;
                    rt.view.status = TransferStatus::Completed;
                    rt.view.transferred_bytes = rt.view.total_bytes;
                    rt.view.speed_bps = 0;
                    rt.view.error = None;
                    let _ = app.emit("sftp-transfer-update", rt.view.clone());
                    emit_sftp_log(
                        &app,
                        &session_id,
                        "success",
                        format!(
                            "{}完成：{}",
                            if direction == TransferDirection::Upload {
                                "上传"
                            } else {
                                "下载"
                            },
                            file_name
                        ),
                    );
                }
                Ok(TransferOutcome::Paused) => {
                    let mut rt = cell.lock().await;
                    rt.view.status = TransferStatus::Paused;
                    rt.view.speed_bps = 0;
                    let _ = app.emit("sftp-transfer-update", rt.view.clone());
                }
                Ok(TransferOutcome::Cancelled) => {
                    let mut rt = cell.lock().await;
                    rt.view.status = TransferStatus::Cancelled;
                    rt.view.speed_bps = 0;
                    let _ = app.emit("sftp-transfer-update", rt.view.clone());
                }
                Err(e) => {
                    let mut rt = cell.lock().await;
                    rt.view.status = TransferStatus::Failed;
                    rt.view.speed_bps = 0;
                    rt.view.error = Some(e.message.clone());
                    let _ = app.emit("sftp-transfer-update", rt.view.clone());
                    emit_sftp_log(
                        &app,
                        &session_id,
                        "error",
                        format!("传输失败 ({file_name}): {e}"),
                    );
                }
            }
        });
    }

    async fn check_and_resolve_conflict(
        &self,
        app: &AppHandle,
        pool: &Arc<SessionPool>,
        cell: &Arc<AsyncMutex<TaskRuntime>>,
        task_id: &str,
        batch_id: &str,
    ) -> Result<bool, AppError> {
        let (session_id, direction, local_path, remote_path, file_name) = {
            let rt = cell.lock().await;
            (
                rt.view.session_id.clone(),
                rt.view.direction,
                rt.view.local_path.clone(),
                rt.view.remote_path.clone(),
                rt.view.file_name.clone(),
            )
        };

        let conflict_info: Option<(u64, u64, u64, u64)> = match direction {
            TransferDirection::Upload => {
                let remote_meta = pool.stat(&session_id, &remote_path).await?;
                if remote_meta.exists && !remote_meta.is_dir {
                    let local_meta = std::fs::metadata(&local_path)
                        .map_err(|e| format!("读取本地文件元信息失败: {e}"))?;
                    let src_mtime = local_meta
                        .modified()
                        .ok()
                        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                        .map(|d| d.as_millis() as u64)
                        .unwrap_or(0);
                    Some((
                        local_meta.len(),
                        src_mtime,
                        remote_meta.size_bytes,
                        remote_meta.mtime_ms,
                    ))
                } else {
                    None
                }
            }
            TransferDirection::Download => {
                let target = Path::new(&local_path);
                if target.is_file() {
                    let tgt_meta = std::fs::metadata(target)
                        .map_err(|e| format!("读取本地目标元信息失败: {e}"))?;
                    let tgt_mtime = tgt_meta
                        .modified()
                        .ok()
                        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                        .map(|d| d.as_millis() as u64)
                        .unwrap_or(0);
                    let remote_meta = pool.stat(&session_id, &remote_path).await?;
                    Some((
                        remote_meta.size_bytes,
                        remote_meta.mtime_ms,
                        tgt_meta.len(),
                        tgt_mtime,
                    ))
                } else {
                    None
                }
            }
        };

        let Some((source_size, source_mtime_ms, target_size, target_mtime_ms)) = conflict_info
        else {
            return Ok(true);
        };

        // Check batch-level apply_to_all policy first
        let cached_action = {
            let batches = self.batches.lock().await;
            batches.get(batch_id).and_then(|b| b.apply_all_action)
        };

        let action = if let Some(act) = cached_action {
            act
        } else {
            let (tx, rx) = oneshot::channel();
            self.pending_conflicts
                .lock()
                .await
                .insert(task_id.to_string(), tx);
            {
                let mut rt = cell.lock().await;
                rt.view.status = TransferStatus::WaitingConflict;
                let _ = app.emit("sftp-transfer-update", rt.view.clone());
            }
            let _ = app.emit(
                "sftp-transfer-conflict",
                ConflictPromptPayload {
                    task_id: task_id.to_string(),
                    batch_id: batch_id.to_string(),
                    direction,
                    file_name: file_name.clone(),
                    source_size,
                    source_mtime_ms,
                    target_size,
                    target_mtime_ms,
                },
            );
            let (chosen, apply_all) = rx
                .await
                .map_err(|_| "已取消同名文件冲突处理".to_string())?;
            if apply_all {
                if let Some(batch) = self.batches.lock().await.get_mut(batch_id) {
                    batch.apply_all_action = Some(chosen);
                }
            }
            chosen
        };

        match action {
            ConflictAction::Overwrite => Ok(true),
            ConflictAction::Skip => Ok(false),
            ConflictAction::Rename => {
                match direction {
                    TransferDirection::Upload => {
                        let parent = parent_remote_path(&remote_path)
                            .unwrap_or_else(|| "/".to_string());
                        for idx in 1..=999 {
                            let cand_name = generate_renamed_filename(&file_name, idx);
                            let cand_path = join_remote_path(&parent, &cand_name);
                            if !pool.stat(&session_id, &cand_path).await?.exists {
                                let mut rt = cell.lock().await;
                                rt.view.remote_path = cand_path;
                                rt.view.file_name = cand_name;
                                break;
                            }
                        }
                    }
                    TransferDirection::Download => {
                        let parent = Path::new(&local_path)
                            .parent()
                            .unwrap_or_else(|| Path::new("."))
                            .to_path_buf();
                        for idx in 1..=999 {
                            let cand_name = generate_renamed_filename(&file_name, idx);
                            let cand_path = parent.join(&cand_name);
                            if !cand_path.exists() {
                                let mut rt = cell.lock().await;
                                rt.view.local_path = cand_path.to_string_lossy().into_owned();
                                rt.view.file_name = cand_name;
                                break;
                            }
                        }
                    }
                }
                Ok(true)
            }
        }
    }
}

struct TransferContext<'a> {
    app: &'a AppHandle,
    pool: &'a Arc<SessionPool>,
    session_id: &'a str,
    cell: &'a Arc<AsyncMutex<TaskRuntime>>,
    paused: &'a Arc<AtomicBool>,
    cancelled: &'a Arc<AtomicBool>,
}

enum TransferOutcome {
    Completed,
    Paused,
    Cancelled,
}

async fn run_resumable_upload(
    ctx: &TransferContext<'_>,
    local_path: &str,
    remote_path: &str,
) -> Result<TransferOutcome, AppError> {
    let local_meta = tfs::metadata(local_path)
        .await
        .map_err(|e| format!("读取本地文件失败: {e}"))?;
    let total = local_meta.len();
    let part_remote = format!("{remote_path}{PART_SUFFIX}");

    let (sftp, gen) = ctx.pool.get_sftp(ctx.session_id).await?;
    let sftp = match sftp.try_exists(part_remote.clone()).await {
        Ok(_) => sftp,
        Err(_) => ctx.pool.reconnect_if_stale(ctx.session_id, gen).await?,
    };

    if let Some(parent) = parent_remote_path(remote_path) {
        ensure_remote_dir_all(&sftp, &parent)
            .await
            .map_err(|e| format_sftp_error(&e))?;
    }

    let existing_offset = match sftp.metadata(part_remote.clone()).await {
        Ok(m) => m.size.unwrap_or(0).min(total),
        Err(_) => 0,
    };

    let mut local_file = tfs::File::open(local_path)
        .await
        .map_err(|e| format!("打开本地文件失败: {e}"))?;
    local_file
        .seek(SeekFrom::Start(existing_offset))
        .await
        .map_err(|e| format!("定位本地文件偏移失败: {e}"))?;

    let mut remote_file = if existing_offset > 0 {
        let mut f = sftp
            .open_with_flags(part_remote.clone(), OpenFlags::CREATE | OpenFlags::WRITE)
            .await
            .map_err(|e| format_sftp_error(&e))?;
        f.seek(SeekFrom::Start(existing_offset))
            .await
            .map_err(|e| format!("定位远端断点位置失败: {e}"))?;
        f
    } else {
        sftp.create(part_remote.clone())
            .await
            .map_err(|e| format_sftp_error(&e))?
    };

    let mut transferred = existing_offset;
    let mut buf = vec![0u8; CHUNK_SIZE];
    let mut last_emit = Instant::now();
    let mut window_start = Instant::now();
    let mut window_bytes: u64 = 0;

    loop {
        if ctx.cancelled.load(Ordering::SeqCst) {
            let _ = remote_file.close().await;
            let _ = sftp.remove_file(part_remote).await;
            return Ok(TransferOutcome::Cancelled);
        }
        if ctx.paused.load(Ordering::SeqCst) {
            let _ = remote_file.flush().await;
            let _ = remote_file.close().await;
            update_task_progress(ctx.app, ctx.cell, total, transferred, 0).await;
            return Ok(TransferOutcome::Paused);
        }

        let n = local_file
            .read(&mut buf)
            .await
            .map_err(|e| format!("读取本地文件失败: {e}"))?;
        if n == 0 {
            break;
        }
        remote_file
            .write_all(&buf[..n])
            .await
            .map_err(|e| format!("上传数据失败: {e}"))?;

        transferred += n as u64;
        window_bytes += n as u64;

        if last_emit.elapsed().as_millis() >= PROGRESS_EMIT_INTERVAL_MS {
            let elapsed_ms = window_start.elapsed().as_millis().max(1) as u64;
            let speed = window_bytes.saturating_mul(1000) / elapsed_ms;
            update_task_progress(ctx.app, ctx.cell, total, transferred, speed).await;
            last_emit = Instant::now();
            if window_start.elapsed() >= Duration::from_secs(2) {
                window_start = Instant::now();
                window_bytes = 0;
            }
        }
    }

    remote_file
        .flush()
        .await
        .map_err(|e| format!("刷新远端缓冲失败: {e}"))?;
    remote_file
        .close()
        .await
        .map_err(|e| format!("关闭远端文件失败: {e}"))?;

    // Atomically move .stxt-part -> final remote_path
    match sftp
        .posix_rename(part_remote.clone(), remote_path.to_string())
        .await
    {
        Ok(true) => {}
        _ => {
            if sftp.try_exists(remote_path.to_string()).await.unwrap_or(false) {
                let _ = sftp.remove_file(remote_path.to_string()).await;
            }
            sftp.rename(part_remote, remote_path.to_string())
                .await
                .map_err(|e| format_sftp_error(&e))?;
        }
    }

    Ok(TransferOutcome::Completed)
}

async fn run_resumable_download(
    ctx: &TransferContext<'_>,
    remote_path: &str,
    local_path: &str,
) -> Result<TransferOutcome, AppError> {
    let (sftp, gen) = ctx.pool.get_sftp(ctx.session_id).await?;
    let (sftp, remote_meta) = match sftp.metadata(remote_path.to_string()).await {
        Ok(m) => (sftp, m),
        Err(_) => {
            let fresh = ctx.pool.reconnect_if_stale(ctx.session_id, gen).await?;
            let m = fresh
                .metadata(remote_path.to_string())
                .await
                .map_err(|e| format_sftp_error(&e))?;
            (fresh, m)
        }
    };

    let total = remote_meta.size.unwrap_or(0);
    let part_local = PathBuf::from(format!("{local_path}{PART_SUFFIX}"));
    if let Some(parent) = part_local.parent() {
        tfs::create_dir_all(parent)
            .await
            .map_err(|e| format!("创建本地目录失败: {e}"))?;
    }

    let existing_offset = match tfs::metadata(&part_local).await {
        Ok(m) => m.len().min(total),
        Err(_) => 0,
    };

    let mut remote_file = sftp
        .open(remote_path.to_string())
        .await
        .map_err(|e| format_sftp_error(&e))?;
    if existing_offset > 0 {
        remote_file
            .seek(SeekFrom::Start(existing_offset))
            .await
            .map_err(|e| format!("定位远端文件断点失败: {e}"))?;
    }

    let mut local_file = if existing_offset > 0 {
        let mut f = OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(false)
            .open(&part_local)
            .await
            .map_err(|e| format!("打开本地断点文件失败: {e}"))?;
        f.seek(SeekFrom::Start(existing_offset))
            .await
            .map_err(|e| format!("定位本地断点文件失败: {e}"))?;
        f
    } else {
        tfs::File::create(&part_local)
            .await
            .map_err(|e| format!("创建本地临时文件失败: {e}"))?
    };

    let mut transferred = existing_offset;
    let mut buf = vec![0u8; CHUNK_SIZE];
    let mut last_emit = Instant::now();
    let mut window_start = Instant::now();
    let mut window_bytes: u64 = 0;

    loop {
        if ctx.cancelled.load(Ordering::SeqCst) {
            let _ = remote_file.close().await;
            drop(local_file);
            let _ = tfs::remove_file(&part_local).await;
            return Ok(TransferOutcome::Cancelled);
        }
        if ctx.paused.load(Ordering::SeqCst) {
            let _ = local_file.flush().await;
            let _ = remote_file.close().await;
            update_task_progress(ctx.app, ctx.cell, total, transferred, 0).await;
            return Ok(TransferOutcome::Paused);
        }

        let n = remote_file
            .read(&mut buf)
            .await
            .map_err(|e| format!("下载读取远端数据失败: {e}"))?;
        if n == 0 {
            break;
        }
        local_file
            .write_all(&buf[..n])
            .await
            .map_err(|e| format!("写入本地文件失败: {e}"))?;

        transferred += n as u64;
        window_bytes += n as u64;

        if last_emit.elapsed().as_millis() >= PROGRESS_EMIT_INTERVAL_MS {
            let elapsed_ms = window_start.elapsed().as_millis().max(1) as u64;
            let speed = window_bytes.saturating_mul(1000) / elapsed_ms;
            update_task_progress(ctx.app, ctx.cell, total, transferred, speed).await;
            last_emit = Instant::now();
            if window_start.elapsed() >= Duration::from_secs(2) {
                window_start = Instant::now();
                window_bytes = 0;
            }
        }
    }

    local_file
        .flush()
        .await
        .map_err(|e| format!("刷新本地文件失败: {e}"))?;
    drop(local_file);
    let _ = remote_file.close().await;

    let final_local = PathBuf::from(local_path);
    if final_local.exists() {
        let _ = tfs::remove_file(&final_local).await;
    }
    tfs::rename(&part_local, &final_local)
        .await
        .map_err(|e| format!("完成下载重命名失败: {e}"))?;

    Ok(TransferOutcome::Completed)
}

async fn update_task_progress(
    app: &AppHandle,
    cell: &Arc<AsyncMutex<TaskRuntime>>,
    total: u64,
    transferred: u64,
    speed_bps: u64,
) {
    let mut rt = cell.lock().await;
    rt.view.total_bytes = total;
    rt.view.transferred_bytes = transferred;
    rt.view.speed_bps = speed_bps;
    let _ = app.emit("sftp-transfer-update", rt.view.clone());
}

fn collect_local_tree(
    local_dir: &Path,
    remote_dir: &str,
    dirs_out: &mut Vec<String>,
    files_out: &mut Vec<(String, String, String, u64)>,
) -> Result<(), AppError> {
    let entries = std::fs::read_dir(local_dir)
        .map_err(|e| format!("遍历本地目录 {} 失败: {e}", local_dir.display()))?;
    for entry in entries.flatten() {
        let ep = entry.path();
        let name = entry.file_name().to_string_lossy().into_owned();
        let meta = match std::fs::metadata(&ep) {
            Ok(m) => m,
            Err(_) => continue,
        };
        let remote_child = join_remote_path(remote_dir, &name);
        if meta.is_dir() {
            dirs_out.push(remote_child.clone());
            collect_local_tree(&ep, &remote_child, dirs_out, files_out)?;
        } else if meta.is_file() {
            files_out.push((
                ep.to_string_lossy().into_owned(),
                remote_child,
                name,
                meta.len(),
            ));
        }
    }
    Ok(())
}

async fn collect_remote_tree(
    sftp: &SftpSession,
    remote_sources: &[String],
    local_root: &Path,
) -> Result<(Vec<PathBuf>, Vec<(String, String, String, u64)>), SftpError> {
    let mut local_dirs = Vec::new();
    let mut files = Vec::new();
    let mut stack: Vec<(String, PathBuf)> = Vec::new();

    for raw in remote_sources {
        let norm = normalize_remote_path(raw);
        let name = norm.rsplit('/').next().unwrap_or("item").to_string();
        let meta = sftp.metadata(norm.clone()).await?;
        let dest = local_root.join(&name);
        if meta.file_type().is_dir() {
            local_dirs.push(dest.clone());
            stack.push((norm, dest));
        } else {
            files.push((
                dest.to_string_lossy().into_owned(),
                norm,
                name,
                meta.size.unwrap_or(0),
            ));
        }
    }

    while let Some((rdir, ldir)) = stack.pop() {
        let rd = sftp.read_dir(rdir.clone()).await?;
        for entry in rd {
            let name = entry.file_name();
            if name == "." || name == ".." {
                continue;
            }
            let rchild = join_remote_path(&rdir, &name);
            let lchild = ldir.join(&name);
            if entry.file_type() == FileType::Dir {
                local_dirs.push(lchild.clone());
                stack.push((rchild, lchild));
            } else if entry.file_type() == FileType::File {
                files.push((
                    lchild.to_string_lossy().into_owned(),
                    rchild,
                    name,
                    entry.metadata().size.unwrap_or(0),
                ));
            }
        }
    }

    Ok((local_dirs, files))
}

async fn ensure_remote_dir_all(sftp: &SftpSession, remote_dir: &str) -> Result<(), SftpError> {
    let norm = normalize_remote_path(remote_dir);
    if norm == "/" || sftp.try_exists(norm.clone()).await.unwrap_or(false) {
        return Ok(());
    }
    let mut cur = String::new();
    for seg in norm.split('/').filter(|s| !s.is_empty()) {
        cur.push('/');
        cur.push_str(seg);
        if !sftp.try_exists(cur.clone()).await.unwrap_or(false) {
            match sftp.create_dir(cur.clone()).await {
                Ok(()) => {}
                Err(SftpError::Status(st)) if st.status_code == StatusCode::Failure => {
                    // Could already exist due to race
                    if !sftp.try_exists(cur.clone()).await.unwrap_or(false) {
                        return Err(SftpError::Status(st));
                    }
                }
                Err(e) => return Err(e),
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_generate_renamed_filename() {
        assert_eq!(generate_renamed_filename("report.txt", 1), "report (1).txt");
        assert_eq!(generate_renamed_filename("archive.tar.gz", 2), "archive.tar (2).gz");
        assert_eq!(generate_renamed_filename("Makefile", 1), "Makefile (1)");
        assert_eq!(generate_renamed_filename(".bashrc", 1), ".bashrc (1)");
    }
}
