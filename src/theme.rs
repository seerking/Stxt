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
                bg: rgb(0x131417),
                chrome_bg: rgb(0x181a1f),
                tab_active_bg: rgb(0x131417),
                tab_hover_bg: rgb(0x23262e),
                panel_bg: rgb(0x1e2027),
                fg: rgb(0xedeff5),
                muted: rgb(0x8e95a5),
                border: rgb(0x2a2d37),
                accent: rgb(0x6366f1),
                accent_soft: rgba(0x6366f12e),
                active_line_bg: rgb(0x1b1d24),
                selection_bg: rgba(0x6366f150),
                gutter_bg: rgb(0x131417),
                gutter_fg: rgb(0x525866),
                status_bg: rgb(0x16181d),
                warning_bg: rgb(0x3b2c12),
                warning_fg: rgb(0xfbbf24),
                danger: rgb(0xef4444),
                cursor: rgb(0x818cf8).into(),
            }
        } else {
            Self {
                is_dark: false,
                bg: rgb(0xfaf9f6),
                chrome_bg: rgb(0xf1f0eb),
                tab_active_bg: rgb(0xfaf9f6),
                tab_hover_bg: rgb(0xe6e4dd),
                panel_bg: rgb(0xf5f4ef),
                fg: rgb(0x1f2328),
                muted: rgb(0x6e7681),
                border: rgb(0xe3e1d9),
                accent: rgb(0x4f46e5),
                accent_soft: rgba(0x4f46e51f),
                active_line_bg: rgb(0xf3f2ec),
                selection_bg: rgba(0x4f46e530),
                gutter_bg: rgb(0xfaf9f6),
                gutter_fg: rgb(0x9ca3af),
                status_bg: rgb(0xf1f0eb),
                warning_bg: rgb(0xfef3c7),
                warning_fg: rgb(0x92400e),
                danger: rgb(0xdc2626),
                cursor: rgb(0x4f46e5).into(),
            }
        }
    }
}
