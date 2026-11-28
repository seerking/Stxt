use gpui::{rgb, rgba, Hsla, Rgba, WindowAppearance};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
pub enum ThemeMode {
    #[default]
    System,
    Light,
    Dark,
}

impl ThemeMode {
    pub fn label(self) -> &'static str {
        match self {
            ThemeMode::System => "跟随系统",
            ThemeMode::Light => "浅色模式",
            ThemeMode::Dark => "深色模式",
        }
    }

    pub fn next(self) -> Self {
        match self {
            ThemeMode::System => ThemeMode::Dark,
            ThemeMode::Dark => ThemeMode::Light,
            ThemeMode::Light => ThemeMode::System,
        }
    }

    pub fn is_dark(self, appearance: WindowAppearance) -> bool {
        match self {
            ThemeMode::Dark => true,
            ThemeMode::Light => false,
            ThemeMode::System => matches!(
                appearance,
                WindowAppearance::Dark | WindowAppearance::VibrantDark
            ),
        }
    }
}

#[derive(Debug, Clone, Copy)]
pub struct ThemePalette {
    pub is_dark: bool,
    pub bg: Rgba,
    pub chrome_bg: Rgba,
    pub tab_active_bg: Rgba,
    pub tab_hover_bg: Rgba,
    pub panel_bg: Rgba,
    pub fg: Rgba,
    pub muted: Rgba,
    pub border: Rgba,
    pub accent: Rgba,
    pub accent_soft: Rgba,
    pub active_line_bg: Rgba,
    pub selection_bg: Rgba,
    pub gutter_bg: Rgba,
    pub gutter_fg: Rgba,
    pub status_bg: Rgba,
    pub warning_bg: Rgba,
    pub warning_fg: Rgba,
    pub danger: Rgba,
    pub cursor: Hsla,
}

impl ThemePalette {
    pub fn for_dark(is_dark: bool) -> Self {
        if is_dark {
            Self {
                is_dark: true,
                bg: rgb(0x141417),
                chrome_bg: rgb(0x1c1c21),
                tab_active_bg: rgb(0x141417),
                tab_hover_bg: rgb(0x27272e),
                panel_bg: rgb(0x202026),
                fg: rgb(0xf4f4f5),
                muted: rgb(0xa1a1aa),
                border: rgb(0x2e2e36),
                accent: rgb(0x6366f1),
                accent_soft: rgba(0x6366f130),
                active_line_bg: rgb(0x1e1e24),
                selection_bg: rgba(0x6366f155),
                gutter_bg: rgb(0x16161a),
                gutter_fg: rgb(0x636370),
                status_bg: rgb(0x18181d),
                warning_bg: rgb(0x3f2e12),
                warning_fg: rgb(0xfbbf24),
                danger: rgb(0xef4444),
                cursor: rgb(0x818cf8).into(),
            }
        } else {
            Self {
                is_dark: false,
                bg: rgb(0xfdfdfd),
                chrome_bg: rgb(0xf3f4f6),
                tab_active_bg: rgb(0xfdfdfd),
                tab_hover_bg: rgb(0xe5e7eb),
                panel_bg: rgb(0xf8f9fa),
                fg: rgb(0x18181b),
                muted: rgb(0x6b7280),
                border: rgb(0xe4e4e7),
                accent: rgb(0xb45309),
                accent_soft: rgba(0xb4530922),
                active_line_bg: rgb(0xf5f5f4),
                selection_bg: rgba(0xb4530938),
                gutter_bg: rgb(0xf7f7f8),
                gutter_fg: rgb(0x9ca3af),
                status_bg: rgb(0xf3f4f6),
                warning_bg: rgb(0xfef3c7),
                warning_fg: rgb(0x92400e),
                danger: rgb(0xdc2626),
                cursor: rgb(0xb45309).into(),
            }
        }
    }
}
