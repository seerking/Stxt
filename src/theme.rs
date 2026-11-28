use gpui::{rgb, rgba, Hsla, Rgba, WindowAppearance};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
pub enum ThemeMode {
    #[default]
    System,
    Light,
    Dark,
    MacaronStrawberry,
    MacaronMatcha,
    MacaronBlueberry,
    MacaronTaroDark,
}

impl ThemeMode {
    pub fn label(self) -> &'static str {
        match self {
            ThemeMode::System => "跟随系统",
            ThemeMode::Light => "浅色模式",
            ThemeMode::Dark => "深色模式",
            ThemeMode::MacaronStrawberry => "草莓奶油",
            ThemeMode::MacaronMatcha => "抹茶青柠",
            ThemeMode::MacaronBlueberry => "蓝莓海盐",
            ThemeMode::MacaronTaroDark => "芋泥暗夜",
        }
    }

    pub fn next(self) -> Self {
        match self {
            ThemeMode::System => ThemeMode::Dark,
            ThemeMode::Dark => ThemeMode::Light,
            ThemeMode::Light => ThemeMode::MacaronStrawberry,
            ThemeMode::MacaronStrawberry => ThemeMode::MacaronMatcha,
            ThemeMode::MacaronMatcha => ThemeMode::MacaronBlueberry,
            ThemeMode::MacaronBlueberry => ThemeMode::MacaronTaroDark,
            ThemeMode::MacaronTaroDark => ThemeMode::System,
        }
    }

    pub fn is_dark(self, appearance: WindowAppearance) -> bool {
        match self {
            ThemeMode::Dark | ThemeMode::MacaronTaroDark => true,
            ThemeMode::Light
            | ThemeMode::MacaronStrawberry
            | ThemeMode::MacaronMatcha
            | ThemeMode::MacaronBlueberry => false,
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
    pub fn for_mode(mode: ThemeMode, appearance: WindowAppearance) -> Self {
        match mode {
            ThemeMode::System => Self::for_dark(mode.is_dark(appearance)),
            ThemeMode::Light => Self::for_dark(false),
            ThemeMode::Dark => Self::for_dark(true),
            ThemeMode::MacaronStrawberry => Self {
                is_dark: false,
                bg: rgb(0xfff8fa),
                chrome_bg: rgb(0xfceef3),
                tab_active_bg: rgb(0xfff8fa),
                tab_hover_bg: rgb(0xf7dfe8),
                panel_bg: rgb(0xfdf2f6),
                fg: rgb(0x3d2c33),
                muted: rgb(0x8c707a),
                border: rgb(0xf2d5df),
                accent: rgb(0xe87a90),
                accent_soft: rgba(0xe87a9024),
                active_line_bg: rgb(0xf9ecf1),
                selection_bg: rgba(0xe87a9038),
                gutter_bg: rgb(0xfff8fa),
                gutter_fg: rgb(0xc4a2ae),
                status_bg: rgb(0xfceef3),
                warning_bg: rgb(0xfef3c7),
                warning_fg: rgb(0x92400e),
                danger: rgb(0xe11d48),
                cursor: rgb(0xe87a90).into(),
            },
            ThemeMode::MacaronMatcha => Self {
                is_dark: false,
                bg: rgb(0xf7fbf8),
                chrome_bg: rgb(0xeaf5ee),
                tab_active_bg: rgb(0xf7fbf8),
                tab_hover_bg: rgb(0xd8ecdf),
                panel_bg: rgb(0xf0f8f3),
                fg: rgb(0x243830),
                muted: rgb(0x688276),
                border: rgb(0xcfe4d7),
                accent: rgb(0x56a888),
                accent_soft: rgba(0x56a88824),
                active_line_bg: rgb(0xecf6f0),
                selection_bg: rgba(0x56a88838),
                gutter_bg: rgb(0xf7fbf8),
                gutter_fg: rgb(0x9ab5a7),
                status_bg: rgb(0xeaf5ee),
                warning_bg: rgb(0xfef3c7),
                warning_fg: rgb(0x92400e),
                danger: rgb(0xdc2626),
                cursor: rgb(0x56a888).into(),
            },
            ThemeMode::MacaronBlueberry => Self {
                is_dark: false,
                bg: rgb(0xf7faff),
                chrome_bg: rgb(0xebf1fc),
                tab_active_bg: rgb(0xf7faff),
                tab_hover_bg: rgb(0xdce6f7),
                panel_bg: rgb(0xf1f5fd),
                fg: rgb(0x253042),
                muted: rgb(0x6d7d96),
                border: rgb(0xd3dff2),
                accent: rgb(0x6c91d8),
                accent_soft: rgba(0x6c91d824),
                active_line_bg: rgb(0xedf3fc),
                selection_bg: rgba(0x6c91d838),
                gutter_bg: rgb(0xf7faff),
                gutter_fg: rgb(0x9aaac2),
                status_bg: rgb(0xebf1fc),
                warning_bg: rgb(0xfef3c7),
                warning_fg: rgb(0x92400e),
                danger: rgb(0xdc2626),
                cursor: rgb(0x6c91d8).into(),
            },
            ThemeMode::MacaronTaroDark => Self {
                is_dark: true,
                bg: rgb(0x1f1d2b),
                chrome_bg: rgb(0x262335),
                tab_active_bg: rgb(0x1f1d2b),
                tab_hover_bg: rgb(0x312d44),
                panel_bg: rgb(0x2a273b),
                fg: rgb(0xe0def4),
                muted: rgb(0x908caa),
                border: rgb(0x393552),
                accent: rgb(0xea9a97),
                accent_soft: rgba(0xea9a972b),
                active_line_bg: rgb(0x282538),
                selection_bg: rgba(0xea9a9740),
                gutter_bg: rgb(0x1f1d2b),
                gutter_fg: rgb(0x6e6a86),
                status_bg: rgb(0x232131),
                warning_bg: rgb(0x3b2c12),
                warning_fg: rgb(0xf6c177),
                danger: rgb(0xeb6f92),
                cursor: rgb(0xf6c177).into(),
            },
        }
    }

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
