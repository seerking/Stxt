export const IMAGE_EXTENSIONS = new Set([
  "png",
  "apng",
  "jpg",
  "jpeg",
  "jfif",
  "jpe",
  "pjpeg",
  "pjp",
  "gif",
  "webp",
  "bmp",
  "dib",
  "svg",
  "ico",
  "cur",
  "avif",
]);

export function isImageFile(path: string | null, title?: string): boolean {
  const raw = (path || title || "").trim();
  if (!raw) return false;
  const base = raw.split(/[\\/]/).pop() || raw;
  const lower = base.toLowerCase();
  const dot = lower.lastIndexOf(".");
  if (dot <= 0 || dot === lower.length - 1) return false;
  return IMAGE_EXTENSIONS.has(lower.slice(dot + 1));
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export type ImageBgMode = "checker" | "dark" | "light";

export interface ImageTabData {
  dataUrl: string | null;
  sizeBytes: number;
  mime: string;
  naturalWidth: number;
  naturalHeight: number;
  scale: number;
  fitMode: boolean;
  offsetX: number;
  offsetY: number;
  rotate: number;
  flipX: boolean;
  bgMode: ImageBgMode;
  siblings: string[];
  siblingIndex: number;
}

export function createDefaultImageData(): ImageTabData {
  return {
    dataUrl: null,
    sizeBytes: 0,
    mime: "",
    naturalWidth: 0,
    naturalHeight: 0,
    scale: 1,
    fitMode: true,
    offsetX: 0,
    offsetY: 0,
    rotate: 0,
    flipX: false,
    bgMode: "checker",
    siblings: [],
    siblingIndex: -1,
  };
}

export interface ImageViewerCallbacks {
  onNavigateSibling: (direction: -1 | 1) => void;
  onStatusChange: () => void;
}

export class ImageViewerController {
  private stage: HTMLElement;
  private img: HTMLImageElement;
  private zoomLabel: HTMLElement;
  private navLabel: HTMLElement;
  private btnPrev: HTMLButtonElement;
  private btnNext: HTMLButtonElement;
  private callbacks: ImageViewerCallbacks;

  private data: ImageTabData | null = null;
  private dragging = false;
  private dragStartX = 0;
  private dragStartY = 0;
  private dragOriginX = 0;
  private dragOriginY = 0;

  constructor(callbacks: ImageViewerCallbacks) {
    this.callbacks = callbacks;
    this.stage = document.getElementById("image-stage")!;
    this.img = document.getElementById("image-viewer-img") as HTMLImageElement;
    this.zoomLabel = document.getElementById("img-zoom-label")!;
    this.navLabel = document.getElementById("img-nav-label")!;
    this.btnPrev = document.getElementById("btn-img-prev") as HTMLButtonElement;
    this.btnNext = document.getElementById("btn-img-next") as HTMLButtonElement;

    this.bindEvents();
  }

  private bindEvents() {
    this.img.onload = () => {
      if (!this.data) return;
      this.data.naturalWidth = this.img.naturalWidth;
      this.data.naturalHeight = this.img.naturalHeight;
      if (this.data.fitMode) {
        this.computeFitScale();
      }
      this.render();
      this.callbacks.onStatusChange();
    };

    this.stage.addEventListener(
      "wheel",
      (e) => {
        if (!this.data) return;
        e.preventDefault();
        const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
        this.setZoom(this.data.scale * factor);
      },
      { passive: false }
    );

    this.stage.addEventListener("mousedown", (e) => {
      if (!this.data || e.button !== 0) return;
      this.dragging = true;
      this.dragStartX = e.clientX;
      this.dragStartY = e.clientY;
      this.dragOriginX = this.data.offsetX;
      this.dragOriginY = this.data.offsetY;
      this.stage.classList.add("dragging");
    });

    window.addEventListener("mousemove", (e) => {
      if (!this.dragging || !this.data) return;
      this.data.offsetX = this.dragOriginX + (e.clientX - this.dragStartX);
      this.data.offsetY = this.dragOriginY + (e.clientY - this.dragStartY);
      this.render();
    });

    window.addEventListener("mouseup", () => {
      if (!this.dragging) return;
      this.dragging = false;
      this.stage.classList.remove("dragging");
    });

    this.stage.addEventListener("dblclick", () => {
      if (!this.data) return;
      if (this.data.fitMode) {
        this.resetActualSize();
      } else {
        this.fitToWindow();
      }
    });

    this.btnPrev.onclick = () => this.callbacks.onNavigateSibling(-1);
    this.btnNext.onclick = () => this.callbacks.onNavigateSibling(1);
    document.getElementById("btn-img-zoom-in")!.onclick = () => this.zoomBy(1.25);
    document.getElementById("btn-img-zoom-out")!.onclick = () => this.zoomBy(0.8);
    document.getElementById("btn-img-fit")!.onclick = () => this.fitToWindow();
    document.getElementById("btn-img-actual")!.onclick = () => this.resetActualSize();
    document.getElementById("btn-img-rot-l")!.onclick = () => this.rotateBy(-90);
    document.getElementById("btn-img-rot-r")!.onclick = () => this.rotateBy(90);
    document.getElementById("btn-img-flip")!.onclick = () => this.toggleFlip();
    document.getElementById("btn-img-bg")!.onclick = () => this.cycleBackground();
  }

  public bindTab(data: ImageTabData) {
    this.data = data;
    if (data.dataUrl) {
      if (this.img.src !== data.dataUrl) {
        this.img.src = data.dataUrl;
      } else if (data.fitMode && data.naturalWidth > 0) {
        this.computeFitScale();
      }
    } else {
      this.img.removeAttribute("src");
    }
    this.render();
  }

  public computeFitScale() {
    if (!this.data || this.data.naturalWidth === 0 || this.data.naturalHeight === 0) return;
    const rect = this.stage.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const pad = 48;
    const swapped = Math.abs(this.data.rotate % 180) === 90;
    const iw = swapped ? this.data.naturalHeight : this.data.naturalWidth;
    const ih = swapped ? this.data.naturalWidth : this.data.naturalHeight;
    const ratio = Math.min((rect.width - pad) / iw, (rect.height - pad) / ih, 1);
    this.data.scale = Math.max(0.05, ratio);
    this.data.offsetX = 0;
    this.data.offsetY = 0;
  }

  public fitToWindow() {
    if (!this.data) return;
    this.data.fitMode = true;
    this.computeFitScale();
    this.render();
    this.callbacks.onStatusChange();
  }

  public resetActualSize() {
    if (!this.data) return;
    this.data.fitMode = false;
    this.data.scale = 1;
    this.data.offsetX = 0;
    this.data.offsetY = 0;
    this.render();
    this.callbacks.onStatusChange();
  }

  public zoomBy(factor: number) {
    if (!this.data) return;
    this.setZoom(this.data.scale * factor);
  }

  public setZoom(scale: number) {
    if (!this.data) return;
    this.data.fitMode = false;
    this.data.scale = Math.max(0.1, Math.min(8, scale));
    this.render();
    this.callbacks.onStatusChange();
  }

  public rotateBy(deg: number) {
    if (!this.data) return;
    this.data.rotate = (this.data.rotate + deg) % 360;
    if (this.data.fitMode) this.computeFitScale();
    this.render();
  }

  public toggleFlip() {
    if (!this.data) return;
    this.data.flipX = !this.data.flipX;
    this.render();
  }

  public cycleBackground() {
    if (!this.data) return;
    const order: ImageBgMode[] = ["checker", "dark", "light"];
    const next = order[(order.indexOf(this.data.bgMode) + 1) % order.length];
    this.data.bgMode = next;
    this.render();
  }

  public render() {
    if (!this.data) return;
    this.stage.dataset.bg = this.data.bgMode;
    const sx = this.data.flipX ? -this.data.scale : this.data.scale;
    const sy = this.data.scale;
    this.img.style.transform = `translate(${this.data.offsetX}px, ${this.data.offsetY}px) rotate(${this.data.rotate}deg) scale(${sx}, ${sy})`;
    this.zoomLabel.textContent = `${Math.round(this.data.scale * 100)}%`;

    const total = this.data.siblings.length;
    if (total > 1 && this.data.siblingIndex >= 0) {
      this.navLabel.textContent = `${this.data.siblingIndex + 1} / ${total}`;
      this.btnPrev.disabled = false;
      this.btnNext.disabled = false;
    } else {
      this.navLabel.textContent = "1 / 1";
      this.btnPrev.disabled = true;
      this.btnNext.disabled = true;
    }
  }
}

/**
 * Markdown 阅读/预览中点击图片弹出的轻量全屏灯箱
 */
export class ImageLightbox {
  private backdrop: HTMLElement;
  private img: HTMLImageElement;
  private caption: HTMLElement;
  private scale = 1;
  private rotate = 0;

  constructor() {
    this.backdrop = document.getElementById("image-lightbox")!;
    this.img = document.getElementById("lightbox-img") as HTMLImageElement;
    this.caption = document.getElementById("lightbox-caption")!;

    document.getElementById("btn-lightbox-close")!.onclick = () => this.close();
    document.getElementById("btn-lightbox-zoom-in")!.onclick = (e) => {
      e.stopPropagation();
      this.scale = Math.min(6, this.scale * 1.25);
      this.applyTransform();
    };
    document.getElementById("btn-lightbox-zoom-out")!.onclick = (e) => {
      e.stopPropagation();
      this.scale = Math.max(0.2, this.scale * 0.8);
      this.applyTransform();
    };
    document.getElementById("btn-lightbox-rotate")!.onclick = (e) => {
      e.stopPropagation();
      this.rotate = (this.rotate + 90) % 360;
      this.applyTransform();
    };
    this.backdrop.onclick = (e) => {
      if (e.target === this.backdrop) this.close();
    };
    this.backdrop.addEventListener(
      "wheel",
      (e) => {
        if (this.isOpen()) {
          e.preventDefault();
          this.scale = Math.max(0.2, Math.min(6, this.scale * (e.deltaY < 0 ? 1.15 : 1 / 1.15)));
          this.applyTransform();
        }
      },
      { passive: false }
    );
  }

  public isOpen(): boolean {
    return !this.backdrop.classList.contains("hidden");
  }

  public open(src: string, alt = "") {
    this.scale = 1;
    this.rotate = 0;
    this.img.src = src;
    this.caption.textContent = alt || "图片预览（滚轮缩放 / Esc 关闭）";
    this.applyTransform();
    this.backdrop.classList.remove("hidden");
  }

  public close() {
    this.backdrop.classList.add("hidden");
  }

  private applyTransform() {
    this.img.style.transform = `rotate(${this.rotate}deg) scale(${this.scale})`;
  }
}
